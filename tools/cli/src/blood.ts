/** Finds the Blood compiler, and fetches what an app needs before its first build. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseLockedBloodDeps } from "./android.ts";
import { appToolchain } from "./packages.ts";
import { isFile, readText, run, which } from "./sys.ts";

/** $BLOOD_BIN, then PATH, then where Blood installs itself, which many shells don't have on PATH. */
export async function findBlood(): Promise<string | null> {
  if (process.env.BLOOD_BIN) return (await isFile(process.env.BLOOD_BIN)) ? process.env.BLOOD_BIN : null;
  return which("blood") ?? which(join(homedir(), ".blood/bin/blood"));
}

export interface CompilerStatus {
  readonly path: string | null;
  readonly version: string | null;
  /** The version the app in `root` is written for. */
  readonly wanted: string;
  readonly ok: boolean;
}

export async function compilerStatus(root: string): Promise<CompilerStatus> {
  const wanted = (await appToolchain(root)) ?? "latest";
  const path = await findBlood();
  const said = path === null ? null : await run([path, "--version"], { cwd: root }).catch(() => null);
  const version = /^blood (\S+)/.exec(said?.stdout ?? "")?.[1] ?? null;
  return { path, version, wanted, ok: version !== null && version === wanted };
}

/** Blood's own installer. It checks what it downloads against the release's checksums. */
export function bloodInstallCommand(version: string): string {
  return `curl -fsSL https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh | sh -s -- --version ${version}`;
}

export async function missingBlood(root: string): Promise<string> {
  const { wanted } = await compilerStatus(root);
  const set = process.env.BLOOD_BIN ? `BLOOD_BIN is ${process.env.BLOOD_BIN}, which doesn't exist.` : "The Blood compiler isn't installed.";
  return `${set} Install it with:\n  ${bloodInstallCommand(wanted)}`;
}

/** Downloads the locked packages if this app hasn't been built on this machine yet. Throws the compiler's message. */
export async function fetchPackages(root: string, compiler: string): Promise<void> {
  const locked = parseLockedBloodDeps(await readText(join(root, "package.lock")));
  const caches = [join(root, ".blood"), ...(process.env.BLOOD_CACHE ? [process.env.BLOOD_CACHE] : []), join(homedir(), ".cache/blood")];
  if (locked.length > 0 && locked.every(({ hash }) => caches.some((cache) => existsSync(join(cache, "pkgs", hash))))) return;
  const { stdout, stderr, exitCode } = await run([compiler, "pkg", "fetch"], { cwd: root });
  if (exitCode !== 0) throw new Error(`Couldn't download the app's packages.\n${stderr.trim() || stdout.trim()}`);
}
