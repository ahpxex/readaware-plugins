/**
 * The ReadAware test runtime: the app with Understudy compiled in, which the
 * end-to-end tests drive. Every ReadAware release attaches one
 * (ReadAware-test-runtime-<version>-<platform>.tar.gz); the harness uses the
 * one of the release `types/` describes, so a plugin is tested against the
 * app its contract comes from. A download runs only when its SHA-256 is the one
 * runtimes.json pins (scripts/pin-runtime.mjs writes it).
 *
 * `READAWARE_TEST_RUNTIME` names an unpacked runtime directory instead (one
 * built from a ReadAware checkout with `bun run --cwd apps/desktop
 * build:test-runtime`), for testing against an unreleased app.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export const RUNTIME_ENV = "READAWARE_TEST_RUNTIME";
const ROOT = resolve(import.meta.dir, "..");
const RELEASES = "https://github.com/ahpxex/read-aware/releases/download";

/** runtime.json, as ReadAware's build-test-runtime.ts writes it. */
export interface TestRuntime {
  dir: string;
  appVersion: string;
  platform: string;
  identifier: string;
  /** The app binary. */
  app: string;
  /** The `ra` CLI, which seeds a profile's library. */
  ra: string;
}

/** The release `types/` was generated from. */
export function contractVersion(): string {
  const capabilities = JSON.parse(readFileSync(join(ROOT, "types/host-capabilities.json"), "utf8")) as {
    appVersion: string;
  };
  return capabilities.appVersion;
}

export function runtimePlatform(platform = process.platform, arch = process.arch): string {
  const os = { darwin: "macos", linux: "linux", win32: "windows" }[platform as "darwin" | "linux" | "win32"];
  const cpu = { arm64: "arm64", x64: "x64" }[arch as "arm64" | "x64"];
  if (!os || !cpu) throw new Error(`ReadAware publishes no test runtime for ${platform}-${arch}`);
  return `${os}-${cpu}`;
}

/** The SHA-256 the archive of this version and platform must have. */
export function pinnedDigest(version: string, platform: string): string {
  const pins = JSON.parse(readFileSync(join(ROOT, "testing/runtimes.json"), "utf8")) as Record<
    string,
    Record<string, string> | undefined
  >;
  const digest = pins[version]?.[platform];
  if (!digest || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error(
      `testing/runtimes.json pins no ReadAware ${version} test runtime for ${platform}: the release published none, ` +
        "or `bun scripts/pin-runtime.mjs` has not run since `types/` moved to it.",
    );
  }
  return digest;
}

export function verifyDigest(archive: Uint8Array, expected: string, url: string): void {
  const actual = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error(`${url} is not the pinned test runtime: SHA-256 ${actual}, not ${expected}`);
}

/** A file runtime.json names, which has to be inside the runtime. */
function inside(dir: string, name: string): string {
  const path = resolve(dir, name);
  const from = relative(dir, path);
  if (!from || from.startsWith("..") || isAbsolute(from)) throw new Error(`${dir}: ${name} is outside the runtime`);
  return path;
}

export function readRuntime(dir: string): TestRuntime {
  const file = join(dir, "runtime.json");
  if (!existsSync(file)) throw new Error(`${dir} is not a ReadAware test runtime: it has no runtime.json`);
  const manifest = JSON.parse(readFileSync(file, "utf8")) as {
    format: number;
    appVersion: string;
    platform: string;
    identifier: string;
    app: string;
    ra: string;
  };
  if (manifest.format !== 1) throw new Error(`${file}: unsupported runtime format ${manifest.format}`);
  return { ...manifest, dir, app: inside(dir, manifest.app), ra: inside(dir, manifest.ra) };
}

/** Where downloaded runtimes are kept, one directory per version, platform and digest. */
function cacheDir(): string {
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache");
  return join(base, "readaware-test-runtime");
}

/** The runtime to test against: `READAWARE_TEST_RUNTIME`, or the contract's release, downloaded once. */
export async function resolveRuntime(log: (line: string) => void = () => {}): Promise<TestRuntime> {
  const local = process.env[RUNTIME_ENV];
  if (local) return readRuntime(resolve(local));

  const version = contractVersion();
  const platform = runtimePlatform();
  const name = `ReadAware-test-runtime-${version}-${platform}`;
  const digest = pinnedDigest(version, platform);
  const target = join(cacheDir(), `${name}-${digest.slice(0, 16)}`);
  if (existsSync(join(target, "runtime.json"))) return readRuntime(target);

  const url = `${RELEASES}/v${version}/${name}.tar.gz`;
  log(`Downloading the ReadAware ${version} test runtime…`);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `No test runtime at ${url} (${response.status}). ReadAware ${version} may predate test runtimes; ` +
        `build one from a ReadAware checkout and set ${RUNTIME_ENV} to its directory.`,
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  verifyDigest(bytes, digest, url);
  // Unpacked in a private directory beside the cache, then
  // moved in whole, so a download cut short never looks like a runtime.
  mkdirSync(cacheDir(), { recursive: true });
  const staging = mkdtempSync(join(cacheDir(), `.${name}-`));
  const archive = join(staging, `${name}.tar.gz`);
  try {
    await Bun.write(archive, bytes);
    const tar = Bun.spawnSync(["tar", "-xzf", archive, "-C", staging]);
    if (tar.exitCode !== 0) throw new Error(`Unpacking ${archive} failed: ${tar.stderr.toString()}`);
    // Another run may have finished the same download first; either copy works.
    if (!existsSync(target)) renameSync(join(staging, name), target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return readRuntime(target);
}
