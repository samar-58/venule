/**
 * An app is a folder with `src/`, `assets/` and `venule.toml`, and what it needs beyond those is here: `build/venule/` in it
 * gets the whole project that Blood, Xcode's tools and Android's work on, from the app's files, the framework this CLI came
 * with, and a few lines that start the app. Every command works there, and says what it finds about the app's own files.
 *
 * An app of the older kind has all of that in its folder, and is worked on as it is. `venule upgrade` moves it over.
 */
import { existsSync, readFileSync } from "node:fs";
import { chmod, constants, copyFile, mkdir, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { frameworkFiles, nowAt, packageIdentifier, SOURCES } from "./framework.ts";
import { bloodItems, bloodPackageList, isClassic, parseBloodPackage, parseMobileManifest, stripBloodComments } from "./manifest.ts";
import { workspacePackages } from "./packages.ts";
import { readText } from "./sys.ts";

/** Where the whole project is put together. */
export const STAGE = "build/venule";
/** Files in here are used in place of the framework's own, by the same path. For apps that changed some. */
export const REPLACED = "framework";
/** Lock files that a build may write for the app. */
const LOCKS = ["libraries.lock"];
/** Where the app is on Firebase, which Android pushes need. */
export const FIREBASE = "google-services.json";

export class ProjectError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "ProjectError";
  }
}

export interface Project {
  /** The app's folder. */
  readonly home: string;
  /** The whole project. The same folder in an app of the older kind. */
  readonly root: string;
  /** Takes in what changed in the app. */
  sync(): Promise<void>;
  /** Hands the app the lock files a build wrote. */
  finish(): Promise<void>;
  /** The same text about the app's own files, instead of what was made from them. */
  explain(text: string): string;
}

/** An app that has the framework in its folder, or the framework's own repository. */
export function classicProject(root: string): Project {
  return { home: root, root, sync: async () => {}, finish: async () => {}, explain: (text) => text };
}

/** Where the app starts: the type that is one, its messages, and the line it is on. */
interface Start {
  readonly file: string;
  readonly line: number;
  readonly state: string;
  readonly message: string;
  /** Written with `venule.App`, and not as `ui.App` and `venule.MobileApp`. */
  readonly simple: boolean;
}

/** What one Blood file says about where the app starts. */
export function findStart(file: string, source: string): Start | null {
  const code = stripBloodComments(source);
  const found = /^impl\s+venule\.(App|MobileApp)<\s*([\w.]+)\s*>\s+for\s+([\w.]+)/m.exec(code);
  if (found === null) return null;
  const [, trait, message, state] = found as unknown as [string, string, string, string];
  const space = [...code.slice(0, found.index).matchAll(/^namespace\s+([\w.]+)/gm)].at(-1)?.[1];
  const full = (name: string) => (space === undefined || name.includes(".") ? name : `${space}.${name}`);
  const declared = new RegExp(`^(?:pub )?struct ${state.split(".").at(-1)}\\b`, "m").exec(code);
  const line = code.slice(0, declared?.index ?? found.index).split("\n").length;
  return { file, line, state: full(state), message: full(message), simple: trait === "App" };
}

/** Tests are built on a Mac, where there is nothing for these to call. */
const ANDROID = '@target(os: "linux")\n';

