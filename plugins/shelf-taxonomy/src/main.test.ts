/**
 * Drives the plugin against a fake host whose tag rules mirror the app's
 * (crates/store book_metadata.rs): tag identity is NFC + whitespace-collapsed
 * + lowercase, an added tag takes the spelling it already has on another book,
 * a rename onto an existing tag merges the two. Views are checked against the
 * host's view limits (apps/web plugin-view.ts). Two devices share the tags
 * (library data syncs) but not plugin storage (device-local).
 */
import { expect, test } from "bun:test";
import plugin from "./main";

type Book = { id: string; title: string; author: string; format: string; tags: string[] };
type Doc = { id: string; data: unknown; revision: string; bookId?: string };
type AnyView = Record<string, any>;

const tagKey = (t: string) => t.normalize("NFC").trim().split(/\s+/u).join(" ").toLowerCase();
const tagName = (t: string) => t.normalize("NFC").trim().split(/\s+/u).join(" ");

/** The synced part: books and their tags, with the host's tag semantics. */
function makeLibrary(titles: string[]) {
  const books: Book[] = titles.map((title, i) => ({ id: `b${i + 1}`, title, author: "", format: "epub", tags: [] }));
  let writes = 0;
  const spelling = (key: string) => books.flatMap((b) => b.tags).find((t) => tagKey(t) === key);
  const checked = (name: string) => {
    const n = tagName(name);
    if (!n || [...n].length > 64) throw Object.assign(new Error("bad tag"), { code: "library/invalid-tag" });
    return n;
  };
  const commands = {
    books: {
      async changeTags(ids: string[], change: { add?: string[]; remove?: string[] }) {
        writes += 1;
        if (ids.length < 1 || ids.length > 100) throw new Error("1-100 books");
        for (const id of ids) {
          const book = books.find((b) => b.id === id)!;
          for (const r of change.remove ?? []) book.tags = book.tags.filter((t) => tagKey(t) !== tagKey(checked(r)));
          for (const a of change.add ?? []) {
            const name = checked(a);
            if (book.tags.some((t) => tagKey(t) === tagKey(name))) continue;
            if (book.tags.length >= 64) throw Object.assign(new Error("too many"), { code: "library/too-many-tags" });
            book.tags.push(spelling(tagKey(name)) ?? name);
          }
        }
      },
    },
    tags: {
      async rename(from: string, to: string) {
        writes += 1;
        const fromKey = tagKey(checked(from));
        const toName = checked(to);
        const toKey = tagKey(toName);
        for (const book of books) {
          if (fromKey !== toKey && book.tags.some((t) => tagKey(t) === toKey)) {
            book.tags = book.tags.filter((t) => tagKey(t) !== fromKey);
          }
          book.tags = book.tags.map((t) => (tagKey(t) === fromKey || tagKey(t) === toKey ? toName : t));
        }
      },
      async remove(name: string) {
        writes += 1;
        for (const book of books) book.tags = book.tags.filter((t) => tagKey(t) !== tagKey(checked(name)));
      },
    },
  };
  return { books, commands, writes: () => writes, tags: (id: string) => [...books.find((b) => b.id === id)!.tags].sort() };
}

