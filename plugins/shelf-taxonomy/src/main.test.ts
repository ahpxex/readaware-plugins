/**
 * Headless smoke test: drives the plugin with a mock host context
 * (in-memory private storage, fake library books, tag commands with host
 * tag_key semantics) and walks the full user story:
 * create dimension -> 3-level categories -> classify -> projected tags ->
 * rename -> delete-with-promotion -> cross-dimension -> rebuild from tags.
 * Run with: bun test
 */
import { describe, expect, test } from "bun:test";
import plugin from "./main";

let failures = 0;
function check(label: string, condition: boolean, detail = ""): void {
  console.log(`${condition ? "PASS" : "FAIL"}  ${label}${condition ? "" : `  ${detail}`}`);
  if (!condition) failures += 1;
}
const tick = () => new Promise((r) => setTimeout(r, 30));

// --- mock private storage ---------------------------------------------------
type Stored = { id: string; data: unknown; revision: string; bookId?: string };
const store = new Map<string, Map<string, Stored>>();
let revCounter = 0;
const collMap = (name: string) => {
  let m = store.get(name);
  if (!m) {
    m = new Map();
    store.set(name, m);
  }
  return m;
};
function makeCollection(name: string) {
  const map = collMap(name);
  return {
    async put(id: string, data: unknown, options?: { bookId?: string }) {
      revCounter += 1;
      map.set(id, { id, data, revision: `r${revCounter}`, bookId: options?.bookId });
    },
    async get(id: string) {
      const doc = map.get(id);
      return doc ? { ...doc, updatedAt: new Date().toISOString() } : null;
    },
    async delete(id: string) {
      map.delete(id);
    },
    async list(filter?: { bookId?: string; limit?: number }) {
      let docs = [...map.values()];
      if (filter?.bookId) docs = docs.filter((d) => d.bookId === filter.bookId);
      if (filter?.limit) docs = docs.slice(0, filter.limit);
      return docs.map((d) => ({ ...d, updatedAt: new Date().toISOString() }));
    },
    async page(filter?: { bookId?: string; limit?: number; cursor?: string }) {
      let docs = [...map.values()];
      if (filter?.bookId) docs = docs.filter((d) => d.bookId === filter.bookId);
      const limit = filter?.limit ?? 50;
      const start = filter?.cursor ? Number(filter.cursor) : 0;
      const slice = docs.slice(start, start + limit);
      const next = start + limit < docs.length ? String(start + limit) : null;
      return {
        status: "ready" as const,
        items: slice.map((d) => ({ ...d, updatedAt: new Date().toISOString() })),
        nextCursor: next,
      };
    },
  };
}
const kv = new Map<string, unknown>();
const storage = {
  collection: (name: string) => makeCollection(name),
  async applyDocuments(changes: Array<Record<string, unknown>>) {
    const seen = new Set<string>();
    for (let i = 0; i < changes.length; i += 1) {
      const change = changes[i] as { collection: string; id: string; expectedRevision: string | null };
      const key = `${change.collection}:${change.id}`;
      if (seen.has(key)) throw new Error(`duplicate document in batch: ${key}`);
      seen.add(key);
      const existing = collMap(change.collection).get(change.id);
      const ok = change.expectedRevision === null ? !existing : existing?.revision === change.expectedRevision;
      if (!ok) return { status: "conflict" as const, index: i };
    }
    const documents: Array<{ collection: string; id: string; revision: string | null }> = [];
    for (const raw of changes) {
      const change = raw as {
        collection: string;
        id: string;
        kind: string;
        data?: unknown;
        bookId?: string;
      };
      const map = collMap(change.collection);
      if (change.kind === "put") {
        revCounter += 1;
        const revision = `r${revCounter}`;
        map.set(change.id, { id: change.id, data: change.data, revision, bookId: change.bookId });
        documents.push({ collection: change.collection, id: change.id, revision });
      } else if (change.kind === "delete") {
        map.delete(change.id);
        documents.push({ collection: change.collection, id: change.id, revision: null });
      } else {
        documents.push({ collection: change.collection, id: change.id, revision: map.get(change.id)?.revision ?? null });
      }
    }
    return { status: "applied" as const, documents };
  },
  async getDurable<T>(key: string): Promise<T | null> {
    return (kv.get(key) as T | undefined) ?? null;
  },
  async set(key: string, value: unknown) {
    kv.set(key, value);
  },
  async remove(key: string) {
    kv.delete(key);
  },
  async flush() {},
  policy: async () => ({}),
  get: () => null,
  onChange: () => ({ dispose() {} }),
  observeDocuments: () => ({ dispose() {} }),
};

