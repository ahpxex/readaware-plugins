/**
 * The end-to-end harness for ReadAware plugins.
 *
 * A plugin's `e2e/*.e2e.ts` tests drive the real app (the ReadAware test
 * runtime, see runtime.ts) through Understudy: each test launches an isolated
 * instance with a throwaway profile, installs the plugin the way a reader
 * does (Settings → Plugins → Install plugin → From folder…, then the consent
 * dialog), and uses the app's own UI. Run them with `bun run e2e` at the
 * repository root, or `bunx understudy test` inside the plugin folder.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  defineConfig,
  expect,
  type LaunchedApp,
  type Locator,
  launch,
  type UnderstudyConfig,
  type Viewport,
} from "@ahpx/understudy";
import { resolveRuntime, type TestRuntime } from "./runtime";

export { expect, type LaunchedApp, type Locator };
export { FakeWeb, type WebRequest } from "./fake-web";
export { makeBook, type BookSpec } from "./books";
export { scratchDir, scratchFile } from "./scratch";

const ROOT = resolve(import.meta.dir, "..");

let runtime: Promise<TestRuntime> | undefined;
function testRuntime(): Promise<TestRuntime> {
  runtime ??= resolveRuntime((line) => console.log(line));
  return runtime;
}

export interface LaunchOptions {
  /** Book files (EPUB, PDF, …) in the library when the app starts; see `makeBook`. */
  library?: string[];
  viewport?: Viewport;
  /** The system language the app starts under; English unless a test asks for another. */
  locale?: string;
  /** Leave the profile (data and `app.log`) behind on close. */
  keepProfile?: boolean;
}

/** Starts an isolated ReadAware with a throwaway profile and no plugin of yours yet. */
export async function launchReadAware(options: LaunchOptions = {}): Promise<LaunchedApp> {
  const app = await testRuntime();
  return launch({
    binary: app.app,
    identifier: app.identifier,
    viewport: options.viewport,
    locale: options.locale ?? "en-US",
    keepProfile: options.keepProfile ?? process.env.READAWARE_E2E_KEEP_PROFILES === "1",
    seed: async (profile) => {
      if (!options.library?.length) return;
      run([app.ra, "--data-dir", profile.dataDir, "init"]);
      run([app.ra, "--data-dir", profile.dataDir, "import", ...options.library.map((file) => resolve(file))]);
    },
    ready: async (instance, timeout) => {
      await instance.waitForFunction(
        () => (document.getElementById("root")?.childElementCount ?? 0) > 0 && !document.getElementById("ra-splash"),
        undefined,
        { timeout, interval: 25 },
      );
    },
  });
}

/** The manifest of the plugin in `dir`. */
export function manifestOf(dir: string): { id: string; name: string } {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { id: string; name: string };
}

/**
 * Installs the plugin in `dir` as a reader does: from its folder, through the
 * consent dialog that lists its permissions. It is enabled afterwards.
 */
export async function installPlugin(app: LaunchedApp, dir: string): Promise<void> {
  const { name } = manifestOf(dir);
  await app.standIns.queue("dialog.open", [resolve(dir)]);
  const settings = await openSettings(app, "Plugins");
  await settings.getByRole("button", { name: "Install plugin" }).click();
  await app.getByRole("menuitem", { name: "From folder…" }).click();
  const consent = app.getByRole("dialog", { name: `Install ${name}?` });
  await consent.getByRole("button", { name: "Install", exact: true }).click();
  await expect(app.getByRole("status").filter({ hasText: `${name} installed and enabled` })).toBeVisible();
  await expect(settings.getByRole("switch", { name: `Enable ${name}`, exact: true })).toBeChecked();
  await closeSettings(app);
}

/** `launchReadAware`, then `installPlugin(dir)`: the plugin under test, installed and enabled. */
export async function launchWithPlugin(dir: string, options: LaunchOptions = {}): Promise<LaunchedApp> {
  const app = await launchReadAware(options);
  try {
    await installPlugin(app, dir);
  } catch (error) {
    await app.close();
    throw error;
  }
  return app;
}

/** Opens Settings on one of its sections, by the name the section list shows. */
export async function openSettings(app: LaunchedApp, section: string): Promise<Locator> {
  const settings = app.getByRole("dialog", { name: "Settings" });
  if ((await settings.count()) === 0) await app.keyboard.press("ControlOrMeta+,");
  const entry = settings
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: section, exact: true });
  await entry.click();
  await expect(entry).toHaveAttribute("aria-current", "page");
  await expect(settings.getByRole("heading", { level: 1 })).toBeVisible();
  return settings;
}

export async function closeSettings(app: LaunchedApp): Promise<void> {
  const settings = app.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Close settings" }).click();
  await expect(settings).toHaveCount(0);
}

/** Opens a plugin's own page in Settings (its settings form or registered page) from the Plugins list. */
export async function openPluginPage(app: LaunchedApp, name: string): Promise<Locator> {
  const settings = await openSettings(app, "Plugins");
  await settings.getByRole("button", { name: new RegExp(`^${escapeRegExp(name)}`) }).click();
  await expect(settings.getByRole("heading", { name, level: 1 })).toBeVisible();
  return settings;
}

/** Runs a command from the command palette, found by what is typed and the result's name. */
export async function runCommand(app: LaunchedApp, search: string, result: string | RegExp): Promise<void> {
  await app.keyboard.press("ControlOrMeta+K");
  const palette = app.getByRole("dialog", { name: "Search books, collections, commands…" });
  await palette.getByRole("searchbox").fill(search);
  await palette.getByRole("button", { name: result }).click();
  await expect(palette).toHaveCount(0);
}

/**
 * The app's local wall clock and time zone. `bun test` runs tests in UTC, while
 * the app keeps the system's zone: anything scheduled by time of day is
 * reckoned on this clock, not the test's `new Date()`.
 */
export async function appClock(app: LaunchedApp): Promise<{ hours: number; minutes: number; timeZone: string }> {
  return app.evaluate(() => {
    const now = new Date();
    return {
      hours: now.getHours(),
      minutes: now.getMinutes(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  });
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The `understudy.config.ts` of a plugin folder: `prepare` fetches the test
 * runtime once and builds the plugin from its source, so a run always tests
 * the current code; `understudy launch` opens the app with it installed.
 */
export function pluginTestConfig(dir: string): UnderstudyConfig {
  return defineConfig({
    prepare: async (log) => {
      await resolveRuntime(log);
      if (existsSync(join(dir, "src/main.ts"))) {
        log(`Building ${manifestOf(dir).id}…`);
        run([process.execPath, join(ROOT, "scripts/build.mjs"), dir]);
      }
      return {};
    },
    // `understudy launch -- --library book.epub …` opens it with books on the shelf.
    launch: ({ viewport, args }) => {
      const { values } = parseArgs({ args, options: { library: { type: "string", multiple: true } } });
      return launchWithPlugin(dir, { viewport, library: values.library });
    },
    // Each instance is a whole app; two at once keep a laptop and a CI runner responsive.
    test: { dir: "e2e", parallel: 2 },
  });
}

function run(command: string[]): void {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed (${result.exitCode}):\n${result.stdout}${result.stderr}`);
  }
}
