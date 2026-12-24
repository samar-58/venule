/** Zip files that come out the same every time: files in order, one date for all, and nothing about who made them. */
import { readdir, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { run } from "./sys.ts";

/** The earliest date that every zip tool writes the same. Zip dates have no time zone, so UTC is set as well. */
const DATE = new Date("2000-01-01T00:00:00.000Z");

async function filesIn(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1)).sort();
}

/**
 * Adds `files` in `folder`, or all of it, to the zip at `path`, making it if there is none. Folders get no
 * entries of their own: Google Play turns down app bundles that have them.
 */
export async function zip(path: string, folder: string, files?: readonly string[], options: { readonly stored?: boolean } = {}): Promise<void> {
  const names = files ?? await filesIn(folder);
  for (const name of names) await utimes(join(folder, name), DATE, DATE);
  const { stdout, stderr, exitCode } = await run(["zip", "-q", "-X", "-D", ...(options.stored ? ["-0"] : []), path, "-@"], {
    cwd: folder,
    env: { ...process.env, TZ: "UTC" },
    input: `${names.join("\n")}\n`,
  });
  if (exitCode !== 0) throw new Error(`Could not write ${path}: ${stderr.trim() || stdout.trim() || `zip exited with ${exitCode}`}`);
}

/** The same, for a new zip in place of any that was there. */
export async function zipNew(path: string, folder: string): Promise<void> {
  await rm(path, { force: true });
  await zip(path, folder);
}
