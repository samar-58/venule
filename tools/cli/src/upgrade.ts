/**
 * Moves an app to the framework this CLI ships. Files the framework wrote and nobody edited are replaced.
 * An edited file is never overwritten: when the framework's version changed too, the new one is put
 * beside it in build/upgrade/ to merge by hand.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { withoutXmlComments } from "./declare.ts";
import { renderTemplates, type TemplateFile } from "./init.ts";
import { type MobileManifest, parseBloodPackage, parseMobileManifest } from "./manifest.ts";
import { isAppFile, readRecord, RECORD, recordOf, sha256 } from "./record.ts";
import { isFile, readText, writeText } from "./sys.ts";

export const MERGE_FOLDER = "build/upgrade";

export class UpgradeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "UpgradeError";
  }
}

export interface UpgradeOptions {
  /** Where the new framework files come from. */
  readonly toolRoot: string;
  /** The app. */
  readonly root: string;
  /** This CLI's version. */
  readonly version: string;
  readonly dryRun: boolean;
}

export interface UpgradeResult {
  readonly ok: true;
  readonly command: "upgrade";
  readonly project: string;
  /** Null for an app from before `framework.lock`. */
  readonly from: string | null;
  readonly to: string;
  readonly dry_run: boolean;
  readonly added: readonly string[];
  readonly updated: readonly string[];
  readonly removed: readonly string[];
  /** Edited or deleted in the app, and changed in the framework too. */
  readonly merge: readonly string[];
}

/** Negative when `a` is older. Pre-release parts are ignored. */
function compareVersions(a: string, b: string): number {
  const parts = (version: string) => (version.split("-")[0] ?? "").split(".").map(Number);
  const [left, right] = [parts(a), parts(b)];
  return [0, 1, 2].map((i) => (left[i] ?? 0) - (right[i] ?? 0)).find((difference) => difference !== 0) ?? 0;
}

const TOOLCHAIN = /^(\s*toolchain:\s*)"[^"]*"/m;

/**
 * Before venule.toml had them, an app's permissions were in the framework's own files. One that hasn't moved
 * them yet keeps what it has, so that it still works.
 */
function keepPermissions(path: string, current: string, next: string, { targets }: MobileManifest): string {
  if (path === "hosts/android/AndroidManifest.xml" && targets.android.permissions === undefined) {
    const own = withoutXmlComments(current).match(/^[ \t]*<uses-permission\b[^>]*\/>[ \t]*\n/gm) ?? [];
    return own.length === 0 ? next : next.replace(/<uses-sdk\b[^>]*\/>[ \t]*\n/, (sdk) => `${sdk}\n${own.join("")}`);
  }
  if (path === "ios/Info.plist" && targets.ios.permissions === undefined) {
    const own = withoutXmlComments(current).match(/^[ \t]*<key>NS\w+UsageDescription<\/key>\s*<string>[^<]*<\/string>[ \t]*\n/gm) ?? [];
    return next.replace(/<\/dict>\s*<\/plist>/, (end) => own.join("") + end);
  }
  return next;
}

/** What package.blood links into tests. Without it an app builds, but its tests don't. */
const TESTS_HOST = "examples/host/without_phone.c";

/** Apps edit package.blood to add packages. Everything they rely on stays, and only the compiler version moves. */
function mergePackage(current: string, next: string): { readonly content: string; readonly complete: boolean } {
  const [app, framework] = [parseBloodPackage(current), parseBloodPackage(next)];
  return {
    content: current.replace(TOOLCHAIN, `$1"${framework.toolchain}"`),
    complete:
      framework.ffiSymbols.every((symbol) => app.ffiSymbols.includes(symbol)) &&
      framework.deps.every((dep) => app.deps.includes(dep)) &&
      (!next.includes(TESTS_HOST) || current.includes(TESTS_HOST)),
  };
}

export async function upgradeProject({ toolRoot, root, version, dryRun }: UpgradeOptions): Promise<UpgradeResult> {
  const manifest = parseMobileManifest(await readText(join(root, "venule.toml")));
  const { name } = manifest.app;
  const record = await readRecord(root);
  if (record !== null && compareVersions(version, record.version) < 0) {
    throw new UpgradeError("E_UPGRADE_OLDER", `This app is on ${record.version} and this is ${version}. Run the newest one: npx venule@latest upgrade`);
  }

  const templates = (await renderTemplates(toolRoot, name)).filter(({ path }) => !isAppFile(path));
  const writes: Array<{ readonly path: string; readonly content: string }> = [];
  const [added, updated, removed, merge]: [string[], string[], string[], string[]] = [[], [], [], []];
  const ships: TemplateFile[] = [];

  for (const template of templates) {
    const { path } = template;
    const written = record?.files[path];
    const file = join(root, path);
    const current = (await isFile(file)) ? await readText(file) : null;
    const content = current === null ? template.content : keepPermissions(path, current, template.content, manifest);
    ships.push({ path, content });
    if (current === content) continue;
    if (current === null && written === undefined) {
      added.push(path);
      writes.push({ path, content });
    } else if (current !== null && sha256(current) === written) {
      updated.push(path);
      writes.push({ path, content });
    } else if (sha256(content) !== written) {
      const merged = path === "package.blood" && current !== null ? mergePackage(current, content) : null;
      if (merged !== null && merged.content !== current) {
        updated.push(path);
        writes.push({ path, content: merged.content });
      }
      if (merged?.complete) continue;
      merge.push(path);
      writes.push({ path: `${MERGE_FOLDER}/${path}`, content });
    }
  }

  // An app that is a workspace has the compiler's version there, for all its packages.
  const workspace = join(root, "workspace.blood");
  if (await isFile(workspace)) {
    const [current, next] = [await readText(workspace), parseBloodPackage(await readText(join(toolRoot, "package.blood"))).toolchain];
    const content = current.replace(/^(?!\s*\/\/)(.*?\btoolchain\s*:\s*)"[^"]*"/m, `$1"${next}"`);
    if (content !== current) {
      updated.push("workspace.blood");
      writes.push({ path: "workspace.blood", content });
    }
  }

  const shipped = new Set(templates.map(({ path }) => path));
  for (const [path, hash] of Object.entries(record?.files ?? {})) {
    if (shipped.has(path) || !(await isFile(join(root, path)))) continue;
    if (sha256(await readText(join(root, path))) === hash) removed.push(path);
  }

  if (!dryRun) {
    // The record goes last, so an upgrade that was cut short can simply be run again.
    for (const { path, content } of writes) await writeText(join(root, path), content);
    for (const path of removed) await rm(join(root, path));
    await writeText(join(root, RECORD), recordOf(version, ships));
  }
  return { ok: true, command: "upgrade", project: name, from: record?.version ?? null, to: version, dry_run: dryRun, added, updated, removed, merge };
}