/** Device-local plugin storage with revision checks like the host's. */
function makeStorage() {
  const store = new Map<string, Map<string, Doc>>();
  let rev = 0;
  let writes = 0;
  const coll = (n: string) => store.get(n) ?? (store.set(n, new Map()), store.get(n)!);
  const kv = new Map<string, unknown>();
  const storage = {
    collection: (n: string) => ({
      async put(id: string, data: unknown, o?: { bookId?: string }) {
        writes += 1;
        coll(n).set(id, { id, data: structuredClone(data), revision: `r${++rev}`, bookId: o?.bookId });
      },
      async delete(id: string) {
        writes += 1;
        coll(n).delete(id);
      },
      async page(f?: { limit?: number; cursor?: string }) {
        const docs = [...coll(n).values()];
        const start = f?.cursor ? Number(f.cursor) : 0;
        const limit = f?.limit ?? 50;
        return {
          status: "ready" as const,
          items: docs.slice(start, start + limit).map((d) => ({ ...d, data: structuredClone(d.data) })),
          nextCursor: start + limit < docs.length ? String(start + limit) : null,
        };
      },
    }),
    async applyDocuments(changes: Array<{ collection: string; id: string; kind: string; data?: unknown; expectedRevision: string | null }>) {
      if (changes.length < 1 || changes.length > 100) throw new Error("1-100 changes");
      const seen = new Set<string>();
      for (const [index, c] of changes.entries()) {
        const key = `${c.collection}\n${c.id}`;
        if (seen.has(key)) throw new Error(`duplicate ${key}`);
        seen.add(key);
        const existing = coll(c.collection).get(c.id);
        const ok = c.expectedRevision === null ? !existing : existing?.revision === c.expectedRevision;
        if (!ok) return { status: "conflict" as const, index };
      }
      writes += 1;
      for (const c of changes) {
        if (c.kind === "put") coll(c.collection).set(c.id, { id: c.id, data: structuredClone(c.data), revision: `r${++rev}` });
        else if (c.kind === "delete") coll(c.collection).delete(c.id);
      }
      return { status: "applied" as const, documents: [] };
    },
    async getDurable(key: string) {
      return kv.get(key) ?? null;
    },
    async set(key: string, value: unknown) {
      kv.set(key, value);
    },
  };
  return {
    storage,
    writes: () => writes,
    docs: (n: string) => [...coll(n).values()],
    seed: (n: string, id: string, data: unknown) => coll(n).set(id, { id, data, revision: `r${++rev}` }),
  };
}

type Library = ReturnType<typeof makeLibrary>;

/** One device: the shared library plus its own storage and grant. */
function device(library: Library, grant: Record<string, unknown> = { mode: "all" }) {
  const local = makeStorage();
  const registered: Record<string, any> = {};
  const opened: string[] = [];
  const visibleBooks = () =>
    grant.mode === "all" ? library.books : library.books.filter((b) => b.id === grant.bookId);
  const ctx: any = {
    locale: "zh-Hans",
    grants: { book: grant },
    domains: {
      library: {
        queries: { books: { list: async () => visibleBooks().map((b) => ({ ...b, tags: [...b.tags] })) } },
        commands: library.commands,
      },
    },
    contributions: {
      headerActions: { register: (a: any) => ((registered.header = a), { dispose() {} }) },
      contextActions: { register: (a: any) => ((registered.context = a), { dispose() {} }) },
      commands: { register: (a: any) => ((registered.command = a), { dispose() {} }) },
    },
    services: {
      storage: local.storage,
      logging: { write: async () => ({ status: "accepted" }) },
      ui: {
        commands: {
          execute: async (request: { id: string; args: { bookId: string } }) => {
            opened.push(request.args.bookId);
            return { status: "completed" };
          },
        },
      },
    },
  };
  plugin.activate(ctx);
  const d = {
    local,
    opened,
    registered,
    async root(): Promise<AnyView> {
      return checkView(await registered.header.view());
    },
    async run(view: AnyView, actionId: string): Promise<AnyView> {
      const actions = view.kind === "blocks" ? view.blocks[0].actions : view.actions;
      const action = actions.find((a: any) => a.id === actionId);
      if (!action) throw new Error(`no action ${actionId} in ${JSON.stringify(actions.map((a: any) => a.id))}`);
      return checkView((await action.run()).view);
    },
    async submit(form: AnyView, values: Record<string, unknown>): Promise<AnyView> {
      const result = await form.onSubmit(values);
      if (result?.view) checkView(result.view);
      return result;
    },
    async newDimension(name: string) {
      const result = await d.submit(await d.run(await d.root(), "new-dimension"), { name });
      expect(result.fieldErrors).toBeUndefined();
      return result.view as AnyView;
    },
    /** Switch the root to a dimension by name. */
    async rootOf(dimensionName: string): Promise<AnyView> {
      const root = await d.root();
      const action = root.actions.find((a: any) => a.label === dimensionName);
      return action ? checkView((await action.run()).view) : root;
    },
    async newCategory(dimensionName: string, name: string, parentPath: string[] = []) {
      const root = await d.rootOf(dimensionName);
      const form = await d.run(root, "new-category");
      const parent = parentPath.length ? optionFor(form.fields[1], parentPath) : "";
      const result = await d.submit(form, { name, parent });
      return result;
    },
    async categoryPage(dimensionName: string, path: string[]): Promise<AnyView> {
      const node = findNode((await d.rootOf(dimensionName)).nodes, path);
      return checkView((await node.onSelect()).view);
    },
    async classify(bookId: string, dimensionName: string, path: string[] | null) {
      const flow = checkView((await registered.context.run({ surface: "book", book: { id: bookId } })).view);
      const item = flow.items.find((i: any) => i.title === dimensionName);
      const form = checkView((await item.onSelect()).view);
      return d.submit(form, { category: path ? optionFor(form.fields[0], path) : "" });
    },
  };
  return d;
}

