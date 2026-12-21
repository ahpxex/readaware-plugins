/**
 * Runs plugins' end-to-end tests (`plugins/<id>/e2e/*.e2e.ts`) in the ReadAware
 * test runtime, one plugin after another:
 *
 *   bun run e2e                 every plugin, then the template
 *   bun run e2e <id> [<id>…]    the named plugins (`template` is the template)
 *
 * Each plugin folder's understudy.config.ts (testing/index.ts,
 * pluginTestConfig) fetches the runtime of the release `types/` describes,
 * builds the plugin from its source and installs it in every instance.
 * READAWARE_TEST_RUNTIME names a locally built runtime instead.
 */
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const named = process.argv.slice(2);
const ids = named.length
  ? named
  : [
      ...readdirSync(join(ROOT, "plugins")).filter((id) => existsSync(join(ROOT, "plugins", id, "manifest.json"))),
      "template",
    ];
/** The template is tested like a plugin, so the example new plugins start from keeps working. */
const folder = (id) => (id === "template" ? "template" : `plugins/${id}`);

const understudy = join(ROOT, "node_modules/.bin/understudy");
const failed = [];
for (const id of ids) {
  const dir = join(ROOT, folder(id));
  if (!existsSync(join(dir, "understudy.config.ts"))) {
    console.error(`${folder(id)} has no understudy.config.ts`);
    failed.push(id);
    continue;
  }
  console.log(`\n── ${id}`);
  const run = Bun.spawnSync([understudy, "test"], { cwd: dir, stdout: "inherit", stderr: "inherit" });
  if (run.exitCode !== 0) failed.push(id);
}
if (failed.length) {
  console.error(`\nEnd-to-end tests failed: ${failed.join(", ")}`);
  process.exit(1);
}
