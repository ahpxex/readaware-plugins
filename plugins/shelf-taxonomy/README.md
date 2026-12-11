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
- **Tag projection** — every assignment is mirrored onto the book as one
  managed tag, `分类·{dimension}/{category path}` (e.g.
  `分类·主题/历史/网络/渤海小吏`). Renames, moves and deletes re-sync the
  tags; deleting a category releases its books (they stay on the shelf,
  unclassified here) rather than deleting anything.

The taxonomy lives in plugin-private documents (dimensions / categories /
assignments). Tags are the portable projection: they ride along with backups
and sync, and **从标签重建** rebuilds the whole taxonomy from them on a new
device or after a reinstall.

## Permissions

| Permission | Why |
| --- | --- |
| `library:read` | List books and their tags to render the taxonomy. |
| `library:write` | `changeTags` — write/remove the projected managed tags (the sync mechanism between taxonomy and books). |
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