const pathLabel = (path: string[]) => path.join(" › ");

function optionFor(field: AnyView, path: string[]): string {
  const option = field.options.find((o: any) => o.label === pathLabel(path));
  if (!option) throw new Error(`no option ${pathLabel(path)} in ${JSON.stringify(field.options.map((o: any) => o.label))}`);
  return option.value;
}

function findNode(nodes: AnyView[], path: string[]): AnyView {
  let level = nodes;
  let node: AnyView | undefined;
  for (const name of path) {
    node = level.find((n) => n.title === name);
    if (!node) throw new Error(`no node ${name} among ${JSON.stringify(level.map((n) => n.title))}`);
    level = node.children ?? [];
  }
  return node as AnyView;
}

/** The host's structural limits for the views this plugin returns. */
function checkView(view: AnyView): AnyView {
  if (!view) return view;
  if (view.actions) expect(view.actions.length).toBeLessThanOrEqual(20);
  if (view.kind === "tree") {
    const ids = new Set<string>();
    const branches = new Set<string>();
    const walk = (nodes: AnyView[], depth: number) => {
      if (nodes.length) expect(depth).toBeLessThanOrEqual(12);
      for (const node of nodes) {
        expect(ids.has(node.id)).toBe(false);
        ids.add(node.id);
        expect(node.title.trim()).not.toBe("");
        if (node.children?.length) {
          branches.add(node.id);
          walk(node.children, depth + 1);
        }
      }
    };
    walk(view.nodes, 1);
    expect(ids.size).toBeLessThanOrEqual(500);
    for (const id of view.expandedIds ?? []) expect(branches.has(id)).toBe(true);
  }
  if (view.kind === "form") {
    for (const field of view.fields) if (field.options) expect(field.options.length).toBeLessThanOrEqual(500);
  }
  if (view.kind === "blocks") for (const block of view.blocks) if (block.actions) expect(block.actions.length).toBeLessThanOrEqual(20);
  return view;
}

const T = (path: string) => `分类·${path}`;

// ---------------------------------------------------------------------------

test("activate only registers: no reads, no writes", () => {
  const library = makeLibrary(["A"]);
  const d = device(library);
  expect(Object.keys(d.registered).sort()).toEqual(["command", "context", "header"]);
  expect(library.writes()).toBe(0);
  expect(d.local.writes()).toBe(0);
});

