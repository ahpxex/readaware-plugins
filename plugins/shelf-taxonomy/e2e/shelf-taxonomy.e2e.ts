import { afterAll, beforeAll, describe, test } from "bun:test";
import { join } from "node:path";
import { expect, type LaunchedApp, type Locator, launchWithPlugin, makeBook } from "@readaware/plugin-testing";

const TAG_PREFIX = "分类·";

/** The Travel category in the tree: its name says how many books it holds. */
const TRAVEL = /^Travel, \d+$/;

/** The taxonomy page, opened from the shelf's More menu where its header action lives. */
async function openTaxonomy(app: LaunchedApp): Promise<void> {
  const back = app.getByRole("button", { name: "Back to shelf" });
  if (await back.isVisible()) await back.click();
  await app.getByRole("button", { name: "More", exact: true }).click();
  await app.getByRole("button", { name: "Taxonomy", exact: true }).click();
  await expect(app.getByRole("heading", { name: "Taxonomy", level: 1 })).toBeVisible();
}

/** The book's details dialog; tags show there as removable chips. */
async function bookTags(app: LaunchedApp, title: string): Promise<Locator> {
  const back = app.getByRole("button", { name: "Back to shelf" });
  if (await back.isVisible()) await back.click();
  await app.getByRole("button", { name: `Info about ${title}` }).click();
  return app.getByRole("dialog", { name: "Book details" });
}

describe("Shelf Taxonomy", () => {
  let app: LaunchedApp;
  beforeAll(async () => {
    app = await launchWithPlugin(join(import.meta.dir, ".."), {
      library: [
        makeBook({ title: "The Long Road", author: "Ada Example", chapters: [{ title: "One", paragraphs: ["It began on a road."] }] }),
        makeBook({ title: "Small Gardens", author: "Ben Sample", chapters: [{ title: "Soil", paragraphs: ["Gardens start with soil."] }] }),
      ],
    });
  });
  afterAll(() => app?.close());

  test("files books into a dimension's category as a tag, from the category page and from the book", async () => {
    await openTaxonomy(app);
    await app.getByRole("button", { name: "New dimension" }).click();
    await app.getByRole("textbox", { name: "Dimension name" }).fill("Genre");
    await app.getByRole("button", { name: "Create dimension" }).click();
    await expect(app.getByRole("status").filter({ hasText: "Dimension Genre created" })).toBeVisible();

    await app.getByRole("button", { name: "More actions" }).click();
    await app.getByRole("menuitem", { name: "New category" }).click();
    await app.getByRole("textbox", { name: "Category name" }).fill("Travel");
    await app.getByRole("button", { name: "Create category" }).click();
    const tree = app.getByRole("tree", { name: "Taxonomy · Genre" });
    await expect(tree.getByRole("treeitem", { name: TRAVEL })).toBeVisible();

    await tree.getByRole("treeitem", { name: TRAVEL }).click();
    await app.getByRole("button", { name: "Add books" }).click();
    await app.getByRole("button", { name: "The Long Road Ada Example", exact: true }).click();
    await expect(app.getByRole("status").filter({ hasText: "Added The Long Road" })).toBeVisible();
    await expect(app.getByRole("button", { name: "The Long Road Ada Example Classified" })).toBeVisible();
    // Back on the category page, the book just filed is listed there.
    await app.getByRole("button", { name: "Back", exact: true }).click();
    await expect(app.getByText("Travel · Genre")).toBeVisible();
    await expect(app.getByRole("button", { name: "The Long Road Ada Example", exact: true })).toBeVisible();

    const longRoad = await bookTags(app, "The Long Road");
    await expect(longRoad.getByRole("button", { name: `Remove ${TAG_PREFIX}Genre/Travel` })).toBeVisible();
    await longRoad.getByRole("button", { name: "Close", exact: true }).click();

    // The book's own Classify… action files it too.
    await app.getByRole("button", { name: "Small Gardens cover" }).click({ button: "right" });
    await app.getByRole("menuitem", { name: "Classify…" }).click();
    const classify = app.getByRole("dialog");
    await classify.getByRole("button", { name: /^Genre Unclassified/ }).click();
    await classify.getByRole("combobox", { name: "Category of Small Gardens in Genre" }).click();
    await app.getByRole("option", { name: "Travel", exact: true }).click();
    await classify.getByRole("button", { name: "Save", exact: true }).click();
    await expect(classify.getByRole("button", { name: "Genre Travel", exact: true })).toBeVisible();
    await classify.getByRole("button", { name: "Close", exact: true }).click();

    const gardens = await bookTags(app, "Small Gardens");
    await expect(gardens.getByRole("button", { name: `Remove ${TAG_PREFIX}Genre/Travel` })).toBeVisible();
    await gardens.getByRole("button", { name: "Close", exact: true }).click();

    await openTaxonomy(app);
    await expect(tree.getByRole("treeitem", { name: "Travel, 2", exact: true })).toBeVisible();
  });

  test("renaming a category rewrites the tag on every book in it", async () => {
    await openTaxonomy(app);
    await app.getByRole("tree", { name: "Taxonomy · Genre" }).getByRole("treeitem", { name: TRAVEL }).click();
    await app.getByRole("button", { name: "Rename", exact: true }).click();
    await app.getByRole("textbox", { name: "Category name" }).fill("Journeys");
    await app.getByRole("button", { name: "Save", exact: true }).click();
    await expect(app.getByRole("status").filter({ hasText: "Category renamed to Journeys; tags updated." })).toBeVisible();

    for (const title of ["The Long Road", "Small Gardens"]) {
      const details = await bookTags(app, title);
      await expect(details.getByRole("button", { name: `Remove ${TAG_PREFIX}Genre/Journeys` })).toBeVisible();
      await expect(details.getByRole("button", { name: `Remove ${TAG_PREFIX}Genre/Travel` })).toHaveCount(0);
      await details.getByRole("button", { name: "Close", exact: true }).click();
    }
  });
});
