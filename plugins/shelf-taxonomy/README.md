# Shelf Taxonomy（多维分类）

Your own multi-dimensional taxonomy for the ReadAware shelf. The host's
collections are flat and single-membership; this plugin builds an independent
classification system on top of the library, without touching collections:

- **Dimensions** — independent facets (e.g. 主题 *Genre*, 用途 *Purpose*).
  A book carries one category per dimension, and different categories in
  different dimensions, all at once.
- **Category trees** inside each dimension, with counts, subtree rollups and
  an "Unclassified" bucket per dimension.
- **Tree page** （多维分类）: dimensions switch at the top, the category tree
  expands in place, and each category page shows its subcategories and direct
  books with add/rename/move/delete actions.
- **Classification is a tag** — filing a book puts one tag on it,
  `分类·{dimension}/{category path}` (e.g. `分类·主题/历史/网络/渤海小吏`).
  Renames and moves rename those tags through the host, so every book follows
  in one step; deleting a category releases its books (they stay on the shelf,
  unclassified here) rather than deleting anything.

## Where the data lives

Tags are library data: they travel with sync and backups. Plugin storage stays
on the device. So the tags are the only record of which book sits where, and
the plugin derives the whole taxonomy from them on every view. A
classification made on one device appears on the others with nothing to
rebuild, and the plugin never removes a tag because this device does not
recognise it.

Plugin storage keeps only what a tag cannot express: dimensions and
categories created on this device that hold no books yet, and the order of
dimensions. An empty category therefore exists only on the device that made
it, until a book is filed under it.

Tags compare the way the host compares them (NFC, whitespace collapsed,
case-insensitive). A narrower than all-books grant shows a notice instead of
the taxonomy and writes nothing.

## Permissions

| Permission | Why |
| --- | --- |
| `library:read` | List books and their tags to render the taxonomy. |
| `library:write` | `books.changeTags` to file a book, and `tags.rename` / `tags.remove` to rename, move and delete categories and dimensions. |
| `reading:write` | Open a book from the taxonomy views via the host `open-book` command (the host requires it for plugin-initiated opens). |

No network, no settings access, no secrets.

## Install

From the marketplace （设置 → 插件 → 插件市场）, or locally in ReadAware:
**Settings → Plugins → 安装插件… → 从文件夹…**, pick this folder
(`manifest.json` + `main.js`) and approve the prompts with an all-books
grant. Then open **多维分类** from the shelf header overflow menu (or
Ctrl+K → “打开多维分类”), create a dimension, build its categories, and file
books via right-click **加入分类…** on any book.

## Development

Requires [Bun](https://bun.sh). The plugin contract types in `types/` are
generated from ReadAware 0.7.0 (see the header of `types/plugin-api.d.ts`);
do not edit them by hand — regenerate from a newer app release instead.

```bash
bun install        # dev dependencies (typescript, @types/bun)
bun run build      # src/main.ts -> main.js
bun test           # end-to-end mock-host lifecycle test (src/main.test.ts)
bun run typecheck  # tsc against types/plugin-api.d.ts
bun run check      # typecheck + test + bundle-is-fresh
```

The source is a single `src/main.ts`. Registry submissions copy this folder
(plus `src/`) into `ahpxex/readaware-plugins` under `plugins/shelf-taxonomy/`
with a `registry.json` entry; build the submitted `main.js` with that repo's
`scripts/build.mjs` so it matches CI byte for byte.

## Version history

- **0.2.0** — Tags are now the record of where each book sits, so
  classifications sync between devices; previously each device treated its
  own storage as the truth and removed other devices' tags. 从标签重建 is
  gone (every view reads the tags), as are the per-book assignment documents;
  storage schema 2 migrates schema 1 data. Every entry point needs an
  all-books grant. Renames and moves use the host's tag rename, so a
  case-only rename takes effect. Deleting one level refuses to lift a
  subcategory onto a namesake. Views stay inside the host's limits with many
  dimensions or deep tag paths.
- **0.1.5** — Removed the map view (the 0.1.3–0.1.4 experiment is withdrawn);
  the tree page is the only full-page view again. Everything from 0.1.2
  (subsectioned category pages, release-on-delete, move-category, tag sync)
  is unchanged.
- **0.1.4** — Fixed the map view being rejected by host validation
  (columns must number 2–4); map entry consolidated into the 多维分类 page.
- **0.1.3** — Added the 分类导图 map view (column-wise expansion with an
  in-place editing panel). Note the host's declarative views have no freeform
  canvas, so a radial mind map with connectors is not renderable; columns are
  the interactive equivalent.
- **0.1.2** — Parent-category pages show subcategories and direct books;
  delete is release-only (books are unclassified, never deleted);
  move-category form; tag paths stay in sync across rename/move/delete.
- **0.1.1** — Fixed expandedIds validation (only populated branches) and
  submit-time revalidation against stale form snapshots.
- **0.1.0** — Initial release: dimensions, category trees, tree page,
  right-click classify, tag projection + reconcile + rebuild-from-tags.