/** The lines that start the app, and the C functions each phone calls. */
function startingFiles(id: string, { state, message, simple }: Start, hasMain: boolean): Array<readonly [string, string]> {
  const app = simple ? `venule.Simple<${state}, ${message}>` : state;
  const types = `${app}, ${message}`;
  const first = simple ? `venule.Simple.open<${state}, ${message}>(saved, ${state} {})` : `${state}.open(saved)`;
  const exports = (phone: string, on: string, more = "") => `namespace apps.${id}

${on}@export("blood_${phone}_open")
pub fn ${phone}_open(saved: [u8]) -> u64 { app_open(saved) }

${on}@export("blood_${phone}_close")
pub fn ${phone}_close(handle: u64) -> bool { app_close(handle) }

${on}@export("blood_${phone}_event")
pub fn ${phone}_event(
    handle: u64, kind: u32, mods: u32, a: i32, b: i32, now_ns: u64, reduce_motion: bool, text: [u8],
) -> u32 {
    provide { ui.WindowHost, venule.PhoneHost, venule.NativeRequests } {
        app_event(handle, ui.engine.HostEvent { kind, mods, a, b, t_ns: now_ns }, reduce_motion, text)
    }
}

${on}@export("blood_${phone}_snapshot")
pub fn ${phone}_snapshot(handle: u64, mut out: [u8]) -> u64 { app_snapshot(handle, mut out) }
${more}`;
  return [
    ["venule_start.blood", `/// Made by the build. It starts the app in ${state}.
namespace apps.${id}

pub fn app_open(saved: [u8]) -> u64 { venule.open_app<${types}>(${first}) }

pub fn app_close(handle: u64) -> bool { venule.close_app<${types}>(handle) }

pub fn app_event(handle: u64, ev: ui.engine.HostEvent, reduce_motion: bool, text: [u8]) -> u32 needs { ui.WindowHost, venule.Requests } {
    venule.step_app<${types}>(handle, ev, reduce_motion, text)
}

pub fn app_snapshot(handle: u64, mut out: [u8]) -> u64 { venule.save_app<${types}>(handle, mut out) }

pub fn app_set_insets(handle: u64, left: i32, top: i32, right: i32, bottom: i32) -> bool {
    venule.inset_app<${types}>(handle, left, top, right, bottom)
}
${hasMain ? "" : "\npub fn main() -> u8 { 0u8 }\n"}`],
    ["ios.blood", exports("ios", "")],
    ["android.blood", exports("android", ANDROID, `
${ANDROID}@export("blood_android_set_insets")
pub fn android_set_insets(handle: u64, left: i32, top: i32, right: i32, bottom: i32) -> bool {
    app_set_insets(handle, left, top, right, bottom)
}

/// NativeActivity's loader entrypoint is exported by Blood so the compiler keeps the C host object symbol in the final
/// cdylib's dynamic symbol table. \`saved_state\` is NULL on a fresh launch, which Blood only takes in an \`Option\`.
priv extern service AndroidNativeHost {
    priv fn on_create(
        activity: std.ffi.MutPtr<u8>, saved_state: Option<std.ffi.MutPtr<u8>>, saved_state_size: std.ffi.CSize,
    ) = "blood_android_native_activity_on_create"
}

${ANDROID}@export("ANativeActivity_onCreate")
pub fn android_native_activity_on_create(
    activity: std.ffi.MutPtr<u8>, saved_state: Option<std.ffi.MutPtr<u8>>, saved_state_size: std.ffi.CSize,
) needs { AndroidNativeHost } {
    AndroidNativeHost.on_create(activity, saved_state, saved_state_size)
}
`)],
  ];
}

/** Adds what the app's own package.blood asks for to the framework's. Only apps with packages of Blood code have one. */
export function mergePackages(framework: string, app: string): string {
  let merged = framework;
  for (const list of ["deps", "test_deps", "grants"]) {
    const wanted = bloodPackageList(app, list);
    if (wanted === null) continue;
    const ours = bloodPackageList(framework, list) ?? "";
    const named = new Set([...ours.matchAll(/\bname\s*:\s*"([^"]+)"/g)].map((match) => match[1]!));
    const extra = bloodItems(wanted).filter((item) => list !== "deps" || !named.has(/\bname\s*:\s*"([^"]+)"/.exec(item)?.[1] ?? ""));
    if (extra.length === 0) continue;
    const lines = extra.map((item) => `        ${item}\n`).join("");
    merged = ours === ""
      ? merged.replace(/\}\s*$/, `    ${list}: [\n${lines}    ]\n}\n`)
      : merged.replace(/^( {4}deps: \[\n[\s\S]*?)( {4}\]\n)/m, `$1${lines}$2`);
  }
  return merged;
}

