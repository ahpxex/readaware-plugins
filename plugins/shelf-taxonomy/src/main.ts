/**
 * Shelf Taxonomy: the reader's own multi-dimensional classification system.
 *
 * A *dimension* is an independent facet (e.g. 主题, 用途). Inside a dimension,
 * categories form a tree; a book is filed under one category per dimension,
 * and may sit in a different category in every dimension.
 *
 * Where the truth lives
 * ---------------------
 * A book's place in a dimension is a tag on the book: `分类·{dimension}/{path}`.
 * Tags are library data, so they travel with sync and backups; plugin storage
 * stays on this device. The tags are therefore the only record of which book
 * sits where, and every view derives the taxonomy from them. Nothing here ever
 * removes a tag because this device does not recognise it: a tag written on
 * another device simply shows up as its category.
 *
 * Plugin storage keeps only what a tag cannot express: dimensions and
 * categories created on this device that may still be empty, and the order of
 * dimensions. Both collections are keyed by normalized path, so a stored entry
 * and a tag naming the same path are the same category.
 *
 * Tag identity follows the host (`tag_key` in crates/store book_metadata.rs and
 * `tagKey` in packages/core): NFC, trimmed, inner whitespace collapsed,
 * lowercased. Renames and moves go through the host's tag rename, which
 * rewrites every book at once and travels to other devices as one rename.
 */
import type {
  PluginAction,
  PluginBook,
  PluginContext,
  PluginDocumentChange,
  PluginLocalizedText,
  PluginMigrationContext,
  PluginModule,
  PluginText,
  PluginTreeNode,
  PluginDisposable,
  PluginReactionEvent,
  PluginView,
  PluginViewChannel,
  PluginViewResult,
} from "@readaware/plugin-api";

// ---------------------------------------------------------------------------
// Constants and small helpers
// ---------------------------------------------------------------------------

const DIMENSIONS = "dimensions";
const CATEGORIES = "categories";
/** Schema 1 only: per-book assignment documents, superseded by tags. */
const LEGACY_ASSIGNMENTS = "assignments";

const TAG_PREFIX = "分类·";
/** Host limit on one tag (`TAG_MAX_CHARS`), in code points. */
const TAG_MAX_CHARS = 64;
const LAST_DIMENSION_KEY = "lastDimensionId";

/** Host view limits (apps/web plugin-view.ts). */
const MAX_TREE_NODES = 500;
const MAX_TREE_LEVELS = 12;
const MAX_VIEW_ACTIONS = 20;
const MAX_SELECT_OPTIONS = 500;

/** Category depth that still leaves a tree level for the books under it. */
const MAX_CATEGORY_DEPTH = MAX_TREE_LEVELS - 1;
/** Keeps a dimension's tree, plus its "Unclassified" node, inside one snapshot and every category picker inside one select. */
const MAX_CATEGORIES_PER_DIMENSION = 480;
/** Dimension switchers shown inline next to the four fixed root actions. */
const MAX_INLINE_DIMENSIONS = MAX_VIEW_ACTIONS - 4;

type Dimension = { id: string; name: string; sort: number };
type Category = {
  id: string;
  dimensionId: string;
  parentId: string | null;
  name: string;
  /** Names from the top-level category down to this one. */
  segments: string[];
};
/** One projected tag on one book. */
type Placement = { bookId: string; dimensionId: string; categoryId: string; tag: string };

/** Stored on this device (schema 2). Document id: `dimensionKey`. */
type StoredDimension = { name: string; sort: number };
/** Stored on this device (schema 2). Document id: `categoryKey`. */
type StoredCategory = { dimension: string; segments: string[] };

/** The host's display spelling of a tag or name. */
const normalize = (text: string): string => text.normalize("NFC").trim().split(/\s+/u).filter(Boolean).join(" ");

/** The host's identity of a tag or name: equal keys are one tag. */
const nameKey = (text: string): string => normalize(text).toLowerCase();

const dimensionKey = (name: string): string => nameKey(name);

const categoryKey = (dimensionName: string, segments: string[]): string =>
  [dimensionKey(dimensionName), ...segments.map(nameKey)].join("/");

/** Length in code points, the unit the host counts tags in. */
const cpLen = (text: string): number => [...text].length;

function uid(): string {
  const cryptoObject = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === "function") return cryptoObject.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const isZh = (ctx: PluginContext): boolean => ctx.locale.toLowerCase().startsWith("zh");

function T(ctx: PluginContext, zhHans: string, english: string): string {
  return isZh(ctx) ? zhHans : english;
}

function PT(zhHans: string, english: string): PluginLocalizedText {
  return { default: english, translations: { "zh-Hans": zhHans } };
}

