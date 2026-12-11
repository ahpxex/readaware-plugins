/**
 * Shelf Taxonomy: the reader's own multi-dimensional classification system.
 *
 * A *dimension* is an independent facet (e.g. 主题, 用途). Inside a dimension,
 * categories form a tree; a book carries at most one category per dimension,
 * but may be classified differently in every dimension. The taxonomy lives in
 * plugin-private documents (dimensions / categories / assignments) and never
 * depends on the host's flat collections.
 *
 * Every assignment is projected onto the book as one managed tag:
 * `分类·{dimension}/{category path}`. Plugin storage is the source of truth;
 * tags are its portable projection (backup/sync carry them, so a fresh device
 * can rebuild the taxonomy from tags with one command).
 */
import type {
  PluginAction,
  PluginBook,
  PluginContext,
  PluginDocumentChange,
  PluginLocalizedText,
  PluginModule,
  PluginText,
  PluginTreeNode,
  PluginView,
  PluginViewResult,
} from "@readaware/plugin-api";

// ---------------------------------------------------------------------------
// Constants and small helpers
// ---------------------------------------------------------------------------

const DIMENSIONS = "dimensions";
const CATEGORIES = "categories";
const ASSIGNMENTS = "assignments";

const TAG_PREFIX = "分类·";
const TAG_MAX_CHARS = 64;
const LAST_DIMENSION_KEY = "lastDimensionId";

type Dimension = { id: string; name: string; sort: number; createdAt: string };
type Category = {
  id: string;
  dimensionId: string;
  parentId: string | null;
  name: string;
  sort: number;
};
type Assignment = { bookId: string; dimensionId: string; categoryId: string };

function uid(): string {
  const cryptoObject = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === "function") return cryptoObject.randomUUID();
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const cpLen = (text: string): number => [...text].length;

const isZh = (ctx: PluginContext): boolean => ctx.locale.toLowerCase().startsWith("zh");

function T(ctx: PluginContext, zhHans: string, english: string): string {
  return isZh(ctx) ? zhHans : english;
}

function PT(zhHans: string, english: string): PluginLocalizedText {
  return { default: english, translations: { "zh-Hans": zhHans } };
}

/** Mirror the host's tag_name: trim and collapse inner whitespace. */
function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim().split(/\s+/).filter(Boolean).join(" ");
  if (!name || name.includes("/") || /[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

function tagFor(dimensionName: string, segments: string[]): string {
  return segments.length > 0 ? `${TAG_PREFIX}${dimensionName}/${segments.join("/")}` : `${TAG_PREFIX}${dimensionName}`;
}

function parseProjectedTag(tag: string): { dimensionName: string; segments: string[] } | null {
  if (!tag.startsWith(TAG_PREFIX)) return null;
  const parts = tag
    .slice(TAG_PREFIX.length)
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  return { dimensionName: parts[0] as string, segments: parts.slice(1) };
}

const assignKey = (dimensionId: string, bookId: string): string => `${dimensionId}:${bookId}`;

function accessProblem(ctx: PluginContext): string | null {
  if (ctx.grants.book.mode !== "all") {
    return T(
      ctx,
      "当前插件授权是单本书范围，无法管理整个书架的分类。请在插件设置里改成整库授权后重新激活。",
      "This plugin holds a single-book grant and cannot organise the whole shelf. Reinstall with an all-books grant.",
    );
  }
  if (!ctx.domains.library) {
    return T(ctx, "缺少书库读取权限，无法打开多维分类。", "Library read access is missing.");
  }
  return null;
}

function noticeView(ctx: PluginContext, message: string): PluginView {
  return { kind: "markdown", title: T(ctx, "多维分类", "Taxonomy"), markdown: message };
}

// ---------------------------------------------------------------------------
// State loading
// ---------------------------------------------------------------------------

type LoadedDoc<T> = { id: string; data: T; revision: string };

async function listCollection<T>(ctx: PluginContext, name: string): Promise<LoadedDoc<T>[]> {
  const collection = ctx.services.storage.collection(name);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const items: LoadedDoc<T>[] = [];
    let cursor: string | undefined;
    let stale = false;
    for (;;) {
      const page = await collection.page<T>({ limit: 200, ...(cursor ? { cursor } : {}) });
      if (page.status === "stale-cursor") {
        stale = true;
        break;
      }
      for (const doc of page.items) items.push({ id: doc.id, data: doc.data, revision: doc.revision });
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    if (!stale) return items;
  }
  throw Object.assign(new Error("storage page kept changing while reading"), { code: "plugin/busy" });
}

type State = {
  dims: Dimension[];
  cats: Category[];
  assigns: Assignment[];
  dimById: Map<string, Dimension>;
  catById: Map<string, Category>;
  assignByKey: Map<string, Assignment>;
  documents: {
    dimensions: Map<string, string>;
    categories: Map<string, string>;
    assignments: Map<string, string>;
  };
  books: PluginBook[];
  bookById: Map<string, PluginBook>;
};

function isDimension(value: unknown): value is Dimension {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string" && typeof v.name === "string";
}

function isCategory(value: unknown): value is Category {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.dimensionId === "string" &&
    typeof v.name === "string" &&
    (typeof v.parentId === "string" || v.parentId === null)
  );
}

function isAssignment(value: unknown): value is Assignment {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.bookId === "string" && typeof v.dimensionId === "string" && typeof v.categoryId === "string";
}

async function loadState(ctx: PluginContext): Promise<State> {
  const library = ctx.domains.library;
  const [dimDocs, catDocs, assignDocs, books] = await Promise.all([
    listCollection<Dimension>(ctx, DIMENSIONS),
    listCollection<Category>(ctx, CATEGORIES),
    listCollection<Assignment>(ctx, ASSIGNMENTS),
    library ? library.queries.books.list() : Promise.resolve([] as PluginBook[]),
  ]);
  const dims = dimDocs.map((d) => d.data).filter(isDimension);
  dims.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || a.name.localeCompare(b.name));
  const cats = catDocs.map((d) => d.data).filter(isCategory);
  const assigns = assignDocs.map((d) => d.data).filter(isAssignment);
  const dimById = new Map(dims.map((d) => [d.id, d]));
  const catById = new Map(cats.map((c) => [c.id, c]));
  const assignByKey = new Map(assigns.map((a) => [assignKey(a.dimensionId, a.bookId), a]));
  return {
    dims,
    cats,
    assigns,
    dimById,
    catById,
    assignByKey,
    documents: {
      dimensions: new Map(dimDocs.map((d) => [d.id, d.revision])),
      categories: new Map(catDocs.map((d) => [d.id, d.revision])),
      assignments: new Map(assignDocs.map((d) => [d.id, d.revision])),
    },
    books,
    bookById: new Map(books.map((b) => [b.id, b])),
  };
}

function compareCategories(a: Category, b: Category): number {
  return (a.sort ?? 0) - (b.sort ?? 0) || a.name.localeCompare(b.name);
}

function childrenOf(state: State, dimensionId: string, parentId: string | null): Category[] {
  return state.cats
    .filter((c) => c.dimensionId === dimensionId && (c.parentId ?? null) === parentId)
    .sort(compareCategories);
}

function pathSegments(state: State, category: Category): string[] {
  const segments: string[] = [];
  let current: Category | undefined = category;
  let guard = 0;
  while (current && guard < 64) {
    guard += 1;
    segments.unshift(current.name);
    current = current.parentId ? state.catById.get(current.parentId) : undefined;
  }
  return segments;
}

const uiPath = (segments: string[]): string => segments.join(" › ");

function subtreeIds(state: State, rootId: string): string[] {
  const out: string[] = [];
  const queue = [rootId];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    out.push(id);
    for (const child of state.cats) {
      if (child.parentId === id) queue.push(child.id);
    }
  }
  return out;
}

