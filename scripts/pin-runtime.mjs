/**
 * Pins the test runtime of the release `types/` describes: writes the SHA-256
 * of each archive the release published to testing/runtimes.json, which
 * testing/runtime.ts checks a download against. Run once after `types/` moved
 * to a new release, by whoever maintains this repository:
 *
 *   bun scripts/pin-runtime.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const { appVersion } = JSON.parse(readFileSync(join(ROOT, "types/host-capabilities.json"), "utf8"));
const response = await fetch(`https://api.github.com/repos/ahpxex/read-aware/releases/tags/v${appVersion}`);
if (!response.ok) throw new Error(`Reading release v${appVersion} failed: ${response.status}`);
const { assets } = await response.json();

const prefix = `ReadAware-test-runtime-${appVersion}-`;
const digests = {};
for (const { name, digest } of assets) {
  if (!name.startsWith(prefix) || !name.endsWith(".tar.gz")) continue;
  const sha = /^sha256:([0-9a-f]{64})$/.exec(digest ?? "")?.[1];
  if (!sha) throw new Error(`GitHub gives no SHA-256 for ${name}`);
  digests[name.slice(prefix.length, -".tar.gz".length)] = sha;
}
if (Object.keys(digests).length === 0) throw new Error(`v${appVersion} has published no test runtime`);
// The harness only ever runs the contract's release, so older pins go.
writeFileSync(join(ROOT, "testing/runtimes.json"), `${JSON.stringify({ [appVersion]: digests }, null, 2)}\n`);
console.log(`Pinned the ${appVersion} test runtime: ${Object.keys(digests).join(", ")}`);
