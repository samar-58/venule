/**
 * Moves an app to the framework this CLI ships.
 *
 * An app's folder has only the app in it, and its venule.toml says which version it is written for. Apps from before that
 * have the framework in their folder too. For those, files the framework wrote and nobody edited go. What people edited in
 * them to change a setting becomes that setting in venule.toml, and any other edited file moves to `framework/`, where
 * builds use it in place of the framework's own. Nothing that somebody wrote is thrown away.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findBlood } from "./blood.ts";
import { withoutXmlComments } from "./declare.ts";
import { frameworkFiles, nowAt } from "./framework.ts";
import { isClassic, type MobileManifest, parseBloodPackage, parseMobileManifest } from "./manifest.ts";
import { ownPackages } from "./packages.ts";
import { openProject, REPLACED } from "./project.ts";
import { setTomlValue } from "./publish.ts";
import { readRecord, RECORD, sha256 } from "./record.ts";
import { isFile, readText, run, writeText } from "./sys.ts";

/** Where files go that builds can't use any more, though somebody may have written something in them. */
export const SET_ASIDE = "before-upgrade";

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
  /** Null for an app that never said which version it was written for. */
  readonly from: string | null;
  readonly to: string;
  readonly dry_run: boolean;
  /** Files of the app that are somewhere else now. */
  readonly moved: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  /** Files of the framework that the app no longer needs. */
  readonly removed: readonly string[];
  /** Settings taken from edited files of the framework, as venule.toml has them now. */
  readonly settings: readonly string[];
  /** Files in `framework/`, used in place of the framework's own. */
  readonly replaced: readonly string[];
  /** Files in `before-upgrade/`, which nothing uses. */
  readonly set_aside: readonly string[];
}

/** Negative when `a` is older. Pre-release parts are ignored. */
function compareVersions(a: string, b: string): number {
  const parts = (version: string) => (version.split("-")[0] ?? "").split(".").map(Number);
  const [left, right] = [parts(a), parts(b)];
  return [0, 1, 2].map((i) => (left[i] ?? 0) - (right[i] ?? 0)).find((difference) => difference !== 0) ?? 0;
}

const quoted = (text: string) => JSON.stringify(text);
const unescapeXml = (text: string) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("\\'", "'").replaceAll("&amp;", "&");

interface Setting {
  readonly section: string;
  readonly key: string;
  readonly value: string;
}

/**
 * What somebody set in one of the framework's files that venule.toml has a place for, and the file without it. When that
 * is what the framework has too, nothing else was edited.
 */