type Source = { readonly content: Buffer } | { readonly from: string };

/** Every file under `folder`, by its path in there. */
async function filesUnder(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile() && entry.name !== ".DS_Store").map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1));
}

/** Puts one file in place, unless it is there already. */
async function place(target: string, source: Source): Promise<void> {
  const old = await stat(target).catch(() => null);
  if ("content" in source) {
    if (old?.isFile() && old.size === source.content.length && source.content.equals(await readFile(target))) return;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, source.content);
    return;
  }
  const { size, mtime, mtimeMs } = await stat(source.from);
  if (old?.isFile() && old.size === size && Math.abs(old.mtimeMs - mtimeMs) < 1) return;
  await mkdir(dirname(target), { recursive: true });
  // On a Mac this takes no room, however large a picture or a video is.
  await copyFile(source.from, target, constants.COPYFILE_FICLONE);
  await chmod(target, 0o644);
  await utimes(target, mtime, mtime);
}

const escaped = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Opens an app's folder and puts its project together. `version` is this CLI's. */
export async function openProject(home: string, toolRoot: string, version: string): Promise<Project> {
  const manifestText = await readText(join(home, "venule.toml"));
  const manifest = parseMobileManifest(manifestText);
  if (manifest.framework !== undefined && manifest.framework !== version) {
    throw new ProjectError("E_VERSION", `This app is written for Venule ${manifest.framework}, and this is ${version}. ` +
      `\`venule upgrade\` moves it, and \`npx venule@${manifest.framework}\` works on it as it is.`);
  }
  const { name } = manifest.app;
  const id = packageIdentifier(name);
  const root = join(home, STAGE);
  const own = `${SOURCES}/${id}`;
  const framework = await frameworkFiles(toolRoot, name);
  let start: Start | null = null;

  const sync = async (): Promise<void> => {
    const files = new Map<string, Source>(framework.map(({ path, content }) => [path, { content: Buffer.from(content) }]));
    const take = async (folder: string, to: string) => {
      for (const path of await filesUnder(join(home, folder))) files.set(join(to, path), { from: join(home, folder, path) });
    };

    const sources = (await filesUnder(join(home, "src"))).filter((path) => path.endsWith(".blood")).sort((a, b) => Number(b === "main.blood") - Number(a === "main.blood"));
    if (!sources.includes("main.blood")) throw new ProjectError("E_NO_MAIN", "This app has no src/main.blood, which is where it starts.");
    let hasMain = false;
    start = null;
    for (const path of sources) {
      const source = await readText(join(home, "src", path));
      if (!path.endsWith("_tests.blood")) start ??= findStart(`src/${path}`, source);
      hasMain ||= new RegExp(`^namespace\\s+apps\\.${id}\\s*$`, "m").test(source) && /^pub fn main\(/m.test(source);
    }
    if (start === null) {
      throw new ProjectError("E_NO_APP", "Nothing in src/ says what the app is. It needs an `impl venule.App<Msg> for State { .. }`, as `venule guide` shows.");
    }
    for (const [path, content] of startingFiles(id, start, hasMain)) files.set(`${own}/${path}`, { content: Buffer.from(content) });
    await take("src", own); // An app that writes its own ios.blood or android.blood has it used.
    await take("libraries", `${SOURCES}/libraries`);
    await take("native", "native");
    await take("assets", "assets");
    if (existsSync(join(home, FIREBASE))) files.set(FIREBASE, { from: join(home, FIREBASE) });

    // What never differs between apps is left out of venule.toml. It goes last, so that lines keep their numbers.
    const toml = await readText(join(home, "venule.toml"));
    files.set("venule.toml", { content: Buffer.from(`${toml}\n[app]\nentry = "${own}/main.blood"\n`) });
    for (const path of LOCKS) if (existsSync(join(home, path))) files.set(path, { from: join(home, path) });
    if (existsSync(join(home, "package.blood"))) {
      const ours = framework.find(({ path }) => path === "package.blood")!.content;
      const packages = await readText(join(home, "package.blood"));
      files.set("package.blood", { content: Buffer.from(mergePackages(ours, packages)) });
      if (existsSync(join(home, "package.lock"))) files.set("package.lock", { from: join(home, "package.lock") });
      if (existsSync(join(home, "workspace.blood"))) {
        const workspace = await readText(join(home, "workspace.blood"));
        const compiler = parseBloodPackage(ours).toolchain;
        files.set("workspace.blood", { content: Buffer.from(workspace.replace(/^(?!\s*\/\/)(.*?\btoolchain\s*:\s*)"[^"]*"/m, `$1"${compiler}"`)) });
        for (const folder of await workspacePackages(home)) await take(folder, folder);
        // Blood wants the compiler's version in one place, and in a workspace that is workspace.blood.
        files.set("package.blood", { content: Buffer.from(mergePackages(ours, packages).replace(/^\s*toolchain:.*\n/m, "")) });
      }
    }
    const now = nowAt(framework.map(({ path }) => path));
    for (const path of await filesUnder(join(home, REPLACED))) files.set(now(path), { from: join(home, REPLACED, path) });

    // What the app or the framework no longer has goes. build/ and .blood/ hold what builds left for the next one.
    for (const path of await filesUnder(root)) {
      if (!/^(build|\.blood)\//.test(path) && !/\/\.blood\//.test(path) && !files.has(path)) await rm(join(root, path));
    }
    await Promise.all([...files].map(([path, source]) => place(join(root, path), source)));
    await chmod(join(root, "ios/build.sh"), 0o755);
  };

  await sync();
  const places = [...new Set([root, await realpath(root)])].map(escaped).join("|");
  const inside = new RegExp(`(?:${places})/`, "g");
  // Android's build has its own copy of the sources, in src/ instead of framework/.
  // Not in the middle of a longer path, such as that of an app that is itself in a folder called framework.
  const made = `(?<![\\w./-])(?:${SOURCES}|src)/${id}/(?:venule_start|ios|android)\\.blood`;
  const moved = new RegExp(`(?<![\\w./-])(?:${SOURCES}|src)/(?:${id}|(libraries))/`, "g");

  return {
    home,
    root,
    sync,
    async finish() {
      for (const path of LOCKS) {
        const [written, known] = await Promise.all([join(root, path), join(home, path)].map((file) => readFile(file).catch(() => null)));
        if (written && !(known && written.equals(known))) await writeFile(join(home, path), written);
      }
    },
    explain(text) {
      const plain = text.replace(inside, "");
      const at = start === null ? "src/main.blood" : `${start.file}:${start.line}`;
      const generated = (file: string) => !existsSync(join(home, "src", basename(file)));
      return plain
        // Lines nobody wrote aren't shown, and what is wrong with them is said of the state they start the app with.
        .replace(new RegExp(`[ \\t]*--> (${made})(?::\\d+)*\\n(?:[ \\t]*\\d*[ \\t]*(?:\\||\\.\\.\\.).*(?:\\n|$))*`, "g"), (all, file: string) => (generated(file) ? `  --> ${at}\n` : all))
        .replace(new RegExp(`(${made})(?::\\d+)*(?: \\(expr \\d+\\))?`, "g"), (all, file: string) => (generated(file) ? at : all))
        .replace(/missing_struct_field: (\w+) \([\w.]*app_open\)/g, (_all, field: string) => `every field of the state needs a default, and \`${field}\` has none, such as \`${field}: u64 = 0\``)
        .replace(/ \(expr \d+\)/g, "")
        .replace(moved, (_all, libraries?: string) => (libraries === undefined ? "src/" : "libraries/"));
    },
  };
}

/** Whether the folder is an app that `openProject` puts together. */
export function isAppFolder(home: string): boolean {
  try {
    return !isClassic(readFileSync(join(home, "venule.toml"), "utf8"));
  } catch {
    return false;
  }
}