function tagOfAssignment(state: State, assignment: Assignment): string | null {
  const dim = state.dimById.get(assignment.dimensionId);
  const cat = state.catById.get(assignment.categoryId);
  if (!dim || !cat || cat.dimensionId !== dim.id) return null;
  return tagFor(dim.name, pathSegments(state, cat));
}

/** bookId -> projected tag for one dimension, from stored assignments only. */
function dimTagMap(state: State, dimensionId: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const assignment of state.assigns) {
    if (assignment.dimensionId !== dimensionId) continue;
    const tag = tagOfAssignment(state, assignment);
    if (tag) map.set(assignment.bookId, tag);
  }
  return map;
}

function bookTitle(state: State, bookId: string): string {
  return state.bookById.get(bookId)?.title ?? bookId;
}

function bookSubtitle(book: PluginBook | undefined): string | undefined {
  if (!book) return undefined;
  return book.author || book.format;
}

// ---------------------------------------------------------------------------
// Writes: documents, tags, assignments
// ---------------------------------------------------------------------------

async function applyAll(ctx: PluginContext, changes: PluginDocumentChange[]): Promise<void> {
  for (let i = 0; i < changes.length; i += 100) {
    const result = await ctx.services.storage.applyDocuments(changes.slice(i, i + 100));
    if (result.status === "conflict") {
      throw Object.assign(new Error("分类数据刚被改动，请刷新后重试"), { code: "plugin/busy" });
    }
  }
}

type RetagPair = { bookId: string; remove?: string | null; add?: string | null };

async function retag(ctx: PluginContext, pairs: RetagPair[]): Promise<void> {
  const commands = ctx.domains.library?.commands?.books;
  if (!commands) return;
  const groups = new Map<string, { bookIds: string[]; remove?: string; add?: string }>();
  for (const pair of pairs) {
    if (!pair.remove && !pair.add) continue;
    const key = `${pair.remove ?? ""}\n${pair.add ?? ""}`;
    const group = groups.get(key) ?? { bookIds: [], remove: pair.remove ?? undefined, add: pair.add ?? undefined };
    group.bookIds.push(pair.bookId);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    for (let i = 0; i < group.bookIds.length; i += 100) {
      await commands.changeTags(group.bookIds.slice(i, i + 100), {
        ...(group.add ? { add: [group.add] } : {}),
        ...(group.remove ? { remove: [group.remove] } : {}),
      });
    }
  }
}

/** Re-project one dimension's tags after its documents changed. */
async function syncDimensionTags(
  ctx: PluginContext,
  dimensionId: string,
  before: Map<string, string>,
): Promise<void> {
  const afterState = await loadState(ctx);
  const after = dimTagMap(afterState, dimensionId);
  const pairs: RetagPair[] = [];
  const keys = new Set([...before.keys(), ...after.keys()]);
  for (const bookId of keys) {
    if (!afterState.bookById.has(bookId)) continue;
    const oldTag = before.get(bookId) ?? null;
    const newTag = after.get(bookId) ?? null;
    if (oldTag !== newTag) pairs.push({ bookId, remove: oldTag, add: newTag });
  }
  await retag(ctx, pairs);
}

async function setAssignment(
  ctx: PluginContext,
  bookId: string,
  dimensionId: string,
  categoryId: string | null,
): Promise<void> {
  const state = await loadState(ctx);
  const key = assignKey(dimensionId, bookId);
  const previous = state.assignByKey.get(key);
  const oldTag = previous ? tagOfAssignment(state, previous) : null;
  const collection = ctx.services.storage.collection(ASSIGNMENTS);
  let newTag: string | null = null;
  if (categoryId === null) {
    if (previous) await collection.delete(key);
  } else {
    const dim = state.dimById.get(dimensionId);
    const cat = state.catById.get(categoryId);
    if (!dim || !cat || cat.dimensionId !== dimensionId) {
      throw Object.assign(new Error("分类不存在或已变更，请刷新后重试"), { code: "plugin/invalid-input" });
    }
    newTag = tagFor(dim.name, pathSegments(state, cat));
    const data: Assignment = { bookId, dimensionId, categoryId };
    await collection.put(key, data, { bookId });
  }
  if (oldTag !== newTag && state.bookById.has(bookId)) {
    await retag(ctx, [{ bookId, remove: oldTag, add: newTag }]);
  }
}

/**
 * Repair tag drift: plugin storage is the truth. Removes stale projected tags
 * that belong to known dimensions and adds missing ones. Tags naming an
 * unknown dimension are left alone (they may belong to another device and can
 * be imported with 从标签重建）. Also drops assignments for vanished books.
 */
async function reconcile(ctx: PluginContext): Promise<void> {
  if (!ctx.domains.library?.commands?.books) return;
  const state = await loadState(ctx);
  if (state.dims.length === 0) return;

  const orphanKeys = state.assigns
    .filter((a) => !state.bookById.has(a.bookId))
    .map((a) => assignKey(a.dimensionId, a.bookId));
  if (orphanKeys.length > 0) {
    await applyAll(
      ctx,
      orphanKeys.map((id) => ({
        collection: ASSIGNMENTS,
        id,
        expectedRevision: state.documents.assignments.get(id) ?? null,
        kind: "delete" as const,
      })),
    );
  }

  const dimByLowerName = new Map(state.dims.map((d) => [d.name.toLowerCase(), d]));
  const expectedByDim = new Map(state.dims.map((d) => [d.id, dimTagMap(state, d.id)]));
  const pairs: RetagPair[] = [];
  for (const book of state.books) {
    const present = new Set(book.tags ?? []);
    const remove = new Set<string>();
    const add = new Set<string>();
    for (const tag of present) {
      const parsed = parseProjectedTag(tag);
      if (!parsed) continue;
      const dim = dimByLowerName.get(parsed.dimensionName.toLowerCase());
      if (!dim) continue;
      if (expectedByDim.get(dim.id)?.get(book.id) !== tag) remove.add(tag);
    }
    for (const dim of state.dims) {
      const expected = expectedByDim.get(dim.id)?.get(book.id);
      if (expected && !present.has(expected)) add.add(expected);
    }
    for (const tag of remove) {
      if (!add.has(tag)) pairs.push({ bookId: book.id, remove: tag, add: null });
    }
    for (const tag of add) {
      if (!remove.has(tag)) pairs.push({ bookId: book.id, remove: null, add: tag });
    }
  }
  await retag(ctx, pairs);
}

let reconcileDone = false;

/** Run drift repair once per activation, from the first user-facing view. */
async function ensureReconciled(ctx: PluginContext): Promise<void> {
  if (reconcileDone) return;
  reconcileDone = true;
  try {
    await reconcile(ctx);
  } catch (error) {
    reconcileDone = false;
    console.warn("shelf-taxonomy: reconcile failed", error);
  }
}

// ---------------------------------------------------------------------------
// Open a book through the host command shelf
// ---------------------------------------------------------------------------

async function openBook(ctx: PluginContext, state: State, bookId: string): Promise<PluginViewResult> {
  const execute = ctx.services.ui.commands?.execute;
  const fallback = async (): Promise<PluginViewResult> => ({ view: await bookView(ctx, bookId) });
  if (!execute) return fallback();
  try {
    const receipt = await execute({ id: "open-book", args: { bookId } });
    if (receipt.status === "completed") return undefined;
    return {
      toast: T(ctx, `《${bookTitle(state, bookId)}》打开不完整，请在书架上再试一次。`, "The book did not open cleanly."),
    };
  } catch {
    return fallback();
  }
}

// ---------------------------------------------------------------------------
// Shared view-action constructors
// ---------------------------------------------------------------------------