export function settingsIn(path: string, current: string, ours: string, { app, targets }: MobileManifest): { readonly settings: Setting[]; readonly rest: string; readonly expected: string } {
  const settings: Setting[] = [];
  const set = (section: string, key: string, value: string) => settings.push({ section, key, value });
  // Spaces and comments say nothing to a build.
  const plain = (text: string) => withoutXmlComments(text).replace(/\s+/g, " ").replaceAll("> <", "><").trim();
  let [rest, expected] = [plain(current), plain(ours)];
  const both = (pattern: RegExp, by = "") => { rest = rest.replace(pattern, by); expected = expected.replace(pattern, by); };
  const differs = (pattern: RegExp): string | null => {
    const [mine, theirs] = [pattern.exec(rest)?.[1], pattern.exec(expected)?.[1]];
    return mine === undefined || mine === theirs ? null : unescapeXml(mine);
  };

  if (path === "hosts/android/AndroidManifest.xml") {
    const permissions = [...rest.matchAll(/<uses-permission\b[^>]*?android:name="([^"]+)"/g)].map((match) => match[1]!);
    if (targets.android.permissions === undefined && permissions.length > 0) set("targets.android", "permissions", `[${permissions.map(quoted).join(", ")}]`);
    const id = differs(/<manifest\b[^>]*?package="([^"]+)"/);
    if (id !== null && targets.android.applicationId === undefined) set("targets.android", "application_id", quoted(id));
    const code = differs(/android:versionCode="(\d+)"/);
    if (code !== null && targets.android.versionCode === undefined) set("targets.android", "version_code", code);
    const version = differs(/android:versionName="([^"]+)"/);
    if (version !== null && app.version === undefined) set("app", "version", quoted(version));
    both(/<uses-permission\b[^>]*\/>/g);
    // The build says which hardware the app can do without, going by what it uses.
    both(/<uses-feature\b[^>]*?android\.hardware\.(?!vulkan)[^>]*\/>/g);
    both(/<queries>.*?<\/queries>/g);
    both(/<receiver\b[^>]*?Notifications\$Receiver.*?<\/receiver>/g);
    both(/(package|android:versionCode|android:versionName|android:authorities|android:targetSdkVersion|android:enableOnBackInvokedCallback)="[^"]*"/g, "$1");
    both(/(android\.app\.lib_name" android:value)="[^"]*"/g, "$1");
  } else if (path === "ios/Info.plist") {
    for (const [, key, reason] of rest.matchAll(/<key>(NS\w+UsageDescription)<\/key><string>([^<]*)<\/string>/g)) {
      if (targets.ios.permissions?.[key!] === undefined) set("targets.ios.permissions", key!, quoted(unescapeXml(reason!)));
    }
    const id = differs(/<key>CFBundleIdentifier<\/key><string>([^<]*)<\/string>/);
    if (id !== null && targets.ios.bundleId === undefined) set("targets.ios", "bundle_id", quoted(id));
    const name = differs(/<key>CFBundleDisplayName<\/key><string>([^<]*)<\/string>/) ?? differs(/<key>CFBundleName<\/key><string>([^<]*)<\/string>/);
    if (name !== null && app.displayName === undefined) set("app", "display_name", quoted(name));
    const version = differs(/<key>CFBundleShortVersionString<\/key><string>([^<]*)<\/string>/);
    if (version !== null && app.version === undefined) set("app", "version", quoted(version));
    const build = differs(/<key>CFBundleVersion<\/key><string>([^<]*)<\/string>/);
    if (build !== null && targets.ios.buildNumber === undefined) set("targets.ios", "build_number", quoted(build));
    both(/<key>MinimumOSVersion<\/key><string>[^<]*<\/string>/g);
    both(/<key>NS\w+UsageDescription<\/key><string>[^<]*<\/string>/g);
    both(/<key>CFBundle(Identifier|DisplayName|Name|ShortVersionString|Version)<\/key><string>[^<]*<\/string>/g);
  } else if (path === "hosts/android/res/values/strings.xml") {
    const name = differs(/<string name="app_name">([^<]*)<\/string>/);
    if (name !== null && app.displayName === undefined) set("app", "display_name", quoted(name));
    both(/<string name="app_name">[^<]*<\/string>/g);
  } else if (path === "hosts/android/host.json") {
    const id = differs(/"applicationId": "([^"]+)"/);
    if (id !== null && targets.android.applicationId === undefined) set("targets.android", "application_id", quoted(id));
    both(/"(applicationId|libName)": "[^"]*"/g, '"$1"');
    both(/"targetSdk": \d+/g, '"targetSdk"');
  }
  return { settings, rest, expected };
}

