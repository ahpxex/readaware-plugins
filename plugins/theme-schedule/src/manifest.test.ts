import { expect, test } from "bun:test";
import { tr } from "./strings";

const LOCALES = ["zh-Hans", "zh-Hant", "ja", "ru", "fr", "de", "es"] as const;
const manifest = await Bun.file(new URL("../manifest.json", import.meta.url)).json();

test("the manifest names, describes and labels its schedule in every app language", () => {
  expect(Object.keys(manifest.translations).sort()).toEqual([...LOCALES].sort());
  for (const locale of LOCALES) {
    const entry = manifest.translations[locale];
    expect(entry.name?.trim(), locale).toBeTruthy();
    expect(entry.description?.trim(), locale).toBeTruthy();
    expect(Object.keys(entry.schedules ?? {}), locale).toEqual(manifest.schedules.map((s: { id: string }) => s.id));
  }
});

test("the translated name is the one the command title already uses", () => {
  expect(tr("en", "applyNow").startsWith(manifest.name)).toBe(true);
  for (const locale of LOCALES) {
    expect(tr(locale, "applyNow").startsWith(manifest.translations[locale].name), locale).toBe(true);
  }
});
