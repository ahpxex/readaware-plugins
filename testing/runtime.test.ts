import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contractVersion, pinnedDigest, readRuntime, verifyDigest } from "./runtime";

describe("the test runtime", () => {
  const dir = mkdtempSync(join(tmpdir(), "readaware-runtime-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const describeRuntime = (app: string) =>
    writeFileSync(
      join(dir, "runtime.json"),
      JSON.stringify({ format: 1, appVersion: "0.0.0", platform: "macos-arm64", identifier: "x", app, ra: "ra" }),
    );

  test("the contract's release is pinned, and a release that is not has no digest to fall back on", () => {
    expect(pinnedDigest(contractVersion(), "macos-arm64")).toMatch(/^[0-9a-f]{64}$/);
    expect(() => pinnedDigest("0.0.0", "macos-arm64")).toThrow("pins no ReadAware 0.0.0 test runtime");
  });

  test("an archive with another digest is refused", () => {
    const archive = new TextEncoder().encode("abc");
    const digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(() => verifyDigest(archive, digest, "url")).not.toThrow();
    expect(() => verifyDigest(archive, "0".repeat(64), "url")).toThrow("is not the pinned test runtime");
  });

  test("a runtime names only files of its own", () => {
    describeRuntime("app/read-aware");
    expect(readRuntime(dir).app).toBe(join(dir, "app/read-aware"));
    for (const outside of ["../elsewhere", "/bin/sh", "."]) {
      describeRuntime(outside);
      expect(() => readRuntime(dir)).toThrow("is outside the runtime");
    }
  });
});