test("dimensions, category trees and classification as tags", async () => {
  const library = makeLibrary(["大唐气象", "西游成事智慧", "幻夜"]);
  const d = device(library);
  expect((await d.root()).kind).toBe("list");

  await d.newDimension("主题");
  expect((await d.newCategory("主题", "历史")).fieldErrors).toBeUndefined();
  // A leaf top-level category is not an expanded branch.
  expect((await d.rootOf("主题")).expandedIds).toBeUndefined();
  await d.newCategory("主题", "网络", ["历史"]);
  await d.newCategory("主题", "渤海小吏", ["历史", "网络"]);

  // The book's dialog (context action) pushes the form in place, and saving
  // resets the dialog to this list, rebuilt with the new classification.
  const flow = checkView((await d.registered.context.run({ surface: "book", book: { id: "b1" } })).view);
  expect(flow.items.every((i: any) => i.presentation === "push")).toBe(true);
  const saved = await d.classify("b1", "主题", ["历史", "网络", "渤海小吏"]);
  expect(library.tags("b1")).toEqual([T("主题/历史/网络/渤海小吏")]);
  expect(saved.navigation).toBe("reset");
  expect(saved.view.title).toBe("为《大唐气象》分类");
  expect(saved.view.items.find((i: any) => i.title === "主题").subtitle).toBe("历史 › 网络 › 渤海小吏");

  await d.newDimension("用途");
  await d.newCategory("用途", "在读");
  await d.classify("b1", "用途", ["在读"]);
  expect(library.tags("b1")).toEqual([T("主题/历史/网络/渤海小吏"), T("用途/在读")]);

  // Reclassifying replaces the tag in that dimension only.
  await d.classify("b1", "主题", ["历史"]);
  expect(library.tags("b1")).toEqual([T("主题/历史"), T("用途/在读")]);
  await d.classify("b1", "主题", null);
  expect(library.tags("b1")).toEqual([T("用途/在读")]);

  // The tree shows categories with counts and their books; books open via the host.
  await d.classify("b2", "主题", ["历史", "网络"]);
  const tree = await d.rootOf("主题");
  expect(tree.kind).toBe("tree");
  const net = findNode(tree.nodes, ["历史", "网络"]);
  expect(net.subtitle).toBe("1 本");
  const leaf = net.children.find((n: any) => n.title === "西游成事智慧");
  await leaf.onSelect();
  expect(d.opened).toEqual(["b2"]);
  expect(tree.nodes.at(-1).title).toBe("未分类");

  // On the page, a save resets to the dimension's tree, from a book's page…
  const netPage = await d.categoryPage("主题", ["历史", "网络"]);
  const bookItem = netPage.blocks[2].items.find((i: any) => i.title === "西游成事智慧");
  const book = checkView((await bookItem.onSelect()).view);
  expect(book.kind).toBe("detail");
  const pageFlow = await d.run(book, "classify");
  const pageItem = pageFlow.items.find((i: any) => i.title === "主题");
  expect(pageItem.presentation).toBe("push");
  const pageForm = checkView((await pageItem.onSelect()).view);
  let pageSaved = await d.submit(pageForm, { category: optionFor(pageForm.fields[0], ["历史"]) });
  expect(library.tags("b2")).toEqual([T("主题/历史")]);
  expect(pageSaved.navigation).toBe("reset");
  expect(pageSaved.view.kind).toBe("tree");
  expect(findNode(pageSaved.view.nodes, ["历史"]).subtitle).toBe("1 本");
  // …and from the dimension's unclassified books, which then no longer list it.
  const unclassified = checkView((await pageSaved.view.nodes.at(-1).onSelect()).view);
  expect(unclassified.items.map((i: any) => i.title).sort()).toEqual(["大唐气象", "幻夜"].sort());
  const loose = unclassified.items.find((i: any) => i.title === "幻夜");
  expect(loose.presentation).toBe("push");
  const looseForm = checkView((await loose.onSelect()).view);
  pageSaved = await d.submit(looseForm, { category: optionFor(looseForm.fields[0], ["历史"]) });
  expect(pageSaved.navigation).toBe("reset");
  expect(pageSaved.view.kind).toBe("tree");
  const after = checkView((await pageSaved.view.nodes.at(-1).onSelect()).view);
  expect(after.items.map((i: any) => i.title)).toEqual(["大唐气象"]);
  expect(library.tags("b3")).toEqual([T("主题/历史")]);

  // Duplicates and over-long paths are refused.
  expect((await d.newCategory("主题", "历史")).fieldErrors.name).toContain("同名");
  expect((await d.newCategory("主题", "x".repeat(60), ["历史"])).fieldErrors.name).toContain("64");
});

