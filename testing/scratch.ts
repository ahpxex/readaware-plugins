/** Scratch files a test makes, under the system temp directory. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A fresh directory for files a test makes. */
export function scratchDir(prefix = "readaware-plugin-e2e-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Writes `content` to `name` in a fresh scratch directory and returns its path. */
export function scratchFile(name: string, content: string | Uint8Array): string {
  const file = join(scratchDir(), name);
  writeFileSync(file, content);
  return file;
}