/** venule.toml without what only apps with the framework in their folder need, and with the version instead. */
export function movedManifest(text: string, version: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let section = "";
  for (const line of lines) {
    const opens = /^\s*\[([^\]"]+)\]/.exec(line)?.[1]?.trim();
    if (opens !== undefined) section = opens;
    if (section === "toolchain" && (opens !== undefined || /^\s*(compiler|version)\s*=/.test(line))) continue;
    if (section === "app" && /^\s*(entry|ui_package)\s*=/.test(line)) continue;
    if (section === "targets.ios" && /^\s*minimum_os\s*=\s*"17\.0"/.test(line)) continue; // What every app had. The framework needs more now.
    out.push(line);
  }
  const plain = out.join("\n").replace(/\n{3,}/g, "\n\n");
  const next = plain.search(/^\s*\[(?!app\])/m);
  const at = next < 0 ? plain.length : next;
  return `${plain.slice(0, at).trimEnd()}\n\n[venule]\nversion = ${quoted(version)}\n${next < 0 ? "" : `\n${plain.slice(at).trimStart()}`}`;
}

const NOT_THE_APPS = /^(build|\.blood|\.git|node_modules|before-upgrade)\//;

async function filesOf(root: string): Promise<string[]> {
  const found: string[] = [];
  const inside = async (folder: string): Promise<void> => {
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (NOT_THE_APPS.test(`${path}/`) || entry.name === ".blood") continue;
      if (entry.isDirectory()) await inside(path);
      else if (entry.name !== ".DS_Store") found.push(path);
    }
  };
  await inside("");
  return found.sort();
}

/** Gives an app from before the clean folder one. */
async function moveOver({ toolRoot, root, version, dryRun }: UpgradeOptions): Promise<UpgradeResult> {
  const manifestText = await readText(join(root, "venule.toml"));
  const manifest = parseMobileManifest(manifestText);
  const { name } = manifest.app;
  const record = await readRecord(root);
  if (record !== null && compareVersions(version, record.version) < 0) throw older(record.version, version);

  const ours = new Map((await frameworkFiles(toolRoot, name)).map(({ path, content }) => [path, content]));
  const now = nowAt(ours.keys());
  const sources = parseBloodPackage(await readText(join(root, "package.blood"))).src ?? "examples";
  const app = dirname(manifest.app.entry);
  const moved: Array<{ from: string; to: string }> = [];
  const [removed, replaced, setAside]: [string[], string[], string[]] = [[], [], []];
  const settings: Setting[] = [];
  const writes = new Map<string, string>();
  const move = (from: string, to: string) => { if (from !== to) moved.push({ from, to }); };
  const packages = ownPackages(await readText(join(root, "package.blood")), ours.get("package.blood")!, existsSync(join(root, "workspace.blood")) ? null : parseBloodPackage(ours.get("package.blood")!).toolchain);

  for (const path of await filesOf(root)) {
    if (path === "venule.toml") continue;
    if (path === RECORD) { removed.push(path); continue; }
    const starts = [`${app}/android.blood`, `${app}/ios.blood`].includes(path);
    const theirs = record?.files[path] !== undefined || ours.has(now(path)) || starts;
    if (!theirs) {
      if (path.startsWith(`${app}/`)) move(path, `src/${path.slice(app.length + 1)}`);
      else if (path.startsWith(`${sources}/libraries/`)) move(path, path.slice(sources.length + 1));
      else if (path.startsWith(`${sources}/host/`) || /^(ios|hosts)\//.test(path)) { move(path, `${REPLACED}/${path}`); replaced.push(path); }
      else if (path.startsWith(`${sources}/`)) move(path, `src/${path.slice(sources.length + 1)}`);
      continue; // Whatever else the developer keeps here stays.
    }
    const current = await readFile(join(root, path));
    const text = current.toString("utf8");
    const template = ours.get(now(path));
    if (path === "package.lock") {
      if (packages.content === null) removed.push(path);
      continue;
    }
    const untouched = record?.files[path] !== undefined ? sha256(text) === record.files[path] : text === template;
    if (path === "package.blood") {
      if (!untouched && !packages.complete) { setAside.push(path); writes.set(`${SET_ASIDE}/${path}`, text); }
      if (packages.content === null) removed.push(path);
      else writes.set(path, packages.content);
      continue;
    }
    if (untouched || (starts && record === null)) { removed.push(path); continue; }
    if (starts) { move(path, `src/${path.slice(app.length + 1)}`); continue; }
    if (template !== undefined) {
      const found = settingsIn(path, text, template, manifest);
      for (const setting of found.settings) if (!settings.some(({ section, key }) => section === setting.section && key === setting.key)) settings.push(setting);
      if (found.settings.length + Number(/\.(xml|plist|json)$/.test(path)) > 0 && found.rest === found.expected) { removed.push(path); continue; }
    }
    // Without a record nobody can tell an edited file from one of an older version, which a build mustn't use.
    if (record === null || template === undefined) { move(path, `${SET_ASIDE}/${path}`); setAside.push(path); }
    else { move(path, `${REPLACED}/${path}`); replaced.push(path); }
  }

  let toml = movedManifest(manifestText, version);
  for (const { section, key, value } of settings) toml = setTomlValue(toml, section, key, value);
  parseMobileManifest(toml); // Rather stop here than leave the app with settings that can't be read.
  const taken = moved.find(({ to }) => existsSync(join(root, to)));
  if (taken !== undefined) throw new UpgradeError("E_UPGRADE_TAKEN", `${taken.from} would become ${taken.to}, which is there already. Move one of them out of the way first.`);

  if (!dryRun) {
    // What says that the app has moved goes last, so an upgrade that was cut short can simply be run again.
    for (const [path, content] of writes) await writeText(join(root, path), content);
    for (const { from, to } of moved) {
      await mkdir(dirname(join(root, to)), { recursive: true });
      await rename(join(root, from), join(root, to));
    }
    for (const path of removed) if (path !== RECORD) await rm(join(root, path), { force: true });
    await writeText(join(root, "venule.toml"), toml);
    await rm(join(root, RECORD), { force: true });
    for (const folder of [sources, "ios", "hosts"]) await removeEmpty(join(root, folder));
    await ignore(root);
  }
  return {
    ok: true, command: "upgrade", project: name, from: record?.version ?? null, to: version, dry_run: dryRun,
    moved, removed, settings: settings.map(({ section, key, value }) => `${section}.${key} = ${value}`), replaced, set_aside: setAside,
  };
}

async function removeEmpty(folder: string): Promise<void> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) if (entry.isDirectory()) await removeEmpty(join(folder, entry.name));
  const left = await readdir(folder).catch(() => ["gone"]);
  if (left.every((name) => name === ".DS_Store")) {
    for (const name of left) await rm(join(folder, name));
    await rmdir(folder);
  }
}