test("the picker toggles a book in and out of a category", async () => {
  const library = makeLibrary(["A", "B"]);
  const d = device(library);
  await d.newDimension("主题");
  await d.newCategory("主题", "历史");
  const page = await d.categoryPage("主题", ["历史"]);
  const picker = await d.run(page, "add-books");
  const result = await picker.items.find((i: any) => i.title === "B").onSelect();
  expect(library.tags("b2")).toEqual([T("主题/历史")]);
  const again = await result.view.items.find((i: any) => i.title === "B").onSelect();
  expect(library.tags("b2")).toEqual([]);
  expect(again.toast).toContain("移出");
  // The category outlives its last book on this device.
  expect(findNode((await d.rootOf("主题")).nodes, ["历史"])).toBeDefined();
});

test("two devices: a classification made on one shows on the other and is never stripped", async () => {
  const library = makeLibrary(["X", "Y"]);
  const a = device(library);
  await a.newDimension("主题");
  await a.newCategory("主题", "历史");
  await a.classify("b1", "主题", ["历史"]);

  // The other device has its own, empty storage: the dimension arrives with the tags.
  const b = device(library);
  expect((await b.root()).title).toBe("多维分类 · 主题");
  expect((await b.newCategory("主题", "文学")).fieldErrors).toBeUndefined();
  const treeOnB = await b.rootOf("主题");
  expect(findNode(treeOnB.nodes, ["历史"]).subtitle).toBe("1 本");
  expect(findNode(treeOnB.nodes, ["文学"]).subtitle).toBe("0 本");
  expect(library.tags("b1")).toEqual([T("主题/历史")]);

  // Opening pages on either device leaves the tags alone.
  const before = library.writes();
  await a.root();
  await b.root();
  await b.categoryPage("主题", ["历史"]);
  expect(library.writes()).toBe(before);

  // B files another book; A sees it without any rebuild.
  await b.classify("b2", "主题", ["文学"]);
  expect(findNode((await a.rootOf("主题")).nodes, ["文学"]).subtitle).toBe("1 本");
});

test("a dimension known only from tags appears with its categories", async () => {
  const library = makeLibrary(["X"]);
  library.books[0]!.tags = [T("来源/朋友推荐"), "unrelated"];
  const d = device(library);
  const tree = await d.root();
  expect(tree.title).toBe("多维分类 · 来源");
  expect(findNode(tree.nodes, ["朋友推荐"]).subtitle).toBe("1 本");
});

test("a narrower grant shows a notice everywhere and never writes", async () => {
  const library = makeLibrary(["X", "Y"]);
  library.books[1]!.tags = [T("主题/历史")];
  for (const grant of [{ mode: "book", bookId: "b1" }, { mode: "current" }]) {
    const d = device(library, grant);
    expect((await d.root()).kind).toBe("markdown");
    const flow = (await d.registered.context.run({ surface: "book", book: { id: "b1" } })).view;
    expect(flow.kind).toBe("markdown");
    expect((await d.registered.command.run()).view.kind).toBe("markdown");
    expect(library.writes()).toBe(0);
    expect(d.local.writes()).toBe(0);
  }
  expect(library.tags("b2")).toEqual([T("主题/历史")]);
});

