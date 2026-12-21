/**
 * End-to-end tests run the plugin in the real app. `bun run e2e <id>` at the
 * repository root starts ReadAware's test runtime in the background (it never
 * takes focus), installs this folder the way a reader does, and runs these
 * files. Drive the app by what a reader sees: roles and accessible names, as
 * in `app.getByRole("button", { name: "Import" })`. AGENTS.md → Testing
 * lists the helpers in `@readaware/plugin-testing`.
 */
import { afterAll, beforeAll, describe, test } from "bun:test";
import { join } from "node:path";
import {
  closeSettings,
  expect,
  type LaunchedApp,
  launchWithPlugin,
  makeBook,
  openPluginPage,
  runCommand,
} from "@readaware/plugin-testing";

describe("My Plugin", () => {
  let app: LaunchedApp;
  beforeAll(async () => {
    // One app per file; its tests run in order and share it.
    app = await launchWithPlugin(join(import.meta.dir, ".."), {
      library: [makeBook({ title: "A Test Book", author: "Ada Example", chapters: [{ title: "One", paragraphs: ["Hello."] }] })],
    });
  });
  afterAll(() => app?.close());

  test("the hello command greets with the greeting from its settings", async () => {
    await runCommand(app, "hello", "My Plugin: hello");
    await expect(app.getByRole("status").filter({ hasText: "Hello from My Plugin!" })).toBeVisible();

    const settings = await openPluginPage(app, "My Plugin");
    await settings.getByRole("textbox", { name: "Greeting" }).fill("Hi");
    await closeSettings(app);
    await runCommand(app, "hello", "My Plugin: hello");
    await expect(app.getByRole("status").filter({ hasText: "Hi from My Plugin!" })).toBeVisible();
  });

  test("the shelf page lists the books on the shelf", async () => {
    // Plugin pages on the shelf open from its More menu.
    await app.getByRole("button", { name: "More", exact: true }).click();
    await app.getByRole("button", { name: "My Plugin", exact: true }).click();
    await expect(app.getByRole("button", { name: /^A Test Book/ })).toBeVisible();
  });
});