/** build/ is where everything is made now, so it has to be ignored. */
async function ignore(root: string): Promise<void> {
  const path = join(root, ".gitignore");
  const text = (await isFile(path)) ? await readText(path) : "";
  if (!/^\/?build\/?\s*$/m.test(text)) await writeText(path, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}build/\n`);
}

const older = (app: string, mine: string) => new UpgradeError("E_UPGRADE_OLDER", `This app is on ${app} and this is ${mine}. Run the newest one: npx venule@latest upgrade`);

/** The app's lock names the framework's packages too, and those may be newer now. */
async function lockPackages({ toolRoot, root, version }: UpgradeOptions): Promise<void> {
  if (!existsSync(join(root, "package.blood"))) return;
  const compiler = await findBlood();
  if (compiler === null) return;
  const project = await openProject(root, toolRoot, version);
  const { exitCode, stdout, stderr } = await run([compiler, "pkg", "lock"], { cwd: project.root });
  if (exitCode !== 0) throw new UpgradeError("E_UPGRADE_PACKAGES", `The app has moved, but its packages of Blood code couldn't be locked again:\n${(stderr.trim() || stdout.trim())}`);
  await writeText(join(root, "package.lock"), await readText(join(project.root, "package.lock")));
}

export async function upgradeProject(options: UpgradeOptions): Promise<UpgradeResult> {
  const { root, version, dryRun } = options;
  const path = join(root, "venule.toml");
  const text = await readText(path);
  if (isClassic(text)) {
    const result = await moveOver(options);
    if (!dryRun) await lockPackages(options);
    return result;
  }
  const manifest = parseMobileManifest(text);
  const from = manifest.framework ?? null;
  if (from !== null && compareVersions(version, from) < 0) throw older(from, version);
  if (!dryRun && from !== version) {
    await writeText(path, setTomlValue(text, "venule", "version", quoted(version)));
    await lockPackages(options);
  }
  const replaced = existsSync(join(root, REPLACED)) ? (await filesOf(join(root, REPLACED))) : [];
  return { ok: true, command: "upgrade", project: manifest.app.name, from, to: version, dry_run: dryRun, moved: [], removed: [], settings: [], replaced, set_aside: [] };
}