test("renaming a category rewrites its subtree's tags, case-only included", async () => {
  const library = makeLibrary(["X", "Y", "Z"]);
  const d = device(library);
  await d.newDimension("Genre");
  await d.newCategory("Genre", "scifi");
  await d.newCategory("Genre", "space", ["scifi"]);
  await d.classify("b1", "Genre", ["scifi"]);
  await d.classify("b2", "Genre", ["scifi"]);
  await d.classify("b3", "Genre", ["scifi", "space"]);

  let form = await d.run(await d.categoryPage("Genre", ["scifi"]), "rename");
  let result = await d.submit(form, { name: "SciFi" });
  expect(result.toast).toContain("SciFi");
  expect(library.tags("b1")).toEqual([T("Genre/SciFi")]);
  expect(library.tags("b2")).toEqual([T("Genre/SciFi")]);
  expect(library.tags("b3")).toEqual([T("Genre/SciFi/space")]);
  expect(findNode((await d.rootOf("Genre")).nodes, ["SciFi", "space"])).toBeDefined();

  form = await d.run(await d.categoryPage("Genre", ["SciFi"]), "rename");
  result = await d.submit(form, { name: "科幻" });
  expect(library.tags("b3")).toEqual([T("Genre/科幻/space")]);
  // Stored structure followed: no stale empty "SciFi" left behind.
  expect((await d.rootOf("Genre")).nodes.map((n: any) => n.title)).toEqual(["科幻"]);
});

test("moving a category moves its books' tags; cycles and clashes are refused", async () => {
  const library = makeLibrary(["X", "Y"]);
  const d = device(library);
  await d.newDimension("主题");
  await d.newCategory("主题", "历史");
  await d.newCategory("主题", "网络", ["历史"]);
  await d.newCategory("主题", "小说");
  await d.newCategory("主题", "网络", ["小说"]);
  await d.classify("b1", "主题", ["历史", "网络"]);

  let form = await d.run(await d.categoryPage("主题", ["历史"]), "move");
  // A category cannot move under itself: its subtree is not offered.
  expect(form.fields[0].options.map((o: any) => o.label.translations?.["zh-Hans"] ?? o.label)).toEqual([
    "（根目录）",
    "小说",
    "小说 › 网络",
  ]);

  form = await d.run(await d.categoryPage("主题", ["历史", "网络"]), "move");
  expect((await d.submit(form, { parent: optionFor(form.fields[0], ["小说"]) })).fieldErrors.parent).toContain("同名");

  const result = await d.submit(form, { parent: "" });
  expect(result.fieldErrors).toBeUndefined();
  expect(library.tags("b1")).toEqual([T("主题/网络")]);
});

test("deleting one level lifts its subcategories and releases its books", async () => {
  const library = makeLibrary(["direct", "deep", "inner-x", "outer-x"]);
  const d = device(library);
  await d.newDimension("D");
  await d.newCategory("D", "a");
  await d.newCategory("D", "x", ["a"]);
  await d.newCategory("D", "x", ["a", "x"]);
  await d.newCategory("D", "y", ["a", "x", "x"]);
  await d.classify("b1", "D", ["a"]);
  await d.classify("b2", "D", ["a", "x", "x", "y"]);
  await d.classify("b3", "D", ["a", "x", "x"]);
  await d.classify("b4", "D", ["a", "x"]);

  // Deleting the outer "x": a/x/x becomes a/x while a/x itself goes away.
  const form = await d.run(await d.categoryPage("D", ["a", "x"]), "delete");
  expect((await d.submit(form, { mode: "release", confirm: false })).fieldErrors.confirm).toBeDefined();
  await d.submit(form, { mode: "release", confirm: true });
  expect(library.tags("b1")).toEqual([T("D/a")]);
  expect(library.tags("b4")).toEqual([]);
  expect(library.tags("b3")).toEqual([T("D/a/x")]);
  expect(library.tags("b2")).toEqual([T("D/a/x/y")]);
});

test("deleting one level refuses to lift a subcategory onto a namesake", async () => {
  const library = makeLibrary(["X"]);
  const d = device(library);
  await d.newDimension("D");
  await d.newCategory("D", "a");
  await d.newCategory("D", "b");
  await d.newCategory("D", "b", ["a"]);
  await d.classify("b1", "D", ["a", "b"]);
  const form = await d.run(await d.categoryPage("D", ["a"]), "delete");
  const result = await d.submit(form, { mode: "release", confirm: true });
  expect(result.fieldErrors.mode).toContain("b");
  expect(library.tags("b1")).toEqual([T("D/a/b")]);
});

