/**
 * The ReadAware test runtime: the app with Understudy compiled in, which the
 * end-to-end tests drive. Every ReadAware release attaches one
 * (ReadAware-test-runtime-<version>-<platform>.tar.gz); the harness uses the
 * one of the release `types/` describes, so a plugin is tested against the
 * app its contract comes from.
 *
 * `READAWARE_TEST_RUNTIME` names an unpacked runtime directory instead (one
 * built from a ReadAware checkout with `bun run --cwd apps/desktop
 * build:test-runtime`), for testing against an unreleased app.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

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

function read(dir: string): TestRuntime {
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
  return { ...manifest, dir, app: join(dir, manifest.app), ra: join(dir, manifest.ra) };
}

/** Where downloaded runtimes are kept, one directory per version and platform. */
function cacheDir(): string {
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache");
  return join(base, "readaware-test-runtime");
}

/** The runtime to test against: `READAWARE_TEST_RUNTIME`, or the contract's release, downloaded once. */
export async function resolveRuntime(log: (line: string) => void = () => {}): Promise<TestRuntime> {
  const local = process.env[RUNTIME_ENV];
  if (local) return read(resolve(local));

  const version = contractVersion();
  const platform = runtimePlatform();
  const name = `ReadAware-test-runtime-${version}-${platform}`;
  const target = join(cacheDir(), name);
  if (existsSync(join(target, "runtime.json"))) return read(target);

  const url = `${RELEASES}/v${version}/${name}.tar.gz`;
  log(`Downloading the ReadAware ${version} test runtime…`);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `No test runtime at ${url} (${response.status}). ReadAware ${version} may predate test runtimes; ` +
        `build one from a ReadAware checkout and set ${RUNTIME_ENV} to its directory.`,
    );
  }
  // Unpacked beside the cache under a fresh name, then moved in whole, so a
  // download cut short never looks like a runtime.
  mkdirSync(cacheDir(), { recursive: true });
  const staging = join(cacheDir(), `.${name}-${process.pid}-${Date.now()}`);
  mkdirSync(staging);
  const archive = join(tmpdir(), `${name}-${process.pid}.tar.gz`);
  await Bun.write(archive, response);
  try {
    const tar = Bun.spawnSync(["tar", "-xzf", archive, "-C", staging]);
    if (tar.exitCode !== 0) throw new Error(`Unpacking ${archive} failed: ${tar.stderr.toString()}`);
    // Another run may have finished the same download first; either copy works.
    if (!existsSync(target)) renameSync(join(staging, name), target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(archive, { force: true });
  }
  return read(target);
}
