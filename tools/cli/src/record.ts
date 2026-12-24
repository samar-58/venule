/** `framework.lock`: which files `init` and `upgrade` wrote and what was in them, so edits to them are noticed. */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isFile, readJson } from "./sys.ts";

export const RECORD = "framework.lock";

export interface FrameworkRecord {
  readonly version: string;
  /** SHA-256 of each file as the framework wrote it. */
  readonly files: Readonly<{ [path: string]: string }>;
}

export function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Files that belong to the app from the start. `upgrade` never looks at them. */
export function isAppFile(path: string): boolean {
  if (path.startsWith("examples/") && !path.startsWith("examples/host/")) return !/\/(android|ios)\.blood$/.test(path);
  return ["LICENSE", ".gitignore", ".gitattributes", "blood.mobile.toml"].includes(path);
}

export function recordOf(version: string, files: ReadonlyArray<{ readonly path: string; readonly content: string }>): string {
  const hashes = files.filter(({ path }) => !isAppFile(path)).map(({ path, content }) => [path, sha256(content)] as const);
  return `${JSON.stringify({ version, files: Object.fromEntries(hashes) }, null, 2)}\n`;
}

export async function readRecord(root: string): Promise<FrameworkRecord | null> {
  const path = join(root, RECORD);
  return (await isFile(path)) ? ((await readJson(path)) as FrameworkRecord) : null;
}