test("deleting a subtree releases every book in it", async () => {
  const library = makeLibrary(["X", "Y", "Z"]);
  const d = device(library);
  await d.newDimension("D");
  await d.newCategory("D", "a");
  await d.newCategory("D", "b", ["a"]);
  await d.newCategory("D", "c");
  await d.classify("b1", "D", ["a"]);
  await d.classify("b2", "D", ["a", "b"]);
  await d.classify("b3", "D", ["c"]);
  await d.submit(await d.run(await d.categoryPage("D", ["a"]), "delete"), { mode: "purge", confirm: true });
  expect(library.tags("b1")).toEqual([]);
  expect(library.tags("b2")).toEqual([]);
  expect(library.tags("b3")).toEqual([T("D/c")]);
  expect((await d.rootOf("D")).nodes.map((n: any) => n.title)).toEqual(["c", "未分类"]);
});

test("renaming and deleting a dimension", async () => {
  const library = makeLibrary(["X", "Y"]);
  const d = device(library);
  await d.newDimension("主题");
  await d.newDimension("用途");
  await d.newCategory("主题", "历史");
  await d.newCategory("用途", "在读");
  await d.classify("b1", "主题", ["历史"]);
  await d.classify("b1", "用途", ["在读"]);

  const manage = await d.run(await d.root(), "manage-dimensions");
  let detail = checkView((await manage.items.find((i: any) => i.title === "主题").onSelect()).view);
  const form = await d.run(detail, "rename");
  expect(form.fields[0].value).toBe("主题");
  expect((await d.submit(form, { name: "用途" })).fieldErrors.name).toContain("同名");
  await d.submit(form, { name: "题材" });
  expect(library.tags("b1")).toEqual([T("用途/在读"), T("题材/历史")]);

  detail = checkView((await (await d.run(await d.root(), "manage-dimensions")).items.find((i: any) => i.title === "题材").onSelect()).view);
  await d.submit(await d.run(detail, "delete"), { confirm: true });
  expect(library.tags("b1")).toEqual([T("用途/在读")]);
  expect((await d.root()).actions.filter((a: any) => a.id.startsWith("dimension-")).map((a: any) => a.label)).toEqual(["用途"]);
});

test("many dimensions switch through a list instead of overflowing the actions", async () => {
  const library = makeLibrary(["X"]);
  const d = device(library);
  for (let i = 0; i < 18; i += 1) await d.newDimension(`维度${i}`);
  const root = await d.root();
  expect(root.actions.map((a: any) => a.id)).toContain("switch-dimension");
});

test("a tag path deeper than the tree allows still renders and opens", async () => {
  const library = makeLibrary(["X"]);
  library.books[0]!.tags = [T(`D/${"abcdefghijklmn".split("").join("/")}`)];
  const d = device(library);
  const tree = await d.root();
  let node = tree.nodes[0];
  let depth = 1;
  while (node.children?.length) {
    node = node.children[0];
    depth += 1;
  }
  expect(depth).toBe(12);
  expect((await node.onSelect()).view.kind).toBe("blocks");
});

