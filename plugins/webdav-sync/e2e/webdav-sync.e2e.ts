import { afterAll, beforeAll, describe, expect as assert, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  closeSettings,
  expect,
  type LaunchedApp,
  type Locator,
  launchWithPlugin,
  makeBook,
  openPluginPage,
} from "@readaware/plugin-testing";
import { FakeWebdav } from "./fake-webdav";

const USERNAME = "reader";
const PASSWORD = "app-password";
const PASSPHRASE = "correct horse battery staple";
const TITLE = "The Long Road";
const AUTHOR = "Ada Example";

/** A finished sync with nothing waiting to send; a transport syncs only on request. */
const SYNCED = /^Last synced [^·]+(?: · Syncs only when you press Sync now)?$/;

/** The description under the page's sync "Status" row: progress, the last sync, or an error. */
function syncStatus(app: LaunchedApp, settings: Locator): Locator {
  return settings
    .locator("div")
    .filter({ has: app.getByText("Status", { exact: true }) })
    .last()
    .locator("p")
    .nth(1);
}

/**
 * Points the plugin at the server and connects, the way a reader does: its
 * settings, then Connect and the passphrase. The device that sets the
 * passphrase puts its recovery kit off for later.
 */
async function connect(app: LaunchedApp, dav: FakeWebdav, remote: "fresh" | "existing"): Promise<void> {
  const settings = await openPluginPage(app, "WebDAV Sync");
  const form = settings.getByRole("form");
  await form.getByRole("textbox", { name: "Server URL" }).fill(dav.url);
  await form.getByRole("textbox", { name: "Username" }).fill(USERNAME);
  // The password is stored when the field loses focus, which the click on Connect makes it do.
  await form.getByRole("textbox", { name: "Password" }).fill(PASSWORD);
  await settings.getByRole("button", { name: "Connect", exact: true }).click();
  const dialog = app.getByRole("dialog", { name: "Connect WebDAV" });
  await expect(dialog).toContainText(
    remote === "fresh"
      ? "This server holds no synced data yet — this device will set its encryption passphrase."
      : "This server already holds encrypted data. Enter the same passphrase that created it.",
  );
  const passphrase = dialog.getByRole("textbox", { name: "Encryption passphrase" });
  if (remote === "existing") {
    await passphrase.fill("not the passphrase");
    await dialog.getByRole("button", { name: "Connect" }).click();
    await expect(dialog).toContainText("That passphrase doesn't match this server's data.");
  }
  await passphrase.fill(PASSPHRASE);
  await dialog.getByRole("button", { name: "Connect" }).click();
  if (remote === "fresh") {
    await expect(dialog.getByRole("heading", { name: "Save your recovery kit" })).toBeVisible({ timeout: 30_000 });
    await dialog.getByRole("button", { name: "Later", exact: true }).click();
  }
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  await expect(settings.getByText(`WebDAV · ${USERNAME}@${new URL(dav.url).host}/dav/ReadAware`)).toBeVisible();
  await expect(syncStatus(app, settings)).toHaveText(SYNCED, { timeout: 30_000 });
  await closeSettings(app);
}

/** Presses Sync now until a sync finishes with nothing left to send. */
async function syncNow(app: LaunchedApp): Promise<void> {
  const settings = await openPluginPage(app, "WebDAV Sync");
  const button = settings.getByRole("button", { name: "Sync now" });
  await expect(async () => {
    await expect(button).toBeEnabled({ timeout: 30_000 });
    await button.click();
    await expect(button).toBeEnabled({ timeout: 30_000 });
    await expect(syncStatus(app, settings)).toHaveText(SYNCED, { timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  await closeSettings(app);
}

/** Paths under `files` whose bytes contain one of `needles` as UTF-8. */
function storedInTheClear(files: Map<string, Uint8Array>, needles: string[]): string[] {
  const hits: string[] = [];
  for (const [path, bytes] of files) {
    const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (const needle of needles) if (content.includes(needle, 0, "utf8")) hits.push(`${path}: ${needle}`);
  }
  return hits;
}

describe("WebDAV Sync: two devices sharing the reader's own server", () => {
  const plugin = join(import.meta.dir, "..");
  const book = makeBook({
    title: TITLE,
    author: AUTHOR,
    chapters: [{ title: "One", paragraphs: ["It began on a road."] }],
  });
  const dav = FakeWebdav.start(USERNAME, PASSWORD);
  const stored = () => dav.files("/ReadAware");
  let first: LaunchedApp;
  let second: LaunchedApp;

  beforeAll(async () => {
    [first, second] = await Promise.all([launchWithPlugin(plugin, { library: [book] }), launchWithPlugin(plugin)]);
  });
  afterAll(async () => {
    await Promise.all([first?.close(), second?.close()]);
    await dav.stop();
  });

  test("the first device sets the passphrase and stores only ciphertext on the server", async () => {
    await connect(first, dav, "fresh");
    const files = stored();
    const paths = [...files.keys()];
    assert(paths.some((path) => path.startsWith("/ReadAware/events/"))).toBe(true);
    assert(paths.some((path) => path.startsWith("/ReadAware/blobs/"))).toBe(true);
    assert(storedInTheClear(files, [TITLE, AUTHOR, "application/epub+zip"])).toEqual([]);
    const epub = readFileSync(book);
    assert([...files].filter(([, bytes]) => Buffer.from(bytes).equals(epub)).map(([path]) => path)).toEqual([]);
  });

  test("the second device joins with the same passphrase and gets the shelf", async () => {
    await expect(second.getByText("Import your first book")).toBeVisible();
    await connect(second, dav, "existing");
    await expect(second.getByRole("button", { name: `Info about ${TITLE}` })).toBeVisible({ timeout: 30_000 });
  });

  test("a change on one device reaches the other on the next sync", async () => {
    const renamed = "The Longer Road";
    await first.getByRole("button", { name: `Info about ${TITLE}` }).click();
    const details = first.getByRole("dialog", { name: "Book details" });
    await details.getByRole("button", { name: "Edit" }).click();
    await details.getByRole("textbox", { name: "Title", exact: true }).fill(renamed);
    await details.getByRole("button", { name: "Save" }).click();
    await expect(details.getByRole("heading", { name: renamed })).toBeVisible();
    await details.getByRole("button", { name: "Close" }).click();

    await syncNow(first);
    assert(storedInTheClear(stored(), [renamed])).toEqual([]);
    await syncNow(second);
    await expect(second.getByRole("button", { name: `Info about ${renamed}` })).toBeVisible();
  });
});
