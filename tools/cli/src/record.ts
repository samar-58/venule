/** `framework.lock`, which apps have that keep the framework in their folder: its files, so that edits to them are noticed. */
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

export async function readRecord(root: string): Promise<FrameworkRecord | null> {
  const path = join(root, RECORD);
  return (await isFile(path)) ? ((await readJson(path)) as FrameworkRecord) : null;
}