test("schema 1 storage migrates to path keys and drops assignment documents", async () => {
  const local = makeStorage();
  local.seed("dimensions", "uuid-d", { id: "uuid-d", name: "主题", sort: 0, createdAt: "2026-12-10" });
  local.seed("categories", "uuid-1", { id: "uuid-1", dimensionId: "uuid-d", parentId: null, name: "历史", sort: 0 });
  local.seed("categories", "uuid-2", { id: "uuid-2", dimensionId: "uuid-d", parentId: "uuid-1", name: "网络", sort: 0 });
  local.seed("assignments", "uuid-d:b1", { bookId: "b1", dimensionId: "uuid-d", categoryId: "uuid-2" });
  const ctx: any = { storage: local.storage, lifecycle: { phase: "migrating" } };
  await plugin.migrate!(ctx, { fromVersion: 1, toVersion: 2, direction: "upgrade" });
  expect(local.docs("dimensions").map((d) => [d.id, d.data])).toEqual([["主题", { name: "主题", sort: 0 }]]);
  expect(local.docs("categories").map((d) => d.id).sort()).toEqual(["主题/历史", "主题/历史/网络"]);
  expect(local.docs("assignments")).toEqual([]);

  // Running it again changes nothing; a downgrade clears the structure.
  await plugin.migrate!(ctx, { fromVersion: 1, toVersion: 2, direction: "upgrade" });
  expect(local.docs("categories").map((d) => d.id).sort()).toEqual(["主题/历史", "主题/历史/网络"]);
  await plugin.migrate!(ctx, { fromVersion: 2, toVersion: 1, direction: "downgrade" });
  expect(local.docs("dimensions")).toEqual([]);
  expect(local.docs("categories")).toEqual([]);
});

test("a category known only from tags survives when its last child moves away or is deleted", async () => {
  const library = makeLibrary(["X", "Y"]);
  library.books[0]!.tags = [T("D/a/b")];
  library.books[1]!.tags = [T("D/c/d")];
  const d = device(library);
  await d.submit(await d.run(await d.categoryPage("D", ["a", "b"]), "move"), { parent: "" });
  expect(library.tags("b1")).toEqual([T("D/b")]);
  await d.submit(await d.run(await d.categoryPage("D", ["c", "d"]), "delete"), { mode: "purge", confirm: true });
  expect(library.tags("b2")).toEqual([]);
  const titles = (await d.root()).nodes.map((n: any) => n.title);
  expect(titles).toEqual(["a", "b", "c", "未分类"]);
});

test("a dimension known only from tags survives when its last category is deleted", async () => {
  const library = makeLibrary(["X", "Y"]);
  library.books[0]!.tags = [T("来源/朋友推荐")];
  library.books[1]!.tags = [T("来源/书评")];
  const d = device(library);
  await d.submit(await d.run(await d.categoryPage("来源", ["朋友推荐"]), "delete"), { mode: "release", confirm: true });
  await d.submit(await d.run(await d.categoryPage("来源", ["书评"]), "delete"), { mode: "purge", confirm: true });
  expect(library.tags("b1")).toEqual([]);
  expect(library.tags("b2")).toEqual([]);
  const root = await d.root();
  expect(root.title).toBe("多维分类 · 来源");
  expect(root.nodes.map((n: any) => n.title)).toEqual(["未分类"]);
  expect(d.local.docs("dimensions").map((doc: any) => doc.data)).toEqual([{ name: "来源", sort: 0 }]);

  // Deleting the dimension itself removes its stored document too.
  const manage = await d.run(root, "manage-dimensions");
  const detail = checkView((await manage.items.find((i: any) => i.title === "来源").onSelect()).view);
  await d.submit(await d.run(detail, "delete"), { confirm: true });
  expect(d.local.docs("dimensions")).toEqual([]);
  expect((await d.root()).kind).toBe("list");
});

test("an interrupted migration converges when it runs again", async () => {
  const local = makeStorage();
  local.seed("dimensions", "uuid-d", { id: "uuid-d", name: "主题", sort: 0, createdAt: "2026-12-10" });
  local.seed("categories", "uuid-1", { id: "uuid-1", dimensionId: "uuid-d", parentId: null, name: "历史", sort: 0 });
  // A previous run wrote its puts and stopped before deleting.
  local.seed("dimensions", "主题", { name: "主题", sort: 0 });
  local.seed("categories", "主题/历史", { dimension: "主题", segments: ["历史"] });
  const ctx: any = { storage: local.storage, lifecycle: { phase: "migrating" } };
  await plugin.migrate!(ctx, { fromVersion: 1, toVersion: 2, direction: "upgrade" });
  expect(local.docs("dimensions").map((d) => d.id)).toEqual(["主题"]);
  expect(local.docs("categories").map((d) => d.id)).toEqual(["主题/历史"]);
});