async function rememberDimension(ctx: PluginContext, dimensionId: string): Promise<void> {
  try {
    await ctx.services.storage.set(LAST_DIMENSION_KEY, dimensionId);
  } catch {
    // A UI preference only; losing it is harmless.
  }
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

async function rootView(ctx: PluginContext, requestedDimensionId?: string): Promise<PluginView> {
  const problem = accessProblem(ctx);
  if (problem) return noticeView(ctx, problem);
  await ensureReconciled(ctx);
  const state = await loadState(ctx);

  const actions: PluginAction[] = [];
  if (state.dims.length === 0) {
    actions.push({
      id: "new-dimension",
      label: T(ctx, "新建维度", "New dimension"),
      icon: "plus",
      priority: "primary",
      run: async () => ({ view: await dimensionForm(ctx), navigation: "push" }),
    });
    actions.push({
      id: "rebuild",
      label: T(ctx, "从标签重建", "Rebuild from tags"),
      icon: "tag",
      priority: "secondary",
      run: async () => ({ view: rebuildForm(ctx), navigation: "push" }),
    });
    return {
      kind: "list",
      title: T(ctx, "多维分类", "Taxonomy"),
      items: [],
      actions,
      emptyText: T(
        ctx,
        "尚未建立维度。维度是一个独立的分类角度（例如「主题」「用途」），先新建一个维度，再在其中建分类树、给书籍归类。",
        "No dimensions yet. A dimension is an independent facet (e.g. Genre, Purpose). Create one, then build its category tree and classify books.",
      ),
    };
  }

  let lastDimensionId: string | null = null;
  try {
    lastDimensionId = await ctx.services.storage.getDurable<string>(LAST_DIMENSION_KEY);
  } catch {
    lastDimensionId = null;
  }
  const dim =
    state.dims.find((d) => d.id === requestedDimensionId) ??
    state.dims.find((d) => d.id === lastDimensionId) ??
    (state.dims[0] as Dimension);

  for (const candidate of state.dims) {
    actions.push({
      id: `dimension-${candidate.id}`,
      label: candidate.name,
      icon: candidate.id === dim.id ? "check" : "folder",
      priority: candidate.id === dim.id ? "primary" : "secondary",
      run: async () => {
        await rememberDimension(ctx, candidate.id);
        return { view: await rootView(ctx, candidate.id), navigation: "reset" };
      },
    });
  }
  actions.push({
    id: "new-dimension",
    label: T(ctx, "新建维度", "New dimension"),
    icon: "plus",
    run: async () => ({ view: await dimensionForm(ctx), navigation: "push" }),
  });
  actions.push({
    id: "new-category",
    label: T(ctx, "新建分类", "New category"),
    icon: "plus",
    run: async () => ({ view: await categoryForm(ctx, { dimensionId: dim.id }), navigation: "push" }),
  });
  actions.push({
    id: "manage-dimensions",
    label: T(ctx, "管理维度", "Manage dimensions"),
    icon: "sliders-horizontal",
    priority: "secondary",
    run: async () => ({ view: await dimensionsView(ctx), navigation: "push" }),
  });
  actions.push({
    id: "rebuild",
    label: T(ctx, "从标签重建", "Rebuild from tags"),
    icon: "tag",
    priority: "secondary",
    run: async () => ({ view: rebuildForm(ctx), navigation: "push" }),
  });

  const assignedInDim = state.assigns.filter((a) => a.dimensionId === dim.id && state.bookById.has(a.bookId));
  const dimCategoryCount = state.cats.filter((c) => c.dimensionId === dim.id).length;
  const includeLeaves = dimCategoryCount + assignedInDim.length <= 460;

  // The host caps a tree snapshot at 500 nodes; with very many categories,
  // fall back to a flat top-level list (each row drills into its category).
  if (dimCategoryCount > 480) {
    return {
      kind: "list",
      title: T(ctx, `多维分类 · ${dim.name}`, `Taxonomy · ${dim.name}`),
      items: childrenOf(state, dim.id, null).map((cat) => ({
        id: cat.id,
        title: cat.name,
        subtitle: T(
          ctx,
          `${assignedInDim.filter((a) => a.categoryId === cat.id).length} 本`,
          `${assignedInDim.filter((a) => a.categoryId === cat.id).length}`,
        ),
        icon: "folder",
        presentation: "push" as const,
        onSelect: async () => ({ view: await categoryView(ctx, cat.id), navigation: "push" as const }),
      })),
      actions,
      emptyText: T(ctx, "还没有分类。", "No categories yet."),
    };
  }

  const buildNodes = (parentId: string | null): PluginTreeNode[] => {
    const nodes: PluginTreeNode[] = [];
    for (const cat of childrenOf(state, dim.id, parentId)) {
      const subtree = new Set(subtreeIds(state, cat.id));
      const direct = assignedInDim.filter((a) => a.categoryId === cat.id).length;
      const total = assignedInDim.filter((a) => subtree.has(a.categoryId)).length;
      const children = buildNodes(cat.id);
      if (includeLeaves) {
        for (const assignment of assignedInDim.filter((a) => a.categoryId === cat.id)) {
          const book = state.bookById.get(assignment.bookId);
          if (!book) continue;
          children.push({
            id: `book:${book.id}`,
            title: book.title,
            subtitle: bookSubtitle(book),
            icon: "books",
            onSelect: async () => openBook(ctx, state, book.id),
          });
        }
      }
      nodes.push({
        id: cat.id,
        title: cat.name,
        subtitle:
          total > direct
            ? T(ctx, `${direct} 本 · 含子分类共 ${total} 本`, `${direct} · ${total} incl. subcategories`)
            : T(ctx, `${direct} 本`, `${direct}`),
        icon: "folder",
        presentation: "push",
        children,
        onSelect: async () => ({ view: await categoryView(ctx, cat.id), navigation: "push" }),
      });
    }
    return nodes;
  };

  const nodes = buildNodes(null);
  const unclassified = state.books.filter(
    (book) => !state.assignByKey.has(assignKey(dim.id, book.id)),
  );
  if (unclassified.length > 0) {
    nodes.push({
      id: `__unclassified__:${dim.id}`,
      title: T(ctx, "未分类", "Unclassified"),
      subtitle: T(ctx, `${unclassified.length} 本`, `${unclassified.length}`),
      icon: "list-bullets",
      presentation: "push",
      onSelect: async () => ({ view: await unclassifiedView(ctx, dim.id), navigation: "push" }),
    });
  }

  // The host requires expandedIds to name unique *populated* branches only:
  // a leaf top-level category must not be listed.
  const expandedIds = nodes.filter((n) => n.children && n.children.length > 0).map((n) => n.id);
  return {
    kind: "tree",
    title: T(ctx, `多维分类 · ${dim.name}`, `Taxonomy · ${dim.name}`),
    nodes,
    ...(expandedIds.length > 0 ? { expandedIds } : {}),
    actions,
    emptyText: T(
      ctx,
      "这个维度里还没有分类。用上方「新建分类」建第一级分类。",
      "No categories in this dimension yet. Use “New category” above.",
    ),
  };
}

/** Direct + subtree book counts for one category (tree/list subtitles). */
function bookCounts(state: State, dimensionId: string, categoryId: string): { direct: number; total: number } {
  const subtree = new Set(subtreeIds(state, categoryId));
  let direct = 0;
  let total = 0;
  for (const assignment of state.assigns) {
    if (assignment.dimensionId !== dimensionId) continue;
    if (assignment.categoryId === categoryId) direct += 1;
    if (subtree.has(assignment.categoryId)) total += 1;
  }
  return { direct, total };
}

/** The edit actions every category surface offers on the selected category. */
function categoryActions(ctx: PluginContext, cat: Category): PluginAction[] {
  return [
    {
      id: "add-books",
      label: T(ctx, "加入书籍", "Add books"),
      icon: "list-bullets",
      priority: "primary",
      run: async () => ({ view: await assignPickerView(ctx, cat.dimensionId, cat.id), navigation: "push" }),
    },
    {
      id: "new-subcategory",
      label: T(ctx, "新建子分类", "New subcategory"),
      icon: "plus",
      run: async () => ({
        view: await categoryForm(ctx, { dimensionId: cat.dimensionId, parentId: cat.id }),
        navigation: "push",
      }),
    },
    {
      id: "rename",
      label: T(ctx, "重命名", "Rename"),
      icon: "pencil-simple",
      run: async () => ({ view: await categoryForm(ctx, { dimensionId: cat.dimensionId, categoryId: cat.id }), navigation: "push" }),
    },
    {
      id: "move",
      label: T(ctx, "移动分类…", "Move category…"),
      icon: "arrow-right",
      run: async () => ({ view: await moveCategoryForm(ctx, cat.id), navigation: "push" }),
    },
    {
      id: "delete",
      label: T(ctx, "删除分类", "Delete category"),
      icon: "trash",
      variant: "danger",
      run: async () => ({ view: deleteCategoryForm(ctx, cat.id), navigation: "push" }),
    },
  ];
}

async function categoryView(ctx: PluginContext, categoryId: string): Promise<PluginView> {
  const state = await loadState(ctx);
  const cat = state.catById.get(categoryId);
  if (!cat) return noticeView(ctx, T(ctx, "这个分类已不存在，请返回刷新。", "This category no longer exists."));
  const dim = state.dimById.get(cat.dimensionId);
  const path = uiPath(pathSegments(state, cat));
  const booksHere = state.assigns
    .filter((a) => a.dimensionId === cat.dimensionId && a.categoryId === cat.id)
    .map((a) => state.bookById.get(a.bookId))
    .filter((b): b is PluginBook => Boolean(b))
    .sort((a, b) => a.title.localeCompare(b.title));
  const subcategories = childrenOf(state, cat.dimensionId, cat.id);

  const actions = categoryActions(ctx, cat);

  return {
    kind: "blocks",
    title: dim ? `${path} · ${dim.name}` : path,
    blocks: [
      { kind: "actions", actions },
      {
        kind: "list",
        title: T(ctx, "子分类", "Subcategories"),
        items: subcategories.map((sub) => {
          const { direct, total } = bookCounts(state, cat.dimensionId, sub.id);
          return {
            id: sub.id,
            title: sub.name,
            subtitle:
              total > direct
                ? T(ctx, `${direct} 本 · 含子分类共 ${total} 本`, `${direct} · ${total} incl. subcategories`)
                : T(ctx, `${direct} 本`, `${direct}`),
            icon: "folder",
            presentation: "push" as const,
            onSelect: async () => ({ view: await categoryView(ctx, sub.id), navigation: "push" as const }),
          };
        }),
        emptyText: T(ctx, "暂无子分类。", "No subcategories."),
      },
      {
        kind: "list",
        title: T(ctx, "本级书籍", "Books here"),
        items: booksHere.map((book) => ({
          id: book.id,
          title: book.title,
          subtitle: bookSubtitle(book),
          icon: "books",
          presentation: "push" as const,
          onSelect: async () => ({ view: await bookView(ctx, book.id), navigation: "push" as const }),
        })),
        emptyText: T(
          ctx,
          "本级没有直属书籍（子分类里的书在各自子分类下）。用「加入书籍」把书放进来。",
          "No books directly here (books in subcategories live there). Use “Add books”.",
        ),
      },
    ],
  };
}

async function assignPickerView(ctx: PluginContext, dimensionId: string, categoryId: string): Promise<PluginView> {
  const state = await loadState(ctx);
  const cat = state.catById.get(categoryId);
  const dim = state.dimById.get(dimensionId);
  if (!cat || !dim) return noticeView(ctx, T(ctx, "分类已变更，请返回刷新。", "Classification changed; go back and retry."));

  const items = [...state.books]
    .sort((a, b) => a.title.localeCompare(b.title))
    .map((book) => {
      const assignment = state.assignByKey.get(assignKey(dimensionId, book.id));
      const inThis = assignment?.categoryId === categoryId;
      const other = assignment && !inThis ? state.catById.get(assignment.categoryId) : undefined;
      return {
        id: book.id,
        title: book.title,
        subtitle: bookSubtitle(book),
        icon: inThis ? "check" : "books",
        accessories: inThis
          ? [{ kind: "tag" as const, text: T(ctx, "已归类", "Classified") }]
          : other
            ? [{ kind: "text" as const, text: uiPath(pathSegments(state, other)) }]
            : [],
        keywords: [book.author ?? "", ...(book.tags ?? [])],
        onSelect: async (): Promise<PluginViewResult> => {
          await setAssignment(ctx, book.id, dimensionId, inThis ? null : categoryId);
          return {
            view: await assignPickerView(ctx, dimensionId, categoryId),
            navigation: "replace",
            toast: inThis
              ? T(ctx, `已把《${book.title}》从本分类移出`, `Removed ${book.title}`)
              : T(ctx, `已把《${book.title}》加入本分类`, `Added ${book.title}`),
          };
        },
      };
    });

  return {
    kind: "list",
    title: T(ctx, `加入「${cat.name}」`, `Add to ${cat.name}`),
    items,
    searchable: true,
    searchPlaceholder: T(ctx, "搜索书名或作者", "Search title or author"),
    emptyText: T(ctx, "书架上没有书。", "The shelf is empty."),
  };
}

async function unclassifiedView(ctx: PluginContext, dimensionId: string): Promise<PluginView> {
  const state = await loadState(ctx);
  const dim = state.dimById.get(dimensionId);
  if (!dim) return noticeView(ctx, T(ctx, "维度已不存在，请返回刷新。", "This dimension no longer exists."));
  const books = state.books
    .filter((book) => !state.assignByKey.has(assignKey(dimensionId, book.id)))
    .sort((a, b) => a.title.localeCompare(b.title));
  return {
    kind: "list",
    title: T(ctx, `未分类 · ${dim.name}`, `Unclassified · ${dim.name}`),
    items: books.map((book) => ({
      id: book.id,
      title: book.title,
      subtitle: bookSubtitle(book),
      icon: "books",
      presentation: "dialog",
      onSelect: async () => ({ view: await assignCategoryForm(ctx, book.id, dimensionId), navigation: "push" }),
    })),
    searchable: true,
    searchPlaceholder: T(ctx, "搜索书名或作者", "Search title or author"),
    emptyText: T(ctx, "这个维度里所有书都归类了。", "Everything is classified in this dimension."),
  };
}

async function bookView(ctx: PluginContext, bookId: string): Promise<PluginView> {
  const state = await loadState(ctx);
  const book = state.bookById.get(bookId);
  if (!book) return noticeView(ctx, T(ctx, "这本书已不在书架上。", "This book is no longer on the shelf."));
  const rows = state.dims.map((dim) => {
    const assignment = state.assignByKey.get(assignKey(dim.id, bookId));
    const cat = assignment ? state.catById.get(assignment.categoryId) : undefined;
    return {
      label: dim.name,
      value: cat ? uiPath(pathSegments(state, cat)) : T(ctx, "未分类", "Unclassified"),
    };
  });
  return {
    kind: "detail",
    title: book.title,
    content: [
      {
        kind: "keyValue",
        rows: [
          ...(book.author ? [{ label: T(ctx, "作者", "Author"), value: book.author }] : []),
          { label: T(ctx, "格式", "Format"), value: book.format.toUpperCase() },
          ...rows,
        ],
      },
      ...(book.tags && book.tags.length > 0
        ? [{ kind: "tags" as const, label: T(ctx, "标签", "Tags"), values: [...book.tags] }]
        : []),
      {
        kind: "markdown",
        markdown: T(
          ctx,
          "以 `分类·` 开头的标签是本插件按分类自动打的投影标签（可跨设备同步）；其余标签不受插件影响。分类数据以本插件的维度/分类为准。",
          "Tags starting with `分类·` are projection tags this plugin maintains from your taxonomy; they sync across devices. Other tags are untouched.",
        ),
      },
    ],
    actions: [
      {
        id: "open-book",
        label: T(ctx, "打开书籍", "Open book"),
        icon: "book-open",
        priority: "primary",
        run: async () => openBook(ctx, state, bookId),
      },
      {
        id: "classify",
        label: T(ctx, "设置分类…", "Classify…"),
        icon: "folder",
        run: async () => ({ view: await assignFlowView(ctx, bookId), navigation: "push" }),
      },
    ],
  };
}

async function assignFlowView(ctx: PluginContext, bookId: string): Promise<PluginView> {
  await ensureReconciled(ctx);
  const state = await loadState(ctx);
  const book = state.bookById.get(bookId);
  if (!book) return noticeView(ctx, T(ctx, "这本书已不在书架上。", "This book is no longer on the shelf."));
  if (state.dims.length === 0) {
    return {
      kind: "list",
      title: T(ctx, `为《${book.title}》分类`, `Classify ${book.title}`),
      items: [],
      actions: [
        {
          id: "new-dimension",
          label: T(ctx, "新建维度", "New dimension"),
          icon: "plus",
          priority: "primary",
          run: async () => ({ view: await dimensionForm(ctx), navigation: "push" }),
        },
      ],
      emptyText: T(ctx, "还没有维度。先新建一个维度并建分类，再回来给书归类。", "No dimensions yet. Create one with categories first."),
    };
  }
  return {
    kind: "list",
    title: T(ctx, `为《${book.title}》分类`, `Classify ${book.title}`),
    items: state.dims.map((dim) => {
      const assignment = state.assignByKey.get(assignKey(dim.id, bookId));
      const cat = assignment ? state.catById.get(assignment.categoryId) : undefined;
      return {
        id: dim.id,
        title: dim.name,
        subtitle: cat
          ? uiPath(pathSegments(state, cat))
          : T(ctx, "未分类——点击选择分类", "Unclassified — tap to choose"),
        icon: "folder",
        presentation: "dialog",
        onSelect: async () => ({ view: await assignCategoryForm(ctx, bookId, dim.id), navigation: "push" }),
      };
    }),
  };
}

async function dimensionsView(ctx: PluginContext): Promise<PluginView> {
  const state = await loadState(ctx);
  return {
    kind: "list",
    title: T(ctx, "维度管理", "Dimensions"),
    items: state.dims.map((dim) => {
      const catCount = state.cats.filter((c) => c.dimensionId === dim.id).length;
      const assigned = state.assigns.filter((a) => a.dimensionId === dim.id).length;
      return {
        id: dim.id,
        title: dim.name,
        subtitle: T(ctx, `${catCount} 个分类 · ${assigned} 本已归类`, `${catCount} categories · ${assigned} classified`),
        icon: "folder",
        presentation: "push",
        onSelect: async () => ({ view: await dimensionDetailView(ctx, dim.id), navigation: "push" }),
      };
    }),
    actions: [
      {
        id: "new-dimension",
        label: T(ctx, "新建维度", "New dimension"),
        icon: "plus",
        priority: "primary",
        run: async () => ({ view: await dimensionForm(ctx), navigation: "push" }),
      },
    ],
    emptyText: T(ctx, "还没有维度。", "No dimensions yet."),
  };
}

async function dimensionDetailView(ctx: PluginContext, dimensionId: string): Promise<PluginView> {
  const state = await loadState(ctx);
  const dim = state.dimById.get(dimensionId);
  if (!dim) return noticeView(ctx, T(ctx, "维度已不存在，请返回刷新。", "This dimension no longer exists."));
  const catCount = state.cats.filter((c) => c.dimensionId === dimensionId).length;
  const assigned = state.assigns.filter((a) => a.dimensionId === dimensionId && state.bookById.has(a.bookId)).length;
  return {
    kind: "detail",
    title: dim.name,
    content: [
      {
        kind: "keyValue",
        rows: [
          { label: T(ctx, "分类", "Categories"), value: String(catCount) },
          {
            label: T(ctx, "已归类书籍", "Classified books"),
            value: `${assigned} / ${state.books.length}`,
          },
        ],
      },
      {
        kind: "markdown",
        markdown: T(
          ctx,
          "删除维度会清掉它下面的全部分类、归属记录，并从所有书上移除该维度的投影标签；其他维度的分类不受影响。",
          "Deleting a dimension removes its categories and assignments and strips its projected tags from every book. Other dimensions are untouched.",
        ),
      },
    ],
    actions: [
      {
        id: "open-tree",
        label: T(ctx, "打开分类树", "Open tree"),
        icon: "folder",
        priority: "primary",
        run: async () => {
          await rememberDimension(ctx, dim.id);
          return { view: await rootView(ctx, dim.id), navigation: "reset" as const };
        },
      },
      {
        id: "rename",
        label: T(ctx, "重命名维度", "Rename dimension"),
        icon: "pencil-simple",
        run: async () => ({ view: await dimensionForm(ctx, dim.id), navigation: "push" as const }),
      },
      {
        id: "delete",
        label: T(ctx, "删除维度", "Delete dimension"),
        icon: "trash",
        variant: "danger" as const,
        priority: "secondary",
        run: async () => ({ view: deleteDimensionForm(ctx, dim.id), navigation: "push" as const }),
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------

function nameFieldError(ctx: PluginContext, raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return T(ctx, "名称不能为空。", "Name cannot be empty.");
  if (raw.includes("/")) return T(ctx, "名称不能包含「/」，它是路径分隔符。", "Names cannot contain “/” — it separates path segments.");
  if (cleanName(raw) === null) return T(ctx, "名称不合法（含控制字符等）。", "This name is not valid.");
  return null;
}

async function dimensionForm(ctx: PluginContext, editingId?: string): Promise<PluginView> {
  const state = await loadState(ctx);
  const editing = editingId ? state.dimById.get(editingId) : undefined;
  return {
    kind: "form",
    title: editing ? T(ctx, "重命名维度", "Rename dimension") : T(ctx, "新建维度", "New dimension"),
    fields: [
      {
        kind: "text",
        id: "name",
        label: PT("维度名称", "Dimension name"),
        value: editing?.name ?? "",
        placeholder: PT("例如：主题、用途、来源", "e.g. Genre, Purpose, Source"),
        helperText: PT(
          "维度是一个独立的分类角度。一本书可以在不同维度里分到不同分类。",
          "A dimension is an independent facet. A book can sit in a different category in each dimension.",
        ),
      },
    ],
    submitLabel: editing ? T(ctx, "保存", "Save") : T(ctx, "创建维度", "Create dimension"),
    onSubmit: async (values): Promise<PluginViewResult> => {
      const nameError = nameFieldError(ctx, values.name);
      if (nameError) return { fieldErrors: { name: nameError } };
      // Re-read at submit time: the build-time snapshot is stale if this form
      // stayed open across another edit (double submit, a second window).
      const state = await loadState(ctx);
      const editing = editingId ? state.dimById.get(editingId) : undefined;
      if (editingId && !editing) {
        return { fieldErrors: { name: T(ctx, "这个维度已不存在。", "This dimension no longer exists.") } };
      }
      const name = cleanName(values.name) as string;
      const duplicate = state.dims.some(
        (d) => d.id !== editingId && d.name.toLowerCase() === name.toLowerCase(),
      );
      if (duplicate) return { fieldErrors: { name: T(ctx, "已有同名维度。", "A dimension with this name exists.") } };

      if (editing) {
        // Every projected tag in this dimension must stay within the host limit.
        for (const cat of state.cats.filter((c) => c.dimensionId === editing.id)) {
          if (cpLen(tagFor(name, pathSegments(state, cat))) > TAG_MAX_CHARS) {
            return {
              fieldErrors: {
                name: T(ctx, "新维度名太长：部分分类的完整标签路径会超过 64 字。", "Too long: some category paths would exceed 64 characters."),
              },
            };
          }
        }
        const before = dimTagMap(state, editing.id);
        await ctx.services.storage.collection(DIMENSIONS).put(editing.id, { ...editing, name });
        await syncDimensionTags(ctx, editing.id, before);
        await rememberDimension(ctx, editing.id);
        return {
          view: await rootView(ctx, editing.id),
          navigation: "reset",
          toast: T(ctx, `维度已改名为「${name}」，投影标签已同步。`, `Dimension renamed to ${name}; tags updated.`),
        };
      }

      const dim: Dimension = { id: uid(), name, sort: state.dims.length, createdAt: new Date().toISOString() };
      await ctx.services.storage.collection(DIMENSIONS).put(dim.id, dim);
      await rememberDimension(ctx, dim.id);
      return {
        view: await rootView(ctx, dim.id),
        navigation: "reset",
        toast: T(ctx, `维度「${name}」已创建`, `Dimension ${name} created`),
      };
    },
  };
}

function flattenedCategories(state: State, dimensionId: string): Category[] {
  const out: Category[] = [];
  const walk = (parentId: string | null): void => {
    for (const cat of childrenOf(state, dimensionId, parentId)) {
      out.push(cat);
      walk(cat.id);
    }
  };
  walk(null);
  return out;
}

/**
 * Would every projected tag in this category's subtree stay within the host
 * length limit if the given name/parent overrides were applied?
 */
function subtreePathsFit(
  state: State,
  dimensionName: string,
  rootId: string,
  overrides: Map<string, { name: string; parentId: string | null }>,
): boolean {
  const byId = new Map<string, { name: string; parentId: string | null }>();
  for (const cat of state.cats) {
    byId.set(cat.id, overrides.get(cat.id) ?? { name: cat.name, parentId: cat.parentId });
  }
  for (const id of subtreeIds(state, rootId)) {
    const segments: string[] = [];
    let cursor: string | null = id;
    let guard = 0;
    while (cursor && guard < 64) {
      guard += 1;
      const entry = byId.get(cursor);
      if (!entry) break;
      segments.unshift(entry.name);
      cursor = entry.parentId;
    }
    if (cpLen(tagFor(dimensionName, segments)) > TAG_MAX_CHARS) return false;
  }
  return true;
}

async function categoryForm(
  ctx: PluginContext,
  options: { dimensionId: string; parentId?: string | null; categoryId?: string },
): Promise<PluginView> {
  const state = await loadState(ctx);
  const editing = options.categoryId ? state.catById.get(options.categoryId) : undefined;
  const excluded = editing ? new Set(subtreeIds(state, editing.id)) : new Set<string>();
  const parentOptions = [
    { value: "", label: PT("（根目录）", "(Top level)") },
    ...flattenedCategories(state, options.dimensionId)
      .filter((c) => !excluded.has(c.id))
      .map((c) => ({ value: c.id, label: uiPath(pathSegments(state, c)) as PluginText })),
  ];

  return {
    kind: "form",
    title: editing
      ? T(ctx, "编辑分类", "Edit category")
      : T(ctx, "新建分类", "New category"),
    fields: [
      {
        kind: "text",
        id: "name",
        label: PT("分类名称", "Category name"),
        value: editing?.name ?? "",
        placeholder: PT("例如：网络、渤海小吏", "e.g. Web fiction, an author name"),
      },
      {
        kind: "select",
        id: "parent",
        label: PT("父分类", "Parent category"),
        value: editing ? (editing.parentId ?? "") : (options.parentId ?? ""),
        options: parentOptions,
      },
    ],
    submitLabel: editing ? T(ctx, "保存", "Save") : T(ctx, "创建分类", "Create category"),
    onSubmit: async (values): Promise<PluginViewResult> => {
      // Re-read at submit time so sibling-duplicate and length checks run
      // against the current tree, not the snapshot from when the form opened.
      const state = await loadState(ctx);
      const dim = state.dimById.get(options.dimensionId);
      const editing = options.categoryId ? state.catById.get(options.categoryId) : undefined;
      if (!dim) return { fieldErrors: { name: T(ctx, "维度已不存在。", "This dimension no longer exists.") } };
      if (options.categoryId && !editing) {
        return { fieldErrors: { name: T(ctx, "这个分类已不存在。", "This category no longer exists.") } };
      }
      const nameError = nameFieldError(ctx, values.name);
      if (nameError) return { fieldErrors: { name: nameError } };
      const name = cleanName(values.name) as string;
      const parentId = typeof values.parent === "string" && values.parent !== "" ? values.parent : null;
      if (parentId && excluded.has(parentId)) {
        return { fieldErrors: { parent: T(ctx, "不能把分类移到自己或自己的子分类下。", "A category cannot move under itself.") } };
      }
      const duplicate = state.cats.some(
        (c) =>
          c.dimensionId === dim.id &&
          (c.parentId ?? null) === parentId &&
          c.id !== editing?.id &&
          c.name.toLowerCase() === name.toLowerCase(),
      );
      if (duplicate) {
        return { fieldErrors: { name: T(ctx, "同一父级下已有同名分类。", "A sibling category with this name exists.") } };
      }

      // Validate the projected tag length for this category and its subtree,
      // with the proposed name/parent applied to a hypothetical copy.
      const checkSegments = (segments: string[]): boolean => cpLen(tagFor(dim.name, segments)) <= TAG_MAX_CHARS;
      const ownSegments = parentId
        ? [...pathSegments(state, state.catById.get(parentId) as Category), name]
        : [name];
      if (!checkSegments(ownSegments)) {
        return { fieldErrors: { name: T(ctx, "完整标签路径会超过 64 字，请缩短名称或上层分类名。", "The full tag path would exceed 64 characters.") } };
      }
      if (editing) {
        const overrides = new Map([[editing.id, { name, parentId }]]);
        if (!subtreePathsFit(state, dim.name, editing.id, overrides)) {
          return { fieldErrors: { name: T(ctx, "子树中某个分类的完整标签路径会超过 64 字。", "A descendant's full tag path would exceed 64 characters.") } };
        }
      }

      const before = editing ? dimTagMap(state, dim.id) : new Map<string, string>();
      const category: Category = editing
        ? { ...editing, name, parentId }
        : { id: uid(), dimensionId: dim.id, parentId, name, sort: childrenOf(state, dim.id, parentId).length };
      await ctx.services.storage.collection(CATEGORIES).put(category.id, category);
      if (editing) await syncDimensionTags(ctx, dim.id, before);
      return {
        view: await rootView(ctx, dim.id),
        navigation: "reset",
        toast: editing
          ? T(ctx, `分类已保存为「${name}」，投影标签已同步。`, `Category saved; tags updated.`)
          : T(ctx, `分类「${name}」已创建`, `Category ${name} created`),
      };
    },
  };
}

async function assignCategoryForm(ctx: PluginContext, bookId: string, dimensionId: string): Promise<PluginView> {
  const state = await loadState(ctx);
  const dim = state.dimById.get(dimensionId);
  const book = state.bookById.get(bookId);
  if (!dim || !book) return noticeView(ctx, T(ctx, "书籍或维度已变更，请返回刷新。", "Book or dimension changed; go back and retry."));
  const current = state.assignByKey.get(assignKey(dimensionId, bookId));
  const options = [
    { value: "", label: PT("（清除该维度归类）", "(Clear in this dimension)") },
    ...flattenedCategories(state, dimensionId).map((cat) => ({
      value: cat.id,
      label: uiPath(pathSegments(state, cat)) as PluginText,
    })),
  ];
  return {
    kind: "form",
    title: T(ctx, `分类 · ${dim.name}`, `Classify · ${dim.name}`),
    fields: [
      {
        kind: "select",
        id: "category",
        label: PT(`《${book.title}》在「${dim.name}」中属于`, `Category of ${book.title} in ${dim.name}`),
        value: current?.categoryId ?? "",
        options,
        helperText: PT(
          "保存后会自动把投影标签同步到这本书上；清除归类会同时移除投影标签。",
          "Saving syncs the projected tag on this book; clearing removes it.",
        ),
      },
    ],
    submitLabel: T(ctx, "保存", "Save"),
    onSubmit: async (values): Promise<PluginViewResult> => {
      const categoryId = typeof values.category === "string" && values.category !== "" ? values.category : null;
      await setAssignment(ctx, bookId, dimensionId, categoryId);
      return {
        view: await rootView(ctx, dimensionId),
        navigation: "reset",
        toast: categoryId
          ? T(ctx, "分类已保存，标签已同步。", "Saved; tag synced.")
          : T(ctx, "已清除该维度的归类与投影标签。", "Cleared in this dimension."),
      };
    },
  };
}

async function moveCategoryForm(ctx: PluginContext, categoryId: string): Promise<PluginView> {
  const state = await loadState(ctx);
  const cat = state.catById.get(categoryId);
  if (!cat) return noticeView(ctx, T(ctx, "这个分类已不存在，请返回刷新。", "This category no longer exists."));
  const excluded = new Set(subtreeIds(state, cat.id));
  const options = [
    { value: "", label: PT("（根目录）", "(Top level)") },
    ...flattenedCategories(state, cat.dimensionId)
      .filter((c) => !excluded.has(c.id))
      .map((c) => ({ value: c.id, label: uiPath(pathSegments(state, c)) as PluginText })),
  ];
  return {
    kind: "form",
    title: T(ctx, "移动分类", "Move category"),
    fields: [
      {
        kind: "select",
        id: "parent",
        label: PT(`把「${cat.name}」移到…`, `Move “${cat.name}” under…`),
        value: cat.parentId ?? "",
        options,
        helperText: PT(
          `当前路径：${uiPath(pathSegments(state, cat))}。移动后，本分类及子分类下所有书籍的投影标签路径会同步更新。`,
          `Current path: ${uiPath(pathSegments(state, cat))}. Projected tag paths update after the move.`,
        ),
      },
    ],
    submitLabel: T(ctx, "移动", "Move"),
    onSubmit: async (values): Promise<PluginViewResult> => {
      const fresh = await loadState(ctx);
      const current = fresh.catById.get(categoryId);
      const dim = current ? fresh.dimById.get(current.dimensionId) : undefined;
      if (!current || !dim) {
        return { fieldErrors: { parent: T(ctx, "分类或维度已不存在，请返回刷新。", "Category or dimension is gone.") } };
      }
      const parentId = typeof values.parent === "string" && values.parent !== "" ? values.parent : null;
      if (parentId && subtreeIds(fresh, current.id).includes(parentId)) {
        return { fieldErrors: { parent: T(ctx, "不能移到自己或自己的子分类下。", "Cannot move under itself.") } };
      }
      const duplicate = fresh.cats.some(
        (c) =>
          c.dimensionId === dim.id &&
          (c.parentId ?? null) === parentId &&
          c.id !== current.id &&
          c.name.toLowerCase() === current.name.toLowerCase(),
      );
      if (duplicate) {
        return { fieldErrors: { parent: T(ctx, "目标位置已有同名分类。", "A category with this name exists there.") } };
      }
      const overrides = new Map([[current.id, { name: current.name, parentId }]]);
      if (!subtreePathsFit(fresh, dim.name, current.id, overrides)) {
        return { fieldErrors: { parent: T(ctx, "移动后子树中某个分类的标签路径会超过 64 字。", "A descendant's tag path would exceed 64 characters after this move.") } };
      }
      const before = dimTagMap(fresh, dim.id);
      await ctx.services.storage.collection(CATEGORIES).put(current.id, { ...current, parentId });
      await syncDimensionTags(ctx, dim.id, before);
      return {
        view: await rootView(ctx, dim.id),
        navigation: "reset",
        toast: T(ctx, `「${current.name}」已移动，投影标签已同步。`, `Moved ${current.name}; tags synced.`),
      };
    },
  };
}

function deleteCategoryForm(ctx: PluginContext, categoryId: string): PluginView {
  return {
    kind: "form",
    title: T(ctx, "删除分类", "Delete category"),
    fields: [
      {
        kind: "select",
        id: "mode",
        label: PT("如何处理子分类与书籍", "Handle subcategories and books"),
        value: "release",
        helperText: PT(
          "删除分类只改分类结构与本维度归类：书籍始终保留在书架上，只是解除归类并移除对应的投影标签。",
          "Deleting a category only changes structure and this dimension's assignments — books always stay on the shelf; they are unclassified and the projected tag is removed.",
        ),
        options: [
          { value: "release", label: PT("仅删除本级：子分类上移一级，本级书籍解除归类（推荐）", "Delete only this level: subcategories move up, books here are unclassified (recommended)") },
          { value: "purge", label: PT("删除整棵子树：子分类一并删除，子树内书籍解除归类", "Delete the whole subtree: subcategories go too, its books are unclassified") },
        ],
      },
      {
        kind: "checkbox",
        id: "confirm",
        label: PT("我确认删除这个分类", "I confirm deleting this category"),
        value: false,
      },
    ],
    submitLabel: T(ctx, "删除", "Delete"),
    onSubmit: async (values): Promise<PluginViewResult> => {
      if (values.confirm !== true) {
        return { fieldErrors: { confirm: T(ctx, "请先勾选确认。", "Please tick to confirm.") } };
      }
      const state = await loadState(ctx);
      const cat = state.catById.get(categoryId);
      if (!cat) return { view: await rootView(ctx), navigation: "reset" };
      const before = dimTagMap(state, cat.dimensionId);
      const subtree = subtreeIds(state, cat.id);
      const subtreeSet = new Set(subtree);
      const changes: PluginDocumentChange[] = [];
      const assignments = state.assigns.filter(
        (a) => a.dimensionId === cat.dimensionId && subtreeSet.has(a.categoryId),
      );
      if (values.mode === "purge") {
        for (const assignment of assignments) {
          const id = assignKey(assignment.dimensionId, assignment.bookId);
          changes.push({
            collection: ASSIGNMENTS,
            id,
            expectedRevision: state.documents.assignments.get(id) ?? null,
            kind: "delete",
          });
        }
        for (const id of subtree) {
          changes.push({
            collection: CATEGORIES,
            id,
            expectedRevision: state.documents.categories.get(id) ?? null,
            kind: "delete",
          });
        }
      } else {
        for (const child of state.cats.filter((c) => c.parentId === cat.id)) {
          changes.push({
            collection: CATEGORIES,
            id: child.id,
            expectedRevision: state.documents.categories.get(child.id) ?? null,
            kind: "put",
            data: { ...child, parentId: cat.parentId },
          });
        }
        // Release semantics: books directly here leave the classification
        // (they stay on the shelf); only subcategories bubble up.
        for (const assignment of assignments.filter((a) => a.categoryId === cat.id)) {
          const id = assignKey(assignment.dimensionId, assignment.bookId);
          changes.push({
            collection: ASSIGNMENTS,
            id,
            expectedRevision: state.documents.assignments.get(id) ?? null,
            kind: "delete",
          });
        }
        changes.push({
          collection: CATEGORIES,
          id: cat.id,
          expectedRevision: state.documents.categories.get(cat.id) ?? null,
          kind: "delete",
        });
      }
      await applyAll(ctx, changes);
      await syncDimensionTags(ctx, cat.dimensionId, before);
      return {
        view: await rootView(ctx, cat.dimensionId),
        navigation: "reset",
        toast: T(ctx, "分类已删除，投影标签已同步。", "Category deleted; tags synced."),
      };
    },
  };
}

function deleteDimensionForm(ctx: PluginContext, dimensionId: string): PluginView {
  return {
    kind: "form",
    title: T(ctx, "删除维度", "Delete dimension"),
    fields: [
      {
        kind: "checkbox",
        id: "confirm",
        label: PT("我确认删除这个维度及其全部分类（书籍保留）", "I confirm deleting this dimension and its categories (books are kept)"),
        value: false,
      },
    ],
    submitLabel: T(ctx, "删除维度", "Delete dimension"),
    onSubmit: async (values): Promise<PluginViewResult> => {
      if (values.confirm !== true) {
        return { fieldErrors: { confirm: T(ctx, "请先勾选确认。", "Please tick to confirm.") } };
      }
      const state = await loadState(ctx);
      const dim = state.dimById.get(dimensionId);
      if (!dim) return { view: await rootView(ctx), navigation: "reset" };
      const before = dimTagMap(state, dimensionId);
      const changes: PluginDocumentChange[] = [];
      for (const assignment of state.assigns.filter((a) => a.dimensionId === dimensionId)) {
        const id = assignKey(assignment.dimensionId, assignment.bookId);
        changes.push({
          collection: ASSIGNMENTS,
          id,
          expectedRevision: state.documents.assignments.get(id) ?? null,
          kind: "delete",
        });
      }
      for (const cat of state.cats.filter((c) => c.dimensionId === dimensionId)) {
        changes.push({
          collection: CATEGORIES,
          id: cat.id,
          expectedRevision: state.documents.categories.get(cat.id) ?? null,
          kind: "delete",
        });
      }
      changes.push({
        collection: DIMENSIONS,
        id: dim.id,
        expectedRevision: state.documents.dimensions.get(dim.id) ?? null,
        kind: "delete",
      });
      await applyAll(ctx, changes);
      await syncDimensionTags(ctx, dimensionId, before);
      return {
        view: await rootView(ctx),
        navigation: "reset",
        toast: T(ctx, `维度「${dim.name}」已删除。`, `Dimension ${dim.name} deleted.`),
      };
    },
  };
}

function rebuildForm(ctx: PluginContext): PluginView {
  return {
    kind: "form",
    title: T(ctx, "从标签重建分类", "Rebuild taxonomy from tags"),
    fields: [
      {
        kind: "checkbox",
        id: "confirm",
        label: PT(
          "把所有书籍的「分类·维度/路径」托管标签读回来，补齐维度、分类树和归属记录（已有记录按标签覆盖）",
          "Read every book's 分类·dimension/path tags back and rebuild dimensions, trees and assignments (tags win)",
        ),
        value: false,
      },
    ],
    submitLabel: T(ctx, "开始重建", "Rebuild"),
    onSubmit: async (values): Promise<PluginViewResult> => {
      if (values.confirm !== true) {
        return { fieldErrors: { confirm: T(ctx, "请先勾选确认。", "Please tick to confirm.") } };
      }
      const state = await loadState(ctx);
      const dimByLowerName = new Map(state.dims.map((d) => [d.name.toLowerCase(), d]));
      const catByKey = new Map<string, Category>();
      for (const cat of state.cats) {
        catByKey.set(`${cat.dimensionId}|${cat.parentId ?? ""}|${cat.name.toLowerCase()}`, cat);
      }
      const changes: PluginDocumentChange[] = [];
      let dimsCreated = 0;
      let catsCreated = 0;
      let assigned = 0;
      let conflicts = 0;
      const assignedKeys = new Set<string>();

      const ensureDimension = (name: string): Dimension => {
        const existing = dimByLowerName.get(name.toLowerCase());
        if (existing) return existing;
        const dim: Dimension = { id: uid(), name, sort: 1000 + dimsCreated, createdAt: new Date().toISOString() };
        dimsCreated += 1;
        dimByLowerName.set(name.toLowerCase(), dim);
        changes.push({ collection: DIMENSIONS, id: dim.id, expectedRevision: null, kind: "put", data: dim });
        return dim;
      };
      const ensureCategory = (dim: Dimension, parentId: string | null, name: string): Category => {
        const key = `${dim.id}|${parentId ?? ""}|${name.toLowerCase()}`;
        const existing = catByKey.get(key);
        if (existing) return existing;
        const cat: Category = { id: uid(), dimensionId: dim.id, parentId, name, sort: catsCreated };
        catsCreated += 1;
        catByKey.set(key, cat);
        changes.push({ collection: CATEGORIES, id: cat.id, expectedRevision: null, kind: "put", data: cat });
        return cat;
      };

      const assignmentChanges = new Map<string, PluginDocumentChange>();
      for (const book of state.books) {
        for (const tag of book.tags ?? []) {
          const parsed = parseProjectedTag(tag);
          if (!parsed || parsed.segments.length === 0) continue;
          const dimName = cleanName(parsed.dimensionName);
          const segments = parsed.segments.map((s) => cleanName(s));
          if (!dimName || segments.some((s) => s === null)) continue;
          const dim = ensureDimension(dimName);
          let parentId: string | null = null;
          let cat: Category | undefined;
          for (const segment of segments as string[]) {
            cat = ensureCategory(dim, parentId, segment);
            parentId = cat.id;
          }
          if (!cat) continue;
          const key = assignKey(dim.id, book.id);
          if (assignedKeys.has(key)) conflicts += 1;
          assignedKeys.add(key);
          // One document per (dimension, book): duplicate tags for the same
          // dimension keep the last write instead of colliding in the batch.
          assignmentChanges.set(key, {
            collection: ASSIGNMENTS,
            id: key,
            expectedRevision: state.documents.assignments.get(key) ?? null,
            kind: "put",
            data: { bookId: book.id, dimensionId: dim.id, categoryId: cat.id } satisfies Assignment,
            bookId: book.id,
          });
        }
      }
      assigned = assignmentChanges.size;
      changes.push(...assignmentChanges.values());
      await applyAll(ctx, changes);
      return {
        view: await rootView(ctx),
        navigation: "reset",
        toast: T(
          ctx,
          `重建完成：新建 ${dimsCreated} 个维度、${catsCreated} 个分类，写入 ${assigned} 条归属${conflicts > 0 ? `（${conflicts} 条同维度重复标签已以后者为准）` : ""}。`,
          `Rebuilt: ${dimsCreated} dimensions, ${catsCreated} categories, ${assigned} assignments.`,
        ),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

const plugin: PluginModule = {
  activate(ctx) {
    ctx.contributions.headerActions.register({
      id: "taxonomy",
      title: PT("多维分类", "Taxonomy") as PluginText,
      icon: "folder",
      surface: "shelf",
      presentation: "page",
      view: async () => rootView(ctx),
    });

    ctx.contributions.contextActions.register({
      id: "classify-book",
      title: PT("加入分类…", "Classify…") as PluginText,
      icon: "folder",
      surface: "book",
      presentation: "dialog",
      run: async (input) => {
        if (input.surface !== "book") return undefined;
        return { view: await assignFlowView(ctx, input.book.id) };
      },
    });

    ctx.contributions.commands.register({
      id: "open-taxonomy",
      title: PT("打开多维分类", "Open taxonomy") as PluginText,
      icon: "folder",
      keywords: "taxonomy 分类 维度 标签",
      run: async () => ({ view: await rootView(ctx) }),
    });

    // Keep assignment documents in step when a book leaves the library.
    ctx.domains.library?.events.subscribe(
      "book.removed",
      async (event) => {
        try {
          const reaction = ctx.withEvent(event);
          const bookId = event.payload.bookId;
          const docs = await reaction.services.storage
            .collection(ASSIGNMENTS)
            .list<{ bookId: string }>( { bookId, limit: 200 });
          for (const doc of docs) {
            await reaction.services.storage.collection(ASSIGNMENTS).delete(doc.id);
          }
        } catch (error) {
          console.warn("shelf-taxonomy: failed to clean assignments for removed book", error);
        }
      },
      { ruleId: "removed-book-cleanup" },
    );

    // Tag-drift repair runs lazily from the first view instead of activate():
    // activation is a read-and-declare pass; writes start from user actions.
    reconcileDone = false;
  },
};

export default plugin;