// --- mock library ------------------------------------------------------------
type FakeBook = {
  id: string;
  title: string;
  author: string;
  format: string;
  starred: boolean;
  collectionId: string | null;
  addedAt: string;
  updatedAt: string;
  tags: string[];
};
const books: FakeBook[] = [
  { id: "b1", title: "大唐气象", author: "渤海小吏", format: "epub", starred: false, collectionId: "c-history", addedAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z", tags: [] },
  { id: "b2", title: "西游成事智慧", author: "渤海小吏", format: "pdf", starred: false, collectionId: "c-history", addedAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z", tags: [] },
  { id: "b3", title: "幻夜", author: "东野圭吾", format: "epub", starred: false, collectionId: "c-novel", addedAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z", tags: [] },
];
const tagKey = (t: string) => t.trim().split(/\s+/).join(" ").toLowerCase();
const openBookCalls: string[] = [];
let removedHandler: ((event: { payload: { bookId: string } }) => Promise<void>) | null = null;

const library = {
  queries: {
    books: {
      list: async () => books.map((b) => ({ ...b, tags: [...b.tags] })),
      get: async (id: string) => {
        const b = books.find((x) => x.id === id);
        return b ? { ...b, tags: [...b.tags] } : null;
      },
    },
    collections: { list: async () => [], booksIn: async () => [] },
    tags: { list: async () => [] },
  },
  commands: {
    books: {
      changeTags: async (ids: string[], change: { add?: string[]; remove?: string[] }) => {
        for (const id of ids) {
          const book = books.find((b) => b.id === id);
          if (!book) throw new Error(`unknown book ${id}`);
          for (const name of change.remove ?? []) {
            book.tags = book.tags.filter((t) => tagKey(t) !== tagKey(name));
          }
          for (const name of change.add ?? []) {
            if (!book.tags.some((t) => tagKey(t) === tagKey(name))) book.tags.push(name);
          }
        }
      },
    },
    collections: {},
    tags: {},
  },
  events: {
    subscribe: (type: string, handler: (e: { payload: { bookId: string } }) => Promise<void>) => {
      if (type === "book.removed") removedHandler = handler;
      return { dispose() {} };
    },
  },
};

const registrations: Record<string, unknown[]> = { header: [], context: [], command: [] };
const ctx: Record<string, unknown> = {
  locale: "zh-Hans",
  manifest: { id: "shelf-taxonomy" },
  appVersion: "0.7.0",
  lifecycle: { phase: "active" },
  capabilities: {},
  grants: { book: { mode: "all" } },
  domains: { library },
  contributions: {
    headerActions: {
      register: (a: unknown) => {
        (registrations.header as unknown[]).push(a);
        return { dispose() {} };
      },
    },
    contextActions: {
      register: (a: unknown) => {
        (registrations.context as unknown[]).push(a);
        return { dispose() {} };
      },
    },
    commands: {
      register: (a: unknown) => {
        (registrations.command as unknown[]).push(a);
        return { dispose() {} };
      },
    },
  },
  services: {
    storage,
    ui: {
      commands: {
        list: async () => ({ version: 1, workspaceRevision: 1, commands: [] }),
        execute: async (req: { id: string; args?: { bookId?: string } }) => {
          if (req.id === "open-book" && req.args?.bookId) openBookCalls.push(req.args.bookId);
          return { commandId: req.id, status: "completed", completed: ["reading"] };
        },
      },
      showToast: () => {},
    },
  },
  withEvent: () => ctx,
};
const C = ctx as never;

// --- drive the plugin ---------------------------------------------------------
describe("shelf-taxonomy end-to-end", () => {
  test("taxonomy lifecycle against a mock host", async () => {
await plugin.activate(C);
await tick();
check("registered header shelf page", registrations.header.length === 1);
check("registered book context action", registrations.context.length === 1);
check("registered palette command", registrations.command.length === 1);

const headerAction = registrations.header[0] as { view: () => Promise<Record<string, unknown>> };
const root0 = await headerAction.view();
check("empty root is a list prompting a dimension", root0.kind === "list");

// create dimension 主题 via its form
const rootActions = root0.actions as Array<{ id: string; run: () => Promise<Record<string, unknown>> }>;
const newDimAction = rootActions.find((a) => a.id === "new-dimension") as AnyAction;
const dimForm = ((await newDimAction.run()) as { view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }).view;
await dimForm.onSubmit({ name: "主题" });
const dimDocs = [...collMap("dimensions").values()].map((d) => d.data as { id: string; name: string });
check("dimension 主题 created", dimDocs.length === 1 && dimDocs[0]?.name === "主题", JSON.stringify(dimDocs));
const themeDimId = dimDocs[0]?.id as string;

// create 历史 / 网络 / 渤海小吏 by walking categoryForm submissions.
// categoryForm is not exported; reach it through the root view's 新建分类 action.
async function openRootView(): Promise<Record<string, unknown>> {
  return headerAction.view();
}
async function submitCategory(name: string, parentId: string): Promise<void> {
  const root = (await openRootView()) as { actions: Array<{ id: string; run: () => Promise<Record<string, unknown>> }> };
  const action = root.actions.find((a) => a.id === "new-category") as AnyAction;
  const form = ((await action.run()) as { view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }).view;
  const result = await form.onSubmit({ name, parent: parentId });
  const errs = (result as { fieldErrors?: Record<string, string> }).fieldErrors;
  if (errs) throw new Error(`category ${name} rejected: ${JSON.stringify(errs)}`);
}
await submitCategory("历史", "");
const catDocs = () => [...collMap("categories").values()].map((d) => d.data as { id: string; name: string; parentId: string | null; dimensionId: string });
const histCat = catDocs().find((c) => c.name === "历史")!;
check("category 历史 created under 主题", Boolean(histCat) && histCat.dimensionId === themeDimId, JSON.stringify(catDocs()));
// Regression (host validator): a leaf top-level category must not appear in
// expandedIds — the host rejected the whole tree view for that.
const leafRoot = await openRootView();
check(
  "leaf-only top category yields no expandedIds",
  (leafRoot as { expandedIds?: unknown }).expandedIds === undefined,
  JSON.stringify((leafRoot as { expandedIds?: unknown }).expandedIds),
);
await submitCategory("网络", histCat.id);
const netCat = catDocs().find((c) => c.name === "网络")!;
await submitCategory("渤海小吏", netCat.id);
const bohaiCat = catDocs().find((c) => c.name === "渤海小吏")!;
check("3-level path 历史/网络/渤海小吏 exists", Boolean(bohaiCat) && bohaiCat.parentId === netCat.id);

// classify b1 through the context-menu flow (dialog list -> form)
const contextAction = registrations.context[0] as {
  run: (input: unknown) => Promise<{ view: { items: Array<{ id: string; title: string; onSelect: () => Promise<unknown> }> } }>;
};
const flowList = await contextAction.run({ surface: "book", book: { id: "b1", title: "大唐气象", author: "渤海小吏" } });
check("context flow lists the 主题 dimension", flowList.view.items.some((i) => i.id === themeDimId));
const themeItem = flowList.view.items.find((i) => i.id === themeDimId) as { onSelect: () => Promise<{ view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }> };
const assignForm = (await themeItem.onSelect()).view;
await assignForm.onSubmit({ category: bohaiCat.id });
const b1 = books.find((b) => b.id === "b1") as FakeBook;
check("b1 projected tag written", b1.tags.includes("分类·主题/历史/网络/渤海小吏"), b1.tags.join(","));

// second dimension 用途 -> 在读, classify the same book
const dimForm2Root = await openRootView();
const newDim2 = (dimForm2Root.actions as Array<{ id: string; run: () => Promise<Record<string, unknown>> }>).find((a) => a.id === "new-dimension") as AnyAction;
const dimForm2 = ((await newDim2.run()) as { view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }).view;
await dimForm2.onSubmit({ name: "用途" });
await submitCategory("在读", "");
const useCat = catDocs().find((c) => c.name === "在读")!;
const flow2 = await contextAction.run({ surface: "book", book: { id: "b1", title: "大唐气象", author: "渤海小吏" } });
const useItem = flow2.view.items.find((i) => i.title === "用途") as { onSelect: () => Promise<{ view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }> };
const assignForm2 = (await useItem.onSelect()).view;
await assignForm2.onSubmit({ category: useCat.id });
check(
  "b1 carries tags from two dimensions at once",
  b1.tags.includes("分类·主题/历史/网络/渤海小吏") && b1.tags.includes("分类·用途/在读"),
  b1.tags.join(","),
);

type TreeNode = { id: string; title: string; onSelect?: () => Promise<unknown>; children?: TreeNode[] };
const findNode = (nodes: TreeNode[], title: string): TreeNode | undefined => {
  for (const n of nodes) {
    if (n.title === title) return n;
    const hit = n.children ? findNode(n.children, title) : undefined;
    if (hit) return hit;
  }
  return undefined;
};
async function rootTreeFor(dimId: string): Promise<TreeNode[]> {
  const root = (await openRootView()) as unknown as {
    nodes?: TreeNode[];
    actions: Array<{ id: string; run: () => Promise<{ view: { nodes?: TreeNode[] } }> }>;
  };
  const sw = root.actions.find((a) => a.id === `dimension-${dimId}`);
  if (sw) return ((await sw.run()).view.nodes ?? []) as TreeNode[];
  return root.nodes ?? [];
}
type AnyAction = { id: string; run: () => Promise<Record<string, unknown>> };
function actionIn(view: unknown, id: string): AnyAction | undefined {
  const found: AnyAction[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (Array.isArray(record.actions)) found.push(...(record.actions as AnyAction[]));
    for (const key of ["blocks", "cells", "content"]) {
      const child = record[key];
      if (Array.isArray(child)) child.forEach(walk);
    }
  };
  walk(view);
  return found.find((a) => a.id === id);
}

// tree view contains the path and the book leaf
const themeTree = await rootTreeFor(themeDimId);
const treeJson = JSON.stringify(themeTree);
check(
  "root tree shows 渤海小吏 and book leaf",
  treeJson.includes("渤海小吏") && treeJson.includes("大唐气象") && Boolean(findNode(themeTree, "历史")),
);

// open-book leaf click goes through the host command
check("open-book not yet called", openBookCalls.length === 0);

// rename 网络 -> 网络文学 through category detail rename action is deep; use picker-free path:
// open category view via tree node onSelect is covered by construction; instead verify
// rename through the category form reached from the tree. Simplify: fetch root tree node.
const netNode = findNode(await rootTreeFor(themeDimId), "网络") as TreeNode;
const catView = (await netNode.onSelect?.()) as { view: unknown };
check(
  "category view shows subcategory + books sections",
  JSON.stringify(catView.view).includes("子分类") && JSON.stringify(catView.view).includes("渤海小吏"),
);
const renameAction = actionIn(catView.view, "rename") as AnyAction;
const renameForm = ((await renameAction.run()) as { view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }).view;
await renameForm.onSubmit({ name: "网络文学", parent: histCat.id });
check(
  "rename propagates to projected tag",
  b1.tags.includes("分类·主题/历史/网络文学/渤海小吏") && !b1.tags.some((t) => t.includes("网络/")),
  b1.tags.join(","),
);

// delete 网络文学 with promotion: 渤海小吏 moves under 历史
const netNode2 = findNode(await rootTreeFor(themeDimId), "网络文学") as TreeNode;
const catView2 = (await netNode2.onSelect?.()) as { view: unknown };
const deleteAction = actionIn(catView2.view, "delete") as AnyAction;
const deleteForm = ((await deleteAction.run()) as { view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }).view;
await deleteForm.onSubmit({ mode: "release", confirm: true });
check(
  "delete-with-promotion shortens projected tag",
  b1.tags.includes("分类·主题/历史/渤海小吏"),
  b1.tags.join(","),
);

// move 渤海小吏 to the top level: tag path must follow
const bohaiNode = findNode(await rootTreeFor(themeDimId), "渤海小吏") as TreeNode;
const bohaiView = (await bohaiNode.onSelect?.()) as { view: unknown };
const moveAction = actionIn(bohaiView.view, "move") as AnyAction;
const moveForm = ((await moveAction.run()) as { view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }).view;
await moveForm.onSubmit({ parent: "" });
check(
  "move to top level rewrites projected tag",
  b1.tags.includes("分类·主题/渤海小吏") && !b1.tags.some((t) => t.includes("历史/")),
  b1.tags.join(","),
);
// put it back under 历史/网络文学 path? 网络文学 was deleted; recreate chain for later steps:
// move back under 历史 (still exists) so the reconcile expectation below holds.
const bohaiNode2 = findNode(await rootTreeFor(themeDimId), "渤海小吏") as TreeNode;
const bohaiView2 = (await bohaiNode2.onSelect?.()) as { view: unknown };
const moveAction2 = actionIn(bohaiView2.view, "move") as AnyAction;
const moveForm2 = ((await moveAction2.run()) as { view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }).view;
await moveForm2.onSubmit({ parent: histCat.id });
check("move back under 历史 restores tag", b1.tags.includes("分类·主题/历史/渤海小吏"), b1.tags.join(","));

// reconcile repairs a manually removed projection tag (new activation)
b1.tags = b1.tags.filter((t) => t !== "分类·主题/历史/渤海小吏");
await plugin.activate(C);
await headerAction.view();
await tick();
check("reconcile restored the removed projection tag", b1.tags.includes("分类·主题/历史/渤海小吏"), b1.tags.join(","));

// Regression: a form left open across another submit must not create a
// duplicate sibling — validation re-reads state at submit time.
await rootTreeFor(themeDimId);
const dupRoot = await openRootView();
const dupAction = (dupRoot.actions as Array<{ id: string; run: () => Promise<{ view: { onSubmit: (v: Record<string, unknown>) => Promise<Record<string, unknown>> } }> }>).find((a) => a.id === "new-category") as AnyAction;
const dupForm = ((await dupAction.run()) as { view: { onSubmit: (v: Record<string, unknown>) => Promise<Record<string, unknown>> } }).view;
const firstSubmit = await dupForm.onSubmit({ name: "重复校验", parent: "" });
check("first stale-form submit creates the category", !(firstSubmit as { fieldErrors?: unknown }).fieldErrors, JSON.stringify(firstSubmit));
const secondSubmit = await dupForm.onSubmit({ name: "重复校验", parent: "" });
check(
  "second stale-form submit is rejected as duplicate",
  Boolean((secondSubmit as { fieldErrors?: { name?: string } }).fieldErrors?.name),
  JSON.stringify(secondSubmit),
);

// book.removed cleans assignment documents
const flow3 = await contextAction.run({ surface: "book", book: { id: "b3", title: "幻夜", author: "东野圭吾" } });
const themeItem3 = flow3.view.items.find((i) => i.id === themeDimId) as { onSelect: () => Promise<{ view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }> };
const bohaiCat2 = catDocs().find((c) => c.name === "渤海小吏")!;
const assignForm3 = (await themeItem3.onSelect()).view;
await assignForm3.onSubmit({ category: bohaiCat2.id });
check("b3 classified before removal", (books.find((b) => b.id === "b3") as FakeBook).tags.includes("分类·主题/历史/渤海小吏"));
await removedHandler?.({ payload: { bookId: "b3" } });
const remaining = [...collMap("assignments").values()].some((d) => (d.data as { bookId: string }).bookId === "b3");
check("book.removed cleaned b3 assignments", !remaining);

// rebuild from tags on a wiped storage (new device simulation)
store.clear();
kv.clear();
const rootAfterWipe = await openRootView();
const rebuildAction = (rootAfterWipe.actions as Array<{ id: string; run: () => Promise<Record<string, unknown>> }>).find((a) => a.id === "rebuild") as AnyAction;
const rebuildForm = ((await rebuildAction.run()) as { view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }).view;
await rebuildForm.onSubmit({ confirm: true });
const rebuiltDims = [...collMap("dimensions").values()].map((d) => d.data as { id: string; name: string });
const rebuiltTheme = rebuiltDims.find((d) => d.name === "主题")!;
check("rebuild recreated both dimensions", rebuiltDims.length === 2, JSON.stringify(rebuiltDims));
const rebuiltTree = await rootTreeFor(rebuiltTheme.id);
const rebuiltJson = JSON.stringify(rebuiltTree);
check(
  "rebuild from tags recreates 主题/历史/渤海小吏",
  rebuiltJson.includes("渤海小吏") && rebuiltJson.includes("历史") && rebuiltJson.includes("大唐气象"),
  rebuiltJson.slice(0, 400),
);

// Release semantics: deleting a leaf category unclassifies its books
// (tag removed) but the books themselves stay in the library.
await submitCategory("临时释放", "");
const tempCat = catDocs().find((c) => c.name === "临时释放")!;
const flow4 = await contextAction.run({ surface: "book", book: { id: "b2", title: "西游成事智慧", author: "渤海小吏" } });
const themeItem4 = flow4.view.items.find((i) => i.title === "主题") as { onSelect: () => Promise<{ view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }> };
const assignForm4 = (await themeItem4.onSelect()).view;
await assignForm4.onSubmit({ category: tempCat.id });
const b2 = books.find((b) => b.id === "b2") as FakeBook;
check("b2 tagged via scratch category", b2.tags.includes("分类·主题/临时释放"), b2.tags.join(","));
const tempNode = findNode(await rootTreeFor(rebuiltTheme.id), "临时释放") as TreeNode;
const tempView = (await tempNode.onSelect?.()) as { view: unknown };
const tempDelete = actionIn(tempView.view, "delete") as AnyAction;
const tempDeleteForm = ((await tempDelete.run()) as { view: { onSubmit: (v: Record<string, unknown>) => Promise<unknown> } }).view;
await tempDeleteForm.onSubmit({ mode: "release", confirm: true });
check(
  "delete releases books: tag removed, book kept",
  !b2.tags.some((t) => t.startsWith("分类·主题/")) && books.some((b) => b.id === "b2"),
  b2.tags.join(","),
);

    expect(failures).toBe(0);
  });
});