/** A dimension or category name: the host's tag spelling, without the path separator. */
function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = normalize(raw);
  if (!name || name.includes("/") || /[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

function tagFor(dimensionName: string, segments: string[]): string {
  return `${TAG_PREFIX}${dimensionName}/${segments.join("/")}`;
}

/** A projected tag's dimension and category path, or null for any other tag. */
function parseProjectedTag(tag: string): { dimensionName: string; segments: string[] } | null {
  const normalized = normalize(tag);
  if (!normalized.startsWith(TAG_PREFIX)) return null;
  const parts = normalized.slice(TAG_PREFIX.length).split("/").map(cleanName);
  if (parts.length < 2 || parts.some((part) => part === null)) return null;
  const [dimensionName, ...segments] = parts as string[];
  return { dimensionName: dimensionName as string, segments };
}

function hostCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function busy(): Error {
  return Object.assign(new Error("taxonomy storage changed while writing"), { code: "plugin/data-busy" });
}

async function logWarning(ctx: PluginContext, event: string, error: unknown): Promise<void> {
  try {
    await ctx.services.logging.write({ level: "warn", event, ...(hostCode(error) ? { errorCode: hostCode(error) } : {}) });
  } catch {
    // Logging is best-effort by contract; a refused log entry has nowhere else to go.
  }
}

/**
 * The taxonomy spans the whole shelf and its renames rewrite tags on every
 * book, so every entry point needs an all-books grant and library writes. A
 * narrower grant would also show a partial shelf and make a partial taxonomy.
 */
function accessProblem(ctx: PluginContext): string | null {
  if (ctx.grants.book.mode !== "all") {
    return T(
      ctx,
      "当前插件授权只覆盖单本书，无法管理整个书架的分类。请在插件设置里改成整库授权后重新启用。",
      "This plugin holds a single-book grant and cannot organise the whole shelf. Reinstall it with an all-books grant.",
    );
  }
  if (!ctx.domains.library?.commands) {
    return T(ctx, "缺少书库读写权限，无法打开多维分类。", "Library access is missing.");
  }
  return null;
}

function noticeView(ctx: PluginContext, message: string): PluginView {
  return { kind: "markdown", title: T(ctx, "多维分类", "Taxonomy"), markdown: message };
}

/**
 * A browsing view that stays current. The host keeps a covered view as it was
 * and shows it unchanged on Back, so a category page left for "Add books"
 * would still list no books. While a frame is visible it is subscribed, and it
 * is rebuilt from the shelf whenever its books' tags or this plugin's
 * dimensions and categories change, and once each time it becomes visible.
 */
async function liveView(ctx: PluginContext, build: () => Promise<PluginView>): Promise<PluginView> {
  return {
    ...(await build()),
    live: {
      subscribe(channel: PluginViewChannel): PluginDisposable {
        let active = true;
        let revision = 0;
        let queued = false;
        let running: Promise<void> = Promise.resolve();
        // Rebuilds in order, folding the notifications that arrive while one
        // is waiting into it. The returned promise holds the reaction lease of
        // the change that caused it until the snapshot lands.
        const publish = (event?: PluginReactionEvent): Promise<void> => {
          if (!active || queued) return running;
          queued = true;
          running = running.then(async () => {
            queued = false;
            if (!active) return;
            try {
              const { live: _live, onClose: _onClose, size: _size, ...view } = await build();
              if (active) await ctx.withEvent(event).services.ui.publishView(channel, { revision: ++revision, view });
            } catch (error) {
              await logWarning(ctx, "shelf-taxonomy.view-refresh-failed", error);
            }
          });
          return running;
        };
        const storage = ctx.services.storage;
        const subscriptions = [
          storage.observeDocuments({ collection: DIMENSIONS, kind: "page" }, (_snapshot, event) => publish(event)),
          storage.observeDocuments({ collection: CATEGORIES, kind: "page" }, (_snapshot, event) => publish(event)),
          ...(ctx.domains.library
            ? [ctx.domains.library.events.observeInvalidation((_change, event) => publish(event))]
            : []),
        ];
        return {
          dispose() {
            active = false;
            for (const subscription of subscriptions) subscription.dispose();
          },
        };
      },
    },
  };
}

// ---------------------------------------------------------------------------
// State: tags plus this device's stored structure
// ---------------------------------------------------------------------------

type StorageLike = PluginContext["services"]["storage"] | PluginMigrationContext["storage"];
type LoadedDoc<T> = { id: string; data: T; revision: string };

async function listCollection<T>(storage: StorageLike, name: string): Promise<LoadedDoc<T>[]> {
  const collection = storage.collection(name);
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
  throw busy();
}

async function applyAll(storage: StorageLike, changes: PluginDocumentChange[]): Promise<void> {
  for (let i = 0; i < changes.length; i += 100) {
    const result = await storage.applyDocuments(changes.slice(i, i + 100));
    if (result.status === "conflict") throw busy();
  }
}

function isStoredDimension(value: unknown): value is StoredDimension {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.name === "string" && typeof v.sort === "number";
}

function isStoredCategory(value: unknown): value is StoredCategory {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.dimension === "string" &&
    Array.isArray(v.segments) &&
    v.segments.length > 0 &&
    v.segments.every((segment) => typeof segment === "string")
  );
}

type State = {
  dims: Dimension[];
  cats: Category[];
  dimById: Map<string, Dimension>;
  catById: Map<string, Category>;
  children: Map<string, Category[]>;
  placements: Placement[];
  /** `dimensionId\nbookId` -> the book's placements in that dimension (normally one). */
  placementsOf: Map<string, Placement[]>;
  /** Revisions of this device's stored documents, by id. */
  stored: { dimensions: Map<string, string>; categories: Map<string, string> };
  books: PluginBook[];
  bookById: Map<string, PluginBook>;
};

const childKey = (dimensionId: string, parentId: string | null): string => `${dimensionId}\n${parentId ?? ""}`;
const placementKey = (dimensionId: string, bookId: string): string => `${dimensionId}\n${bookId}`;

async function loadState(ctx: PluginContext): Promise<State> {
  const library = ctx.domains.library;
  const [dimDocs, catDocs, books] = await Promise.all([
    listCollection<unknown>(ctx.services.storage, DIMENSIONS),
    listCollection<unknown>(ctx.services.storage, CATEGORIES),
    library ? library.queries.books.list() : Promise.resolve([] as PluginBook[]),
  ]);

  const dimById = new Map<string, Dimension>();
  const catById = new Map<string, Category>();
  const children = new Map<string, Category[]>();

  // Stored dimensions keep their order; ones known only from tags follow.
  for (const doc of dimDocs) {
    if (!isStoredDimension(doc.data)) continue;
    const name = cleanName(doc.data.name);
    if (!name || dimById.has(dimensionKey(name))) continue;
    dimById.set(dimensionKey(name), { id: dimensionKey(name), name, sort: doc.data.sort });
  }
  let nextSort = Math.max(0, ...[...dimById.values()].map((d) => d.sort + 1));
  const ensureDimension = (name: string): Dimension => {
    const id = dimensionKey(name);
    let dim = dimById.get(id);
    if (!dim) {
      dim = { id, name, sort: nextSort };
      nextSort += 1;
      dimById.set(id, dim);
    }
    return dim;
  };
  // Every prefix of a path is a category, whether or not it holds books itself.
  const ensureCategory = (dim: Dimension, segments: string[]): Category => {
    let parent = null as Category | null;
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const path = segments.slice(0, depth);
      const id = categoryKey(dim.name, path);
      let cat = catById.get(id);
      if (!cat) {
        cat = {
          id,
          dimensionId: dim.id,
          parentId: parent?.id ?? null,
          name: path[path.length - 1] as string,
          segments: parent ? [...parent.segments, path[path.length - 1] as string] : path,
        };
        catById.set(id, cat);
        const siblings = children.get(childKey(dim.id, cat.parentId)) ?? [];
        siblings.push(cat);
        children.set(childKey(dim.id, cat.parentId), siblings);
      }
      parent = cat;
    }
    return parent as Category;
  };

  // Tags first: they are the shared record, so their spelling wins.
  const placements: Placement[] = [];
  const placementsOf = new Map<string, Placement[]>();
  for (const book of books) {
    for (const tag of book.tags ?? []) {
      const parsed = parseProjectedTag(tag);
      if (!parsed) continue;
      const dim = ensureDimension(parsed.dimensionName);
      const cat = ensureCategory(dim, parsed.segments);
      const placement: Placement = { bookId: book.id, dimensionId: dim.id, categoryId: cat.id, tag };
      placements.push(placement);
      const key = placementKey(dim.id, book.id);
      placementsOf.set(key, [...(placementsOf.get(key) ?? []), placement]);
    }
  }
  for (const doc of catDocs) {
    if (!isStoredCategory(doc.data)) continue;
    const dimName = cleanName(doc.data.dimension);
    const segments = doc.data.segments.map(cleanName);
    if (!dimName || segments.some((s) => s === null)) continue;
    ensureCategory(ensureDimension(dimName), segments as string[]);
  }

  for (const siblings of children.values()) siblings.sort((a, b) => a.name.localeCompare(b.name));
  const dims = [...dimById.values()].sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
  return {
    dims,
    cats: [...catById.values()],
    dimById,
    catById,
    children,
    placements,
    placementsOf,
    stored: {
      dimensions: new Map(dimDocs.map((d) => [d.id, d.revision])),
      categories: new Map(catDocs.map((d) => [d.id, d.revision])),
    },
    books,
    bookById: new Map(books.map((b) => [b.id, b])),
  };
}

function childrenOf(state: State, dimensionId: string, parentId: string | null): Category[] {
  return state.children.get(childKey(dimensionId, parentId)) ?? [];
}

const uiPath = (segments: string[]): string => segments.join(" › ");

function subtreeIds(state: State, rootId: string): string[] {
  const root = state.catById.get(rootId);
  if (!root) return [];
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const cat = stack.pop() as Category;
    out.push(cat.id);
    stack.push(...childrenOf(state, cat.dimensionId, cat.id));
  }
  return out;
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

function placementsIn(state: State, dimensionId: string, bookId: string): Placement[] {
  return state.placementsOf.get(placementKey(dimensionId, bookId)) ?? [];
}

