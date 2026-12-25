import { afterAll, beforeAll, describe, test } from "bun:test";
import { join } from "node:path";
import {
  appClock,
  closeSettings,
  expect,
  type LaunchedApp,
  type Locator,
  launchWithPlugin,
  openPluginPage,
  openSettings,
  runCommand,
} from "@readaware/plugin-testing";

const pad = (value: number) => String(value).padStart(2, "0");

/** Picks `option` in one of the page's select or time fields, by its accessible name. */
async function choose(app: LaunchedApp, page: Locator, field: string, option: string): Promise<void> {
  await page.getByRole("combobox", { name: field }).click();
  await app.getByRole("listbox").getByRole("option", { name: option, exact: true }).click();
}

describe("Theme Schedule", () => {
  let app: LaunchedApp;
  beforeAll(async () => {
    app = await launchWithPlugin(join(import.meta.dir, ".."));
  });
  afterAll(() => app?.close());

  test("applies the current slot's app theme as soon as it is chosen, and again on Apply now", async () => {
    const html = app.locator("html");
    const page = await openPluginPage(app, "Theme Schedule");
    // Make now daytime whatever the app's clock says: day from this hour, night two hours on.
    const { hours: hour } = await appClock(app);
    await choose(app, page, "Day starts at — Hours", pad(hour));
    await choose(app, page, "Day starts at — Minutes", "00");
    await choose(app, page, "Night starts at — Hours", pad((hour + 2) % 24));
    await choose(app, page, "Night starts at — Minutes", "00");

    await choose(app, page, "Daytime app theme", "Dark");
    await expect(html).toHaveAttribute("data-theme", "dark");
    await choose(app, page, "Daytime app theme", "Light");
    await expect(html).toHaveAttribute("data-theme", "light");
    await closeSettings(app);

    // A theme picked by hand stands until the schedule is asked to apply.
    const appearance = await openSettings(app, "Appearance");
    await appearance.getByRole("button", { name: "Dark", exact: true }).click();
    await expect(html).toHaveAttribute("data-theme", "dark");
    await closeSettings(app);
    await runCommand(app, "theme schedule", /^Theme Schedule: apply now/);
    await expect(app.getByRole("status").filter({ hasText: /^Daytime themes applied/ })).toBeVisible();
    await expect(html).toHaveAttribute("data-theme", "light");
  });

  test("turned off, it leaves the theme alone and says so", async () => {
    const html = app.locator("html");
    const page = await openPluginPage(app, "Theme Schedule");
    const enabled = page.getByRole("switch", { name: "Switch themes on a schedule" });
    await enabled.click();
    await expect(enabled).not.toBeChecked();
    await closeSettings(app);

    const appearance = await openSettings(app, "Appearance");
    await appearance.getByRole("button", { name: "Dark", exact: true }).click();
    await closeSettings(app);
    await runCommand(app, "theme schedule", /^Theme Schedule: apply now/);
    await expect(app.getByRole("status").filter({ hasText: "Theme Schedule is off." })).toBeVisible();
    await expect(html).toHaveAttribute("data-theme", "dark");
  });
});