function booksDirectlyIn(state: State, categoryId: string): PluginBook[] {
  const seen = new Set<string>();
  const out: PluginBook[] = [];
  for (const placement of state.placements) {
    if (placement.categoryId !== categoryId || seen.has(placement.bookId)) continue;
    seen.add(placement.bookId);
    const book = state.bookById.get(placement.bookId);
    if (book) out.push(book);
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

/** Direct and subtree book counts for one category. */
function bookCounts(state: State, categoryId: string): { direct: number; total: number } {
  const subtree = new Set(subtreeIds(state, categoryId));
  const direct = new Set<string>();
  const total = new Set<string>();
  for (const placement of state.placements) {
    if (placement.categoryId === categoryId) direct.add(placement.bookId);
    if (subtree.has(placement.categoryId)) total.add(placement.bookId);
  }
  return { direct: direct.size, total: total.size };
}

function countSubtitle(ctx: PluginContext, counts: { direct: number; total: number }): string {
  return counts.total > counts.direct
    ? T(ctx, `${counts.direct} 本 · 含子分类共 ${counts.total} 本`, `${counts.direct} · ${counts.total} incl. subcategories`)
    : T(ctx, `${counts.direct} 本`, `${counts.direct}`);
}

function bookSubtitle(book: PluginBook | undefined): string | undefined {
  if (!book) return undefined;
  return book.author || book.format;
}

function categoryOptions(state: State, cats: Category[]): { value: string; label: PluginText }[] {
  // The host takes at most 500 options; creation keeps a dimension below that.
  return cats.slice(0, MAX_SELECT_OPTIONS - 1).map((c) => ({ value: c.id, label: uiPath(c.segments) }));
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

function libraryCommands(ctx: PluginContext): NonNullable<NonNullable<PluginContext["domains"]["library"]>["commands"]> {
  const commands = ctx.domains.library?.commands;
  if (!commands) throw Object.assign(new Error("library writes are unavailable"), { code: "plugin/permission-denied" });
  return commands;
}

/** Store categories on this device so they outlive their last book here. */
function keepCategories(state: State, ids: Iterable<string>): PluginDocumentChange[] {
  const changes: PluginDocumentChange[] = [];
  for (const id of ids) {
    const cat = state.catById.get(id);
    const dim = cat ? state.dimById.get(cat.dimensionId) : undefined;
    if (!cat || !dim || state.stored.categories.has(id)) continue;
    changes.push({
      collection: CATEGORIES,
      id,
      expectedRevision: null,
      kind: "put",
      data: { dimension: dim.name, segments: cat.segments } satisfies StoredCategory,
    });
  }
  return changes;
}

/** File a book under one category of a dimension, or clear it there. */
async function setPlacement(
  ctx: PluginContext,
  bookId: string,
  dimensionId: string,
  categoryId: string | null,
): Promise<void> {
  const state = await loadState(ctx);
  const dim = state.dimById.get(dimensionId);
  const cat = categoryId ? state.catById.get(categoryId) : undefined;
  if (!dim || (categoryId && (!cat || cat.dimensionId !== dimensionId))) {
    throw Object.assign(new Error("category changed"), { code: "plugin/invalid-argument" });
  }
  const current = placementsIn(state, dimensionId, bookId);
  const add = cat ? tagFor(dim.name, cat.segments) : null;
  const remove = current.map((p) => p.tag).filter((tag) => !add || nameKey(tag) !== nameKey(add));
  const alreadyThere = add !== null && current.some((p) => nameKey(p.tag) === nameKey(add));
  if (remove.length === 0 && (add === null || alreadyThere)) return;
  // A category this book leaves stays put on this device even when it empties.
  await applyAll(ctx.services.storage, keepCategories(state, current.map((p) => p.categoryId)));
  await libraryCommands(ctx).books.changeTags([bookId], {
    ...(add && !alreadyThere ? { add: [add] } : {}),
    ...(remove.length > 0 ? { remove } : {}),
  });
}

/**
 * Rewrite category paths in one dimension: `rewrite` maps a category to its
 * new path, or null to drop it. Tags are renamed or removed through the host,
 * which updates every book in one step per tag; this device's stored
 * documents follow.
 */
async function rewritePaths(
  ctx: PluginContext,
  state: State,
  dimensionId: string,
  /** The dimension's name afterwards, or null when the dimension is deleted. */
  target: string | null,
  rewrite: (cat: Category) => string[] | null,
): Promise<void> {
  const dim = state.dimById.get(dimensionId) as Dimension;
  const newDimensionName = target ?? dim.name;
  const commands = libraryCommands(ctx);

  // Distinct tags by host identity; each rename or removal covers every book.
  const removals = new Map<string, string>();
  const renames = new Map<string, { from: string; to: string }>();
  for (const placement of state.placements) {
    if (placement.dimensionId !== dimensionId) continue;
    const cat = state.catById.get(placement.categoryId) as Category;
    const segments = rewrite(cat);
    if (!segments) removals.set(nameKey(placement.tag), placement.tag);
    else if (tagFor(newDimensionName, segments) !== placement.tag) {
      renames.set(nameKey(placement.tag), { from: placement.tag, to: tagFor(newDimensionName, segments) });
    }
  }
  // Removals first: a rename may land on a path whose old tag is going away.
  for (const tag of removals.values()) await commands.tags.remove(tag);
  // A rename onto a tag that still exists merges the two, so a rename waits
  // until no pending rename still starts from its target (deleting a level
  // shifts paths up: a/x/x becomes a/x while a/x itself becomes x).
  const pending = new Map(renames);
  while (pending.size > 0) {
    const ready = [...pending.entries()].filter(
      ([fromKey, op]) => nameKey(op.to) === fromKey || !pending.has(nameKey(op.to)),
    );
    if (ready.length === 0) {
      // A cycle of renames: park one under a unique name and finish it last.
      const [fromKey, op] = [...pending.entries()][0] as [string, { from: string; to: string }];
      const parked = `${TAG_PREFIX}~${uid()}`;
      await commands.tags.rename(op.from, parked);
      pending.delete(fromKey);
      pending.set(nameKey(parked), { from: parked, to: op.to });
      continue;
    }
    for (const [fromKey, op] of ready) {
      await commands.tags.rename(op.from, op.to);
      pending.delete(fromKey);
    }
  }

  // Stored documents: every delete first, then the puts, since a new path may
  // reuse an id another category is leaving.
  const deletes = new Map<string, PluginDocumentChange>();
  const puts = new Map<string, PluginDocumentChange>();
  for (const cat of state.cats) {
    if (cat.dimensionId !== dimensionId || !state.stored.categories.has(cat.id)) continue;
    const segments = rewrite(cat);
    const unchanged = segments !== null && newDimensionName === dim.name && segments.join("/") === cat.segments.join("/");
    if (unchanged) continue;
    deletes.set(`${CATEGORIES}\n${cat.id}`, {
      collection: CATEGORIES,
      id: cat.id,
      expectedRevision: state.stored.categories.get(cat.id) ?? null,
      kind: "delete",
    });
    if (segments) {
      const id = categoryKey(newDimensionName, segments);
      puts.set(`${CATEGORIES}\n${id}`, {
        collection: CATEGORIES,
        id,
        expectedRevision: null,
        kind: "put",
        data: { dimension: newDimensionName, segments } satisfies StoredCategory,
      });
    }
  }
  if ((target === null || target !== dim.name) && state.stored.dimensions.has(dim.id)) {
    deletes.set(`${DIMENSIONS}\n${dim.id}`, {
      collection: DIMENSIONS,
      id: dim.id,
      expectedRevision: state.stored.dimensions.get(dim.id) ?? null,
      kind: "delete",
    });
  }
  // A category known here only through tags would vanish once no tag below it
  // remains (moving or deleting its last child): store it at its new path.
  const remaining = new Set<string>();
  for (const placement of state.placements) {
    if (placement.dimensionId !== dimensionId) continue;
    const segments = rewrite(state.catById.get(placement.categoryId) as Category);
    for (let depth = 1; segments && depth <= segments.length; depth += 1) {
      remaining.add(categoryKey(newDimensionName, segments.slice(0, depth)));
    }
  }
  for (const cat of state.cats) {
    if (cat.dimensionId !== dimensionId || state.stored.categories.has(cat.id)) continue;
    const segments = rewrite(cat);
    if (!segments) continue;
    const id = categoryKey(newDimensionName, segments);
    if (remaining.has(id) || puts.has(`${CATEGORIES}\n${id}`)) continue;
    puts.set(`${CATEGORIES}\n${id}`, {
      collection: CATEGORIES,
      id,
      expectedRevision: null,
      kind: "put",
      data: { dimension: newDimensionName, segments } satisfies StoredCategory,
    });
  }
  // A surviving dimension is stored under its name afterwards, including one
  // known here only through tags: a change made to it here keeps it even when
  // the change leaves it with no categories at all.
  const newDimensionId = dimensionKey(newDimensionName);
  if (target !== null && (target !== dim.name || !state.stored.dimensions.has(dim.id))) {
    puts.set(`${DIMENSIONS}\n${newDimensionId}`, {
      collection: DIMENSIONS,
      id: newDimensionId,
      expectedRevision: null,
      kind: "put",
      data: { name: newDimensionName, sort: dim.sort } satisfies StoredDimension,
    });
  }
  // A put over a document deleted in the same step replaces it in place.
  for (const [key, change] of puts) {
    const deleted = deletes.get(key);
    if (deleted) {
      deletes.delete(key);
      puts.set(key, { ...change, expectedRevision: deleted.expectedRevision });
    }
  }
  await applyAll(ctx.services.storage, [...deletes.values()]);
  await applyAll(ctx.services.storage, [...puts.values()]);
}

/** Would every rewritten path fit the host's tag length and the tree depth? */
function pathsProblem(
  ctx: PluginContext,
  state: State,
  dimensionName: string,
  ids: string[],
  rewrite: (cat: Category) => string[] | null,
): string | null {
  for (const id of ids) {
    const cat = state.catById.get(id);
    const segments = cat ? rewrite(cat) : null;
    if (!segments) continue;
    if (cpLen(tagFor(dimensionName, segments)) > TAG_MAX_CHARS) {
      return T(
        ctx,
        `「${uiPath(segments)}」的完整标签会超过 ${TAG_MAX_CHARS} 字，请缩短名称或上层分类名。`,
        `The full tag for “${uiPath(segments)}” would exceed ${TAG_MAX_CHARS} characters.`,
      );
    }
    if (segments.length > MAX_CATEGORY_DEPTH) {
      return T(ctx, `分类最多 ${MAX_CATEGORY_DEPTH} 层。`, `Categories nest at most ${MAX_CATEGORY_DEPTH} levels deep.`);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Open a book through the host command shelf
// ---------------------------------------------------------------------------

async function openBook(ctx: PluginContext, bookId: string): Promise<PluginViewResult> {
  const execute = ctx.services.ui.commands?.execute;
  if (!execute) return { view: await bookView(ctx, bookId), navigation: "push" };
  try {
    const receipt = await execute({ id: "open-book", args: { bookId } });
    if (receipt.status === "completed") return undefined;
    return { toast: T(ctx, "这本书没能完整打开，请在书架上再试一次。", "The book did not open cleanly.") };
  } catch (error) {
    await logWarning(ctx, "open-book-failed", error);
    return { view: await bookView(ctx, bookId), navigation: "push" };
  }
}

async function rememberDimension(ctx: PluginContext, dimensionId: string): Promise<void> {
  try {
    await ctx.services.storage.set(LAST_DIMENSION_KEY, dimensionId);
  } catch (error) {
    // Which dimension opens first is a convenience; the page works without it.
    await logWarning(ctx, "remember-dimension-failed", error);
  }
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

function rootView(ctx: PluginContext, requestedDimensionId?: string): Promise<PluginView> {
  return liveView(ctx, () => rootContent(ctx, requestedDimensionId));
}

async function rootContent(ctx: PluginContext, requestedDimensionId?: string): Promise<PluginView> {
  const problem = accessProblem(ctx);
  if (problem) return noticeView(ctx, problem);
  const state = await loadState(ctx);

  if (state.dims.length === 0) {
    return {
      kind: "list",
      title: T(ctx, "多维分类", "Taxonomy"),
      items: [],
      actions: [
        {
          id: "new-dimension",
          label: T(ctx, "新建维度", "New dimension"),
          icon: "plus",
          priority: "primary",
          run: async () => ({ view: dimensionForm(ctx), navigation: "push" }),
        },
      ],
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
  } catch (error) {
    await logWarning(ctx, "last-dimension-read-failed", error);
  }
  const dim =
    state.dims.find((d) => d.id === requestedDimensionId) ??
    state.dims.find((d) => d.id === lastDimensionId) ??
    (state.dims[0] as Dimension);

  const switchTo = (candidate: Dimension): PluginAction => ({
    id: `dimension-${candidate.id}`,
    label: candidate.name,
    icon: candidate.id === dim.id ? "check" : "folder",
    priority: candidate.id === dim.id ? "primary" : "secondary",
    run: async () => {
      await rememberDimension(ctx, candidate.id);
      return { view: await rootView(ctx, candidate.id), navigation: "reset" };
    },
  });
  // The host renders at most 20 actions; past that, switch through a list.
  const actions: PluginAction[] =
    state.dims.length <= MAX_INLINE_DIMENSIONS
      ? state.dims.map(switchTo)
      : [
          switchTo(dim),
          {
            id: "switch-dimension",
            label: T(ctx, "切换维度…", "Switch dimension…"),
            icon: "folder",
            priority: "secondary",
            run: async () => ({ view: await dimensionsView(ctx), navigation: "push" }),
          },
        ];
  actions.push(
    {
      id: "new-dimension",
      label: T(ctx, "新建维度", "New dimension"),
      icon: "plus",
      run: async () => ({ view: dimensionForm(ctx), navigation: "push" }),
    },
    {
      id: "new-category",
      label: T(ctx, "新建分类", "New category"),
      icon: "plus",
      run: async () => ({ view: await categoryForm(ctx, { dimensionId: dim.id }), navigation: "push" }),
    },
    {
      id: "manage-dimensions",
      label: T(ctx, "管理维度", "Manage dimensions"),
      icon: "sliders-horizontal",
      priority: "secondary",
      run: async () => ({ view: await dimensionsView(ctx), navigation: "push" }),
    },
  );

  const title = T(ctx, `多维分类 · ${dim.name}`, `Taxonomy · ${dim.name}`);
  const dimCats = state.cats.filter((c) => c.dimensionId === dim.id);
  const dimPlacements = state.placements.filter((p) => p.dimensionId === dim.id);
  const unclassified = state.books.filter((book) => placementsIn(state, dim.id, book.id).length === 0);

  // One tree snapshot holds at most 500 nodes; past that, list the top level
  // and let each row open its category.
  if (dimCats.length + 1 > MAX_TREE_NODES) {
    return {
      kind: "list",
      title,
      items: childrenOf(state, dim.id, null).map((cat) => ({
        id: cat.id,
        title: cat.name,
        subtitle: countSubtitle(ctx, bookCounts(state, cat.id)),
        icon: "folder",
        presentation: "push" as const,
        onSelect: async () => ({ view: await categoryView(ctx, cat.id), navigation: "push" as const }),
      })),
      actions,
      emptyText: T(ctx, "还没有分类。", "No categories yet."),
    };
  }

  const includeBooks = dimCats.length + dimPlacements.length + 1 <= MAX_TREE_NODES;
  const buildNodes = (parentId: string | null, level: number): PluginTreeNode[] =>
    childrenOf(state, dim.id, parentId).map((cat) => {
      // Children sit one level down; past the host's depth limit the node
      // still opens its category page.
      const roomBelow = level < MAX_TREE_LEVELS;
      const children = roomBelow ? buildNodes(cat.id, level + 1) : [];
      if (roomBelow && includeBooks) {
        for (const book of booksDirectlyIn(state, cat.id)) {
          children.push({
            id: `book:${cat.id}:${book.id}`,
            title: book.title,
            subtitle: bookSubtitle(book),
            icon: "books",
            onSelect: async () => openBook(ctx, book.id),
          });
        }
      }
      return {
        id: cat.id,
        title: cat.name,
        subtitle: countSubtitle(ctx, bookCounts(state, cat.id)),
        icon: "folder",
        presentation: "push",
        ...(children.length > 0 ? { children } : {}),
        onSelect: async () => ({ view: await categoryView(ctx, cat.id), navigation: "push" }),
      };
    });

  const nodes = buildNodes(null, 1);
  if (unclassified.length > 0) {
    nodes.push({
      id: `unclassified:${dim.id}`,
      title: T(ctx, "未分类", "Unclassified"),
      subtitle: T(ctx, `${unclassified.length} 本`, `${unclassified.length}`),
      icon: "list-bullets",
      presentation: "push",
      onSelect: async () => ({ view: await unclassifiedView(ctx, dim.id), navigation: "push" }),
    });
  }

  // expandedIds may name populated branches only.
  const expandedIds = nodes.filter((n) => n.children && n.children.length > 0).map((n) => n.id);
  return {
    kind: "tree",
    title,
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

/** The edit actions every category page offers. */
function categoryActions(ctx: PluginContext, cat: Category): PluginAction[] {
  return [
    {
      id: "add-books",
      label: T(ctx, "加入书籍", "Add books"),
      icon: "list-bullets",
      priority: "primary",
      run: async () => ({ view: await assignPickerView(ctx, cat.id), navigation: "push" }),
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
      run: async () => ({ view: await renameCategoryForm(ctx, cat.id), navigation: "push" }),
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

function categoryView(ctx: PluginContext, categoryId: string): Promise<PluginView> {
  return liveView(ctx, () => categoryContent(ctx, categoryId));
}

async function categoryContent(ctx: PluginContext, categoryId: string): Promise<PluginView> {
  const problem = accessProblem(ctx);
  if (problem) return noticeView(ctx, problem);
  const state = await loadState(ctx);
  const cat = state.catById.get(categoryId);
  if (!cat) return noticeView(ctx, T(ctx, "这个分类已不存在，请返回刷新。", "This category no longer exists."));
  const dim = state.dimById.get(cat.dimensionId);
  const path = uiPath(cat.segments);
  return {
    kind: "blocks",
    title: dim ? `${path} · ${dim.name}` : path,
    blocks: [
      { kind: "actions", actions: categoryActions(ctx, cat) },
      {
        kind: "list",
        title: T(ctx, "子分类", "Subcategories"),
        items: childrenOf(state, cat.dimensionId, cat.id).map((sub) => ({
          id: sub.id,
          title: sub.name,
          subtitle: countSubtitle(ctx, bookCounts(state, sub.id)),
          icon: "folder",
          presentation: "push" as const,
          onSelect: async () => ({ view: await categoryView(ctx, sub.id), navigation: "push" as const }),
        })),
        emptyText: T(ctx, "暂无子分类。", "No subcategories."),
      },
      {
        kind: "list",
        title: T(ctx, "本级书籍", "Books here"),
        items: booksDirectlyIn(state, cat.id).map((book) => ({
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

function assignPickerView(ctx: PluginContext, categoryId: string): Promise<PluginView> {
  return liveView(ctx, () => assignPickerContent(ctx, categoryId));
}

async function assignPickerContent(ctx: PluginContext, categoryId: string): Promise<PluginView> {
  const problem = accessProblem(ctx);
  if (problem) return noticeView(ctx, problem);
  const state = await loadState(ctx);
  const cat = state.catById.get(categoryId);
  if (!cat) return noticeView(ctx, T(ctx, "分类已变更，请返回刷新。", "Classification changed; go back and retry."));

  const items = [...state.books]
    .sort((a, b) => a.title.localeCompare(b.title))
    .map((book) => {
      const here = placementsIn(state, cat.dimensionId, book.id);
      const inThis = here.some((p) => p.categoryId === cat.id);
      const elsewhere = here.filter((p) => p.categoryId !== cat.id).map((p) => state.catById.get(p.categoryId));
      return {
        id: book.id,
        title: book.title,
        subtitle: bookSubtitle(book),
        icon: inThis ? "check" : "books",
        accessories: inThis
          ? [{ kind: "tag" as const, text: T(ctx, "已归类", "Classified") }]
          : elsewhere.flatMap((other) => (other ? [{ kind: "text" as const, text: uiPath(other.segments) }] : [])),
        keywords: [book.author ?? "", ...(book.tags ?? [])],
        onSelect: async (): Promise<PluginViewResult> => {
          await setPlacement(ctx, book.id, cat.dimensionId, inThis ? null : cat.id);
          return {
            view: await assignPickerView(ctx, cat.id),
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

function unclassifiedView(ctx: PluginContext, dimensionId: string): Promise<PluginView> {
  return liveView(ctx, () => unclassifiedContent(ctx, dimensionId));
}

async function unclassifiedContent(ctx: PluginContext, dimensionId: string): Promise<PluginView> {
  const problem = accessProblem(ctx);
  if (problem) return noticeView(ctx, problem);
  const state = await loadState(ctx);
  const dim = state.dimById.get(dimensionId);
  if (!dim) return noticeView(ctx, T(ctx, "维度已不存在，请返回刷新。", "This dimension no longer exists."));
  const books = state.books
    .filter((book) => placementsIn(state, dimensionId, book.id).length === 0)
    .sort((a, b) => a.title.localeCompare(b.title));
  return {
    kind: "list",
    title: T(ctx, `未分类 · ${dim.name}`, `Unclassified · ${dim.name}`),
    items: books.map((book) => ({
      id: book.id,
      title: book.title,
      subtitle: bookSubtitle(book),
      icon: "books",
      presentation: "push",
      onSelect: async () => ({
        view: await assignCategoryForm(ctx, book.id, dimensionId, () => rootView(ctx, dimensionId)),
        navigation: "push",
      }),
    })),
    searchable: true,
    searchPlaceholder: T(ctx, "搜索书名或作者", "Search title or author"),
    emptyText: T(ctx, "这个维度里所有书都归类了。", "Everything is classified in this dimension."),
  };
}

function bookView(ctx: PluginContext, bookId: string): Promise<PluginView> {
  return liveView(ctx, () => bookContent(ctx, bookId));
}

async function bookContent(ctx: PluginContext, bookId: string): Promise<PluginView> {
  const problem = accessProblem(ctx);
  if (problem) return noticeView(ctx, problem);
  const state = await loadState(ctx);
  const book = state.bookById.get(bookId);
  if (!book) return noticeView(ctx, T(ctx, "这本书已不在书架上。", "This book is no longer on the shelf."));
  const rows = state.dims.map((dim) => {
    const paths = placementsIn(state, dim.id, bookId).flatMap((p) => {
      const cat = state.catById.get(p.categoryId);
      return cat ? [uiPath(cat.segments)] : [];
    });
    return { label: dim.name, value: paths.length > 0 ? paths.join("；") : T(ctx, "未分类", "Unclassified") };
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
          "以 `分类·` 开头的标签就是这本书的分类，会随同步到你的其他设备；其余标签不受插件影响。",
          "Tags starting with `分类·` are this book's categories and sync to your other devices. Other tags are untouched.",
        ),
      },
    ],
    actions: [
      {
        id: "open-book",
        label: T(ctx, "打开书籍", "Open book"),
        icon: "book-open",
        priority: "primary",
        run: async () => openBook(ctx, bookId),
      },
      {
        id: "classify",
        label: T(ctx, "设置分类…", "Classify…"),
        icon: "folder",
        run: async () => ({ view: await assignFlowView(ctx, bookId, "page"), navigation: "push" }),
      },
    ],
  };
}

/**
 * Where a classification returns once it is saved. The host has no navigation
 * that pops back to a refreshed view below, so the saving form resets its
 * surface to a freshly built one: the book's own dialog (the context action)
 * shows this list again, and the taxonomy page shows the dimension's tree.
 */
type ClassifySurface = "dialog" | "page";

function assignFlowView(ctx: PluginContext, bookId: string, surface: ClassifySurface): Promise<PluginView> {
  return liveView(ctx, () => assignFlowContent(ctx, bookId, surface));
}

async function assignFlowContent(ctx: PluginContext, bookId: string, surface: ClassifySurface): Promise<PluginView> {
  const problem = accessProblem(ctx);
  if (problem) return noticeView(ctx, problem);
  const state = await loadState(ctx);
  const book = state.bookById.get(bookId);
  if (!book) return noticeView(ctx, T(ctx, "这本书已不在书架上。", "This book is no longer on the shelf."));
  const title = T(ctx, `为《${book.title}》分类`, `Classify ${book.title}`);
  if (state.dims.length === 0) {
    return {
      kind: "list",
      title,
      items: [],
      actions: [
        {
          id: "new-dimension",
          label: T(ctx, "新建维度", "New dimension"),
          icon: "plus",
          priority: "primary",
          run: async () => ({ view: dimensionForm(ctx), navigation: "push" }),
        },
      ],
      emptyText: T(ctx, "还没有维度。先新建一个维度并建分类，再回来给书归类。", "No dimensions yet. Create one with categories first."),
    };
  }
  return {
    kind: "list",
    title,
    items: state.dims.map((dim) => {
      const paths = placementsIn(state, dim.id, bookId).flatMap((p) => {
        const cat = state.catById.get(p.categoryId);
        return cat ? [uiPath(cat.segments)] : [];
      });
      return {
        id: dim.id,
        title: dim.name,
        subtitle: paths.length > 0 ? paths.join("；") : T(ctx, "未分类——点击选择分类", "Unclassified — tap to choose"),
        icon: "folder",
        presentation: "push",
        onSelect: async () => ({
          view: await assignCategoryForm(ctx, bookId, dim.id, () =>
            surface === "dialog" ? assignFlowView(ctx, bookId, surface) : rootView(ctx, dim.id),
          ),
          navigation: "push",
        }),
      };
    }),
  };
}

function dimensionsView(ctx: PluginContext): Promise<PluginView> {
  return liveView(ctx, () => dimensionsContent(ctx));
}

async function dimensionsContent(ctx: PluginContext): Promise<PluginView> {
  const problem = accessProblem(ctx);
  if (problem) return noticeView(ctx, problem);
  const state = await loadState(ctx);
  return {
    kind: "list",
    title: T(ctx, "维度管理", "Dimensions"),
    items: state.dims.map((dim) => {
      const catCount = state.cats.filter((c) => c.dimensionId === dim.id).length;
      const classified = new Set(state.placements.filter((p) => p.dimensionId === dim.id).map((p) => p.bookId)).size;
      return {
        id: dim.id,
        title: dim.name,
        subtitle: T(ctx, `${catCount} 个分类 · ${classified} 本已归类`, `${catCount} categories · ${classified} classified`),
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
        run: async () => ({ view: dimensionForm(ctx), navigation: "push" }),
      },
    ],
    emptyText: T(ctx, "还没有维度。", "No dimensions yet."),
  };
}

function dimensionDetailView(ctx: PluginContext, dimensionId: string): Promise<PluginView> {
  return liveView(ctx, () => dimensionDetailContent(ctx, dimensionId));
}

async function dimensionDetailContent(ctx: PluginContext, dimensionId: string): Promise<PluginView> {
  const problem = accessProblem(ctx);
  if (problem) return noticeView(ctx, problem);
  const state = await loadState(ctx);
  const dim = state.dimById.get(dimensionId);
  if (!dim) return noticeView(ctx, T(ctx, "维度已不存在，请返回刷新。", "This dimension no longer exists."));
  const catCount = state.cats.filter((c) => c.dimensionId === dimensionId).length;
  const classified = new Set(state.placements.filter((p) => p.dimensionId === dimensionId).map((p) => p.bookId)).size;
  return {
    kind: "detail",
    title: dim.name,
    content: [
      {
        kind: "keyValue",
        rows: [
          { label: T(ctx, "分类", "Categories"), value: String(catCount) },
          { label: T(ctx, "已归类书籍", "Classified books"), value: `${classified} / ${state.books.length}` },
        ],
      },
      {
        kind: "markdown",
        markdown: T(
          ctx,
          "删除维度会清掉它下面的全部分类，并从所有书上移除该维度的分类标签（书籍保留）；其他维度不受影响。",
          "Deleting a dimension removes its categories and strips its tags from every book (books are kept). Other dimensions are untouched.",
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
        run: async () => ({ view: dimensionForm(ctx, dim), navigation: "push" as const }),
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

function dimensionForm(ctx: PluginContext, renaming?: Dimension): PluginView {
  const editingId = renaming?.id;
  return {
    kind: "form",
    title: editingId ? T(ctx, "重命名维度", "Rename dimension") : T(ctx, "新建维度", "New dimension"),
    fields: [
      {
        kind: "text",
        id: "name",
        label: PT("维度名称", "Dimension name"),
        value: renaming?.name ?? "",
        placeholder: PT("例如：主题、用途、来源", "e.g. Genre, Purpose, Source"),
        helperText: PT(
          "维度是一个独立的分类角度。一本书可以在不同维度里分到不同分类。",
          "A dimension is an independent facet. A book can sit in a different category in each dimension.",
        ),
      },
    ],
    submitLabel: editingId ? T(ctx, "保存", "Save") : T(ctx, "创建维度", "Create dimension"),
    onSubmit: async (values): Promise<PluginViewResult> => {
      const nameError = nameFieldError(ctx, values.name);
      if (nameError) return { fieldErrors: { name: nameError } };
      const state = await loadState(ctx);
      const name = cleanName(values.name) as string;
      const editing = editingId ? state.dimById.get(editingId) : undefined;
      if (editingId && !editing) {
        return { fieldErrors: { name: T(ctx, "这个维度已不存在。", "This dimension no longer exists.") } };
      }
      const duplicate = state.dims.some((d) => d.id !== editingId && d.id === dimensionKey(name));
      if (duplicate) return { fieldErrors: { name: T(ctx, "已有同名维度。", "A dimension with this name exists.") } };

      if (editing) {
        if (name === editing.name) return { view: await rootView(ctx, editing.id), navigation: "reset" };
        const ids = state.cats.filter((c) => c.dimensionId === editing.id).map((c) => c.id);
        const problem = pathsProblem(ctx, state, name, ids, (cat) => cat.segments);
        if (problem) return { fieldErrors: { name: problem } };
        await rewritePaths(ctx, state, editing.id, name, (cat) => cat.segments);
        await rememberDimension(ctx, dimensionKey(name));
        return {
          view: await rootView(ctx, dimensionKey(name)),
          navigation: "reset",
          toast: T(ctx, `维度已改名为「${name}」，书上的分类标签已同步。`, `Dimension renamed to ${name}; tags updated.`),
        };
      }

      const sort = Math.max(-1, ...state.dims.map((d) => d.sort)) + 1;
      await ctx.services.storage
        .collection(DIMENSIONS)
        .put(dimensionKey(name), { name, sort } satisfies StoredDimension);
      await rememberDimension(ctx, dimensionKey(name));
      return {
        view: await rootView(ctx, dimensionKey(name)),
        navigation: "reset",
        toast: T(ctx, `维度「${name}」已创建`, `Dimension ${name} created`),
      };
    },
  };
}

function parentOptions(state: State, dimensionId: string, excluded: Set<string>): { value: string; label: PluginText }[] {
  return [
    { value: "", label: PT("（根目录）", "(Top level)") },
    ...categoryOptions(
      state,
      flattenedCategories(state, dimensionId).filter((c) => !excluded.has(c.id)),
    ),
  ];
}

async function categoryForm(
  ctx: PluginContext,
  options: { dimensionId: string; parentId?: string | null },
): Promise<PluginView> {
  const state = await loadState(ctx);
  return {
    kind: "form",
    title: T(ctx, "新建分类", "New category"),
    fields: [
      {
        kind: "text",
        id: "name",
        label: PT("分类名称", "Category name"),
        value: "",
        placeholder: PT("例如：网络、渤海小吏", "e.g. Web fiction, an author name"),
        helperText: PT(
          "还没有书的分类只保存在这台设备上；放进书后，分类会随书的标签同步到其他设备。",
          "A category without books is kept on this device only; once it holds books it syncs with their tags.",
        ),
      },
      {
        kind: "select",
        id: "parent",
        label: PT("父分类", "Parent category"),
        value: options.parentId ?? "",
        options: parentOptions(state, options.dimensionId, new Set()),
      },
    ],
    submitLabel: T(ctx, "创建分类", "Create category"),
    onSubmit: async (values): Promise<PluginViewResult> => {
      // Re-read at submit time: the form may have stayed open across edits.
      const state = await loadState(ctx);
      const dim = state.dimById.get(options.dimensionId);
      if (!dim) return { fieldErrors: { name: T(ctx, "维度已不存在。", "This dimension no longer exists.") } };
      const nameError = nameFieldError(ctx, values.name);
      if (nameError) return { fieldErrors: { name: nameError } };
      const name = cleanName(values.name) as string;
      const parentId = typeof values.parent === "string" && values.parent !== "" ? values.parent : null;
      const parent = parentId ? state.catById.get(parentId) : undefined;
      if (parentId && (!parent || parent.dimensionId !== dim.id)) {
        return { fieldErrors: { parent: T(ctx, "父分类已不存在，请返回刷新。", "The parent category is gone.") } };
      }
      if (childrenOf(state, dim.id, parentId).some((c) => nameKey(c.name) === nameKey(name))) {
        return { fieldErrors: { name: T(ctx, "同一父级下已有同名分类。", "A sibling category with this name exists.") } };
      }
      if (state.cats.filter((c) => c.dimensionId === dim.id).length >= MAX_CATEGORIES_PER_DIMENSION) {
        return {
          fieldErrors: {
            name: T(
              ctx,
              `一个维度最多 ${MAX_CATEGORIES_PER_DIMENSION} 个分类。`,
              `A dimension holds at most ${MAX_CATEGORIES_PER_DIMENSION} categories.`,
            ),
          },
        };
      }
      const segments = [...(parent?.segments ?? []), name];
      if (cpLen(tagFor(dim.name, segments)) > TAG_MAX_CHARS) {
        return {
          fieldErrors: {
            name: T(ctx, `完整标签会超过 ${TAG_MAX_CHARS} 字，请缩短名称或上层分类名。`, `The full tag would exceed ${TAG_MAX_CHARS} characters.`),
          },
        };
      }
      if (segments.length > MAX_CATEGORY_DEPTH) {
        return { fieldErrors: { parent: T(ctx, `分类最多 ${MAX_CATEGORY_DEPTH} 层。`, `Categories nest at most ${MAX_CATEGORY_DEPTH} levels deep.`) } };
      }
      await ctx.services.storage
        .collection(CATEGORIES)
        .put(categoryKey(dim.name, segments), { dimension: dim.name, segments } satisfies StoredCategory);
      return {
        view: await rootView(ctx, dim.id),
        navigation: "reset",
        toast: T(ctx, `分类「${name}」已创建`, `Category ${name} created`),
      };
    },
  };
}

async function renameCategoryForm(ctx: PluginContext, categoryId: string): Promise<PluginView> {
  const state = await loadState(ctx);
  const cat = state.catById.get(categoryId);
  if (!cat) return noticeView(ctx, T(ctx, "这个分类已不存在，请返回刷新。", "This category no longer exists."));
  return {
    kind: "form",
    title: T(ctx, "重命名分类", "Rename category"),
    fields: [
      {
        kind: "text",
        id: "name",
        label: PT("分类名称", "Category name"),
        value: cat.name,
        helperText: PT(
          "改名会同步修改本分类及子分类下所有书的分类标签。",
          "Renaming updates the tags of every book in this category and its subcategories.",
        ),
      },
    ],
    submitLabel: T(ctx, "保存", "Save"),
    onSubmit: async (values): Promise<PluginViewResult> => {
      const nameError = nameFieldError(ctx, values.name);
      if (nameError) return { fieldErrors: { name: nameError } };
      const state = await loadState(ctx);
      const current = state.catById.get(categoryId);
      const dim = current ? state.dimById.get(current.dimensionId) : undefined;
      if (!current || !dim) {
        return { fieldErrors: { name: T(ctx, "这个分类已不存在。", "This category no longer exists.") } };
      }
      const name = cleanName(values.name) as string;
      if (name === current.name) return { view: await rootView(ctx, dim.id), navigation: "reset" };
      const clash = childrenOf(state, dim.id, current.parentId).some(
        (c) => c.id !== current.id && nameKey(c.name) === nameKey(name),
      );
      if (clash) return { fieldErrors: { name: T(ctx, "同一父级下已有同名分类。", "A sibling category with this name exists.") } };
      const depth = current.segments.length;
      const subtree = subtreeIds(state, current.id);
      const inSubtree = new Set(subtree);
      const rewrite = (cat: Category): string[] =>
        inSubtree.has(cat.id) ? [...cat.segments.slice(0, depth - 1), name, ...cat.segments.slice(depth)] : cat.segments;
      const problem = pathsProblem(ctx, state, dim.name, subtree, rewrite);
      if (problem) return { fieldErrors: { name: problem } };
      await rewritePaths(ctx, state, dim.id, dim.name, rewrite);
      return {
        view: await rootView(ctx, dim.id),
        navigation: "reset",
        toast: T(ctx, `分类已改名为「${name}」，书上的分类标签已同步。`, `Category renamed to ${name}; tags updated.`),
      };
    },
  };
}

async function assignCategoryForm(
  ctx: PluginContext,
  bookId: string,
  dimensionId: string,
  afterSave: () => Promise<PluginView>,
): Promise<PluginView> {
  const state = await loadState(ctx);
  const dim = state.dimById.get(dimensionId);
  const book = state.bookById.get(bookId);
  if (!dim || !book) return noticeView(ctx, T(ctx, "书籍或维度已变更，请返回刷新。", "Book or dimension changed; go back and retry."));
  const current = placementsIn(state, dimensionId, bookId)[0];
  return {
    kind: "form",
    title: T(ctx, `分类 · ${dim.name}`, `Classify · ${dim.name}`),
    fields: [
      {
        kind: "select",
        id: "category",
        label: PT(`《${book.title}》在「${dim.name}」中属于`, `Category of ${book.title} in ${dim.name}`),
        value: current?.categoryId ?? "",
        options: [
          { value: "", label: PT("（清除该维度归类）", "(Clear in this dimension)") },
          ...categoryOptions(state, flattenedCategories(state, dimensionId)),
        ],
        helperText: PT(
          "保存后会把分类标签写到这本书上；清除归类会同时移除它。",
          "Saving writes the category tag onto this book; clearing removes it.",
        ),
      },
    ],
    submitLabel: T(ctx, "保存", "Save"),
    onSubmit: async (values): Promise<PluginViewResult> => {
      const categoryId = typeof values.category === "string" && values.category !== "" ? values.category : null;
      await setPlacement(ctx, bookId, dimensionId, categoryId);
      return {
        view: await afterSave(),
        navigation: "reset",
        toast: categoryId
          ? T(ctx, "分类已保存。", "Saved.")
          : T(ctx, "已清除该维度的归类。", "Cleared in this dimension."),
      };
    },
  };
}

async function moveCategoryForm(ctx: PluginContext, categoryId: string): Promise<PluginView> {
  const state = await loadState(ctx);
  const cat = state.catById.get(categoryId);
  if (!cat) return noticeView(ctx, T(ctx, "这个分类已不存在，请返回刷新。", "This category no longer exists."));
  return {
    kind: "form",
    title: T(ctx, "移动分类", "Move category"),
    fields: [
      {
        kind: "select",
        id: "parent",
        label: PT(`把「${cat.name}」移到…`, `Move “${cat.name}” under…`),
        value: cat.parentId ?? "",
        options: parentOptions(state, cat.dimensionId, new Set(subtreeIds(state, cat.id))),
        helperText: PT(
          `当前路径：${uiPath(cat.segments)}。移动后，本分类及子分类下所有书的分类标签会同步更新。`,
          `Current path: ${uiPath(cat.segments)}. The tags of every book below it update after the move.`,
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
      if (parentId === current.parentId) return { view: await rootView(ctx, dim.id), navigation: "reset" };
      const parent = parentId ? fresh.catById.get(parentId) : undefined;
      const subtree = subtreeIds(fresh, current.id);
      if (parentId && (!parent || parent.dimensionId !== dim.id || subtree.includes(parentId))) {
        return { fieldErrors: { parent: T(ctx, "不能移到自己或自己的子分类下。", "Cannot move under itself.") } };
      }
      if (childrenOf(fresh, dim.id, parentId).some((c) => nameKey(c.name) === nameKey(current.name))) {
        return { fieldErrors: { parent: T(ctx, "目标位置已有同名分类。", "A category with this name exists there.") } };
      }
      const depth = current.segments.length;
      const base = parent?.segments ?? [];
      const inSubtree = new Set(subtree);
      const rewrite = (cat: Category): string[] =>
        inSubtree.has(cat.id) ? [...base, ...cat.segments.slice(depth - 1)] : cat.segments;
      const problem = pathsProblem(ctx, fresh, dim.name, subtree, rewrite);
      if (problem) return { fieldErrors: { parent: problem } };
      await rewritePaths(ctx, fresh, dim.id, dim.name, rewrite);
      return {
        view: await rootView(ctx, dim.id),
        navigation: "reset",
        toast: T(ctx, `「${current.name}」已移动，书上的分类标签已同步。`, `Moved ${current.name}; tags synced.`),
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
          "删除分类只改分类结构：书籍始终保留在书架上，只是解除归类并移除对应的分类标签。",
          "Deleting a category only changes the structure — books always stay on the shelf; they are unclassified and lose the matching tag.",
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
      const dim = cat ? state.dimById.get(cat.dimensionId) : undefined;
      if (!cat || !dim) return { view: await rootView(ctx), navigation: "reset" };
      const inSubtree = new Set(subtreeIds(state, cat.id));
      const depth = cat.segments.length;

      if (values.mode === "purge") {
        await rewritePaths(ctx, state, dim.id, dim.name, (c) => (inSubtree.has(c.id) ? null : c.segments));
      } else {
        // Subcategories move up a level, so each must not meet a namesake there.
        const siblings = childrenOf(state, dim.id, cat.parentId).filter((c) => c.id !== cat.id);
        const clash = childrenOf(state, dim.id, cat.id).find((child) =>
          siblings.some((s) => nameKey(s.name) === nameKey(child.name)),
        );
        if (clash) {
          return {
            fieldErrors: {
              mode: T(
                ctx,
                `上一级已有同名分类「${clash.name}」。请先改名或移动它，或选择删除整棵子树。`,
                `The level above already has a category named “${clash.name}”. Rename or move it first, or delete the whole subtree.`,
              ),
            },
          };
        }
        await rewritePaths(ctx, state, dim.id, dim.name, (c) => {
          if (c.id === cat.id) return null;
          if (!inSubtree.has(c.id)) return c.segments;
          return [...c.segments.slice(0, depth - 1), ...c.segments.slice(depth)];
        });
      }
      return {
        view: await rootView(ctx, dim.id),
        navigation: "reset",
        toast: T(ctx, "分类已删除，书上的分类标签已同步。", "Category deleted; tags synced."),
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
      await rewritePaths(ctx, state, dim.id, null, () => null);
      return {
        view: await rootView(ctx),
        navigation: "reset",
        toast: T(ctx, `维度「${dim.name}」已删除。`, `Dimension ${dim.name} deleted.`),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Storage migration
// ---------------------------------------------------------------------------

type LegacyDimension = { id: string; name: string };
type LegacyCategory = { id: string; dimensionId: string; parentId: string | null; name: string };

/**
 * Schema 1 kept dimensions and categories under random ids with parent links,
 * plus one document per assignment. Every assignment was also written as a
 * tag, which is now the record itself, so an upgrade rewrites the structure
 * under path keys and drops the assignment documents. A downgrade clears the
 * structure: schema 1 treated its own documents as the truth and removed tags
 * they did not list, so it must start empty and rebuild from the tags.
 */
async function migrate(
  ctx: PluginMigrationContext,
  migration: { fromVersion: number; toVersion: number; direction: "upgrade" | "downgrade" },
): Promise<void> {
  const storage = ctx.storage;
  const [dimDocs, catDocs, assignmentDocs] = await Promise.all([
    listCollection<unknown>(storage, DIMENSIONS),
    listCollection<unknown>(storage, CATEGORIES),
    listCollection<unknown>(storage, LEGACY_ASSIGNMENTS),
  ]);
  const remove = (collection: string, doc: LoadedDoc<unknown>): PluginDocumentChange => ({
    collection,
    id: doc.id,
    expectedRevision: doc.revision,
    kind: "delete",
  });

  if (migration.direction === "downgrade") {
    await applyAll(storage, [
      ...dimDocs.map((doc) => remove(DIMENSIONS, doc)),
      ...catDocs.map((doc) => remove(CATEGORIES, doc)),
    ]);
    return;
  }

  // Puts land before deletes, and a put over a document left by an
  // interrupted earlier run overwrites it, so a rerun always converges.
  const revisions = new Map<string, string>();
  for (const doc of dimDocs) revisions.set(`${DIMENSIONS}\n${doc.id}`, doc.revision);
  for (const doc of catDocs) revisions.set(`${CATEGORIES}\n${doc.id}`, doc.revision);
  const deletes: PluginDocumentChange[] = [];
  const puts = new Map<string, PluginDocumentChange>();
  const write = (collection: string, id: string, data: unknown): void => {
    puts.set(`${collection}\n${id}`, {
      collection,
      id,
      expectedRevision: revisions.get(`${collection}\n${id}`) ?? null,
      kind: "put",
      data,
    });
  };

  const legacyDims = new Map<string, LegacyDimension & { sort: number }>();
  for (const doc of dimDocs) {
    if (isStoredDimension(doc.data) && !("id" in doc.data)) continue; // already schema 2
    deletes.push(remove(DIMENSIONS, doc));
    const data = doc.data as Partial<LegacyDimension & { sort: number }>;
    const name = cleanName(data.name);
    if (typeof data.id !== "string" || !name) continue;
    legacyDims.set(data.id, { id: data.id, name, sort: typeof data.sort === "number" ? data.sort : 0 });
  }
  const legacyCats = new Map<string, LegacyCategory>();
  for (const doc of catDocs) {
    if (isStoredCategory(doc.data)) continue; // already schema 2
    deletes.push(remove(CATEGORIES, doc));
    const data = doc.data as Partial<LegacyCategory>;
    const name = cleanName(data.name);
    if (typeof data.id !== "string" || typeof data.dimensionId !== "string" || !name) continue;
    legacyCats.set(data.id, {
      id: data.id,
      dimensionId: data.dimensionId,
      parentId: typeof data.parentId === "string" ? data.parentId : null,
      name,
    });
  }
  for (const doc of assignmentDocs) deletes.push(remove(LEGACY_ASSIGNMENTS, doc));

  for (const dim of legacyDims.values()) {
    write(DIMENSIONS, dimensionKey(dim.name), { name: dim.name, sort: dim.sort } satisfies StoredDimension);
  }
  for (const cat of legacyCats.values()) {
    const dim = legacyDims.get(cat.dimensionId);
    if (!dim) continue;
    const segments: string[] = [];
    let cursor: LegacyCategory | undefined = cat;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      segments.unshift(cursor.name);
      cursor = cursor.parentId ? legacyCats.get(cursor.parentId) : undefined;
    }
    write(CATEGORIES, categoryKey(dim.name, segments), { dimension: dim.name, segments } satisfies StoredCategory);
  }
  await applyAll(storage, [...puts.values()]);
  await applyAll(storage, deletes);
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
        return { view: await assignFlowView(ctx, input.book.id, "dialog") };
      },
    });

    ctx.contributions.commands.register({
      id: "open-taxonomy",
      title: PT("打开多维分类", "Open taxonomy") as PluginText,
      icon: "folder",
      keywords: "taxonomy 分类 维度 标签",
      run: async () => ({ view: await rootView(ctx) }),
    });
  },
  migrate,
};

export default plugin;
