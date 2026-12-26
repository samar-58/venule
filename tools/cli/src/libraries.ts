/**
 * Code from outside Blood: Maven libraries, Swift packages, XCFrameworks, the app's own Java, Swift and
 * Objective-C, and Venule libraries, which hold a Blood side and its native parts in one folder.
 * This reads what an app asks for and keeps `libraries.lock`. libraries_android.ts and libraries_ios.ts build it.
 */
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { type MobileManifest, parseBloodPackage, parseMobileManifest, parseToml, type TomlScalar, type TomlTable } from "./manifest.ts";
import { fetchUrl, type Fetch, type MavenArtifact, sha256Of } from "./maven.ts";
import { type LibraryInfo, readLibraryInfo } from "./library_info.ts";
import { isAppFolder } from "./project.ts";
import { type Env, isFile, readJson, readText, run, writeText } from "./sys.ts";

export const LOCK = "libraries.lock";
/** The app's own native code: native/android and native/ios. */
export const NATIVE = "native";
/** Describes a Venule library, at the top of its folder. */
export const LIBRARY = "library.toml";

export interface SwiftPackage {
  readonly url: string;
  readonly version: string;
  readonly products: readonly string[];
}

export interface XcFramework {
  readonly name: string;
  /** A URL with `checksum`, or a full path. */
  readonly source: string;
  readonly checksum?: string;
}

/** A folder with native code: the app's own, or a Venule library's. */
export interface NativeFolder {
  /** Letters, digits and underscores. The app's own is `app`. */
  readonly name: string;
  readonly path: string;
}

export interface LibrarySettings {
  /** The app's own first, whose files win over the libraries'. */
  readonly folders: readonly NativeFolder[];
  readonly android: {
    /** `group:artifact:version` */
    readonly maven: readonly string[];
    /** Looked in after Google's and Maven Central. */
    readonly repositories: readonly string[];
    /** Full paths of .aar and .jar files. */
    readonly files: readonly string[];
    /** Values for `${name}` in the libraries' manifests. */
    readonly placeholders: Readonly<Record<string, string>>;
  };
  readonly ios: {
    readonly packages: readonly SwiftPackage[];
    readonly frameworks: readonly XcFramework[];
    readonly linkerFlags: readonly string[];
    /** What the app has to be signed for. The app's own values win. */
    readonly entitlements: Readonly<Record<string, TomlScalar>>;
  };
}

/** Where a Venule library came from, and what it held then. */
export interface AddedLibrary {
  readonly from: string;
  readonly commit?: string;
  readonly sha256: string;
}

/** An exact revision, as Swift's own Package.resolved writes it. */
export interface SwiftPin {
  readonly identity: string;
  readonly kind: string;
  readonly location: string;
  readonly state: { readonly revision: string; readonly version?: string; readonly branch?: string };
}

/** `libraries.lock`. `asked` is what the rest was worked out from, so a changed setting is noticed. */
export interface LibraryLock {
  readonly added?: Readonly<Record<string, AddedLibrary>>;
  readonly android?: {
    readonly asked: readonly string[];
    readonly libraries: readonly MavenArtifact[];
    /** Java's newer classes for older phones, when a library asks for them. */
    readonly desugaring?: readonly MavenArtifact[];
  };
  readonly ios?: { readonly asked: readonly string[]; readonly packages: readonly SwiftPin[] };
}

export async function readLock(root: string): Promise<LibraryLock> {
  const path = join(root, LOCK);
  return (await isFile(path)) ? ((await readJson(path)) as LibraryLock) : {};
}

/** Replaces some parts of the lock. An undefined part is taken out. */
export async function writeLock(root: string, change: { readonly [K in keyof LibraryLock]?: LibraryLock[K] | undefined }): Promise<void> {
  const { added, android, ios } = { ...(await readLock(root)), ...change };
  const lock = { ...(added && Object.keys(added).length > 0 ? { added } : {}), ...(android ? { android } : {}), ...(ios ? { ios } : {}) };
  await writeText(join(root, LOCK), `${JSON.stringify(lock, null, 2)}\n`);
}

// ---- Settings -------------------------------------------------------------------------------------

/** Where Venule libraries live. The whole project has them in its Blood sources, so that the compiler sees their Blood side. */
export async function librariesFolder(root: string): Promise<string> {
  if (isAppFolder(root)) return join(root, "libraries");
  const { src } = parseBloodPackage(await readText(join(root, "package.blood")));
  return join(root, src ?? ".", "libraries");
}

/** The app's own native folder and those of its Venule libraries, whichever there are. */
export async function nativeFolders(root: string): Promise<NativeFolder[]> {
  const own = existsSync(join(root, NATIVE)) ? [{ name: "app", path: join(root, NATIVE) }] : [];
  const added = existsSync(join(root, "package.blood")) ? await librariesFolder(root) : null;
  if (added === null || !existsSync(added)) return own;
  const names = (await readdir(added, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  // Without a library.toml it is only Blood code.
  return [...own, ...names.filter((name) => existsSync(join(added, name, LIBRARY))).map((name) => ({ name: identifier(name), path: join(added, name) }))];
}

const COORDINATES = /^[\w.-]+:[\w.-]+:(?!latest\.)[\w.-]+(\+[\w.-]+)?(?<!\.)$/;

/** The `libraries` sections of one file. Paths in it are relative to `folder`. */
function readSections(table: TomlTable, folder: string, file: string): Omit<LibrarySettings, "folders"> {
  const fail = (message: string): never => { throw new Error(`${file}: ${message}`); };
  const section = (name: string, known: readonly string[]): Readonly<Record<string, TomlScalar>> => {
    const found = table[name] ?? {};
    const unknown = Object.keys(found).find((key) => !known.includes(key));
    if (unknown !== undefined) fail(`[${name}] has no setting called ${unknown}`);
    return found;
  };
  const list = (value: TomlScalar | undefined, name: string): readonly string[] =>
    value === undefined ? [] : Array.isArray(value) ? (value as readonly string[]) : fail(`${name} has to be a list`);
  const text = (value: TomlScalar | undefined, name: string): string =>
    typeof value === "string" && value !== "" ? value : fail(`${name} is missing`);

  const android = section("libraries.android", ["maven", "repositories", "files"]);
  const maven = list(android["maven"], "maven");
  for (const item of maven) {
    if (!COORDINATES.test(item)) fail(`${JSON.stringify(item)} in maven should be "group:artifact:version", with an exact version`);
  }
  const files = list(android["files"], "files").map((path) => join(folder, path));
  for (const path of files) {
    if (!/\.(aar|jar)$/.test(path)) fail(`${basename(path)} in files is neither an .aar nor a .jar`);
    if (!existsSync(path)) fail(`${relative(folder, path)} doesn't exist`);
  }
  const placeholders = Object.fromEntries(
    Object.entries(table["libraries.android.placeholders"] ?? {}).map(([name, value]) => [name, String(value)]),
  );

  const ios = section("libraries.ios", ["linker_flags"]);
  // Quoted in the file, because TOML takes a plain dot for the way into a table.
  const entitlements = Object.fromEntries(Object.entries(table["libraries.ios.entitlements"] ?? {}).map(([name, value]) => [name.replace(/^"(.*)"$/, "$1"), value]));
  const packages: SwiftPackage[] = [];
  const frameworks: XcFramework[] = [];
  for (const name of Object.keys(table)) {
    if (!name.startsWith("libraries.")) continue;
    const library = /^libraries\.ios\.([\w-]+)$/.exec(name)?.[1];
    if (library === undefined || library === "entitlements") {
      if (!["libraries.android", "libraries.android.placeholders", "libraries.ios", "libraries.ios.entitlements"].includes(name)) fail(`[${name}] isn't a section Venule knows`);
      continue;
    }
    const settings = section(name, ["package", "version", "products", "xcframework", "checksum"]);
    if (settings["package"] !== undefined) {
      const version = text(settings["version"], `version in [${name}]`);
      if (!/^\d+\.\d+\.\d+([-+].+)?$/.test(version)) fail(`version in [${name}] has to be exact, such as "1.2.3"`);
      const products = list(settings["products"], `products in [${name}]`);
      packages.push({ url: text(settings["package"], "package"), version, products: products.length > 0 ? products : [library] });
      continue;
    }
    const source = text(settings["xcframework"], `package or xcframework in [${name}]`);
    if (/^https:/.test(source)) {
      frameworks.push({ name: library, source, checksum: text(settings["checksum"], `checksum in [${name}], the SHA-256 of the zip,`) });
    } else {
      const path = join(folder, source);
      if (!existsSync(path)) fail(`${source} doesn't exist`);
      frameworks.push({ name: library, source: path });
    }
  }
  return {
    android: { maven, repositories: list(android["repositories"], "repositories").map((url) => url.replace(/\/$/, "")), files, placeholders },
    ios: { packages, frameworks, linkerFlags: list(ios["linker_flags"], "linker_flags"), entitlements },
  };
}

const identifier = (name: string): string => name.replaceAll(/[^A-Za-z0-9]/g, "_");

/** Everything the app and its libraries ask for, or null for an app with nothing from outside. */
export async function loadLibraries(root: string): Promise<LibrarySettings | null> {
  const manifest = await readText(join(root, "venule.toml"));
  const table = parseToml(manifest);
  const folders = await nativeFolders(root);
  const infos: LibraryInfo[] = [];
  const parts = [readSections(table, root, "venule.toml")];
  for (const { path } of folders) {
    if (path === join(root, NATIVE)) continue;
    parts.push(readSections(parseToml(await readText(join(path, LIBRARY))), path, `${basename(path)}/${LIBRARY}`));
    infos.push(await readLibraryInfo(path, `${basename(path)}/${LIBRARY}`));
  }
  checkLibraries(parseMobileManifest(manifest), infos);

  const all = <T>(read: (part: Omit<LibrarySettings, "folders">) => readonly T[]): T[] => {
    const seen = new Map(parts.flatMap(read).map((item) => [JSON.stringify(item), item]));
    return [...seen.values()];
  };
  const settings: LibrarySettings = {
    folders,
    android: {
      maven: all((part) => part.android.maven),
      repositories: all((part) => part.android.repositories),
      files: all((part) => part.android.files),
      placeholders: Object.assign({}, ...parts.map((part) => part.android.placeholders).reverse()) as Record<string, string>,
    },
    ios: {
      packages: samePackages(all((part) => part.ios.packages)),
      frameworks: all((part) => part.ios.frameworks),
      linkerFlags: all((part) => part.ios.linkerFlags),
      entitlements: Object.assign({}, ...parts.map((part) => part.ios.entitlements).reverse()) as Record<string, TomlScalar>,
    },
  };
  const { android, ios } = settings;
  const nothing = folders.length + android.maven.length + android.files.length + ios.packages.length + ios.frameworks.length + ios.linkerFlags.length + Object.keys(ios.entitlements).length === 0;
  return nothing ? null : settings;
}

/** One entry for each Swift package, with every product somebody wants. */
function samePackages(packages: readonly SwiftPackage[]): SwiftPackage[] {
  const merged = new Map<string, SwiftPackage>();
  for (const item of packages) {
    const key = packageIdentity(item.url);
    const known = merged.get(key);
    if (known !== undefined && known.version !== item.version) {
      throw new Error(`The app and its libraries ask for ${key} ${known.version} and ${item.version}. They have to agree on one version.`);
    }
    merged.set(key, { ...item, products: [...new Set([...(known?.products ?? []), ...item.products])] });
  }
  return [...merged.values()];
}

/** What Swift calls a package: the last part of its address. */
export const packageIdentity = (url: string): string => basename(url).replace(/\.git$/, "").toLowerCase();

// ---- Downloads ------------------------------------------------------------------------------------

/** Everything downloaded for libraries, shared by all apps. `VENULE_CACHE` moves it; deleting it is safe. */
export function cacheFolder(env: Env = process.env): string {
  return env.VENULE_CACHE ? env.VENULE_CACHE : join(env.HOME ?? homedir(), ".cache/venule");
}

/** Puts the file in the cache under its checksum, which nothing else can then be stored as. */
async function store(bytes: Uint8Array, sha256: string, name: string): Promise<string> {
  const path = join(cacheFolder(), "files", sha256, name);
  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.${process.pid}.part`;
  await writeFile(partial, bytes);
  await rename(partial, path);
  return path;
}

/** The file with this checksum, downloaded unless it is here already. */
export async function cached(url: string, sha256: string, get: Fetch = fetchUrl): Promise<string> {
  const name = decodeURIComponent(basename(new URL(url).pathname));
  const path = join(cacheFolder(), "files", sha256, name);
  if (await isFile(path)) return path;
  const bytes = await get(url);
  if (bytes === null) throw new Error(`${url} is gone`);
  const actual = sha256Of(bytes);
  if (actual !== sha256) throw new Error(`${url} isn't the file that was agreed on. Its SHA-256 is ${actual}, not ${sha256}.`);
  return store(bytes, sha256, name);
}

/** Downloads a file for the first time and says what its checksum is. */
export async function firstDownload(url: string, get: Fetch = fetchUrl): Promise<string> {
  const bytes = await get(url);
  if (bytes === null) throw new Error(`${url} doesn't exist`);
  const sha256 = sha256Of(bytes);
  await store(bytes, sha256, decodeURIComponent(basename(new URL(url).pathname)));
  return sha256;
}

/** Runs `work` on every item, a few at a time. */
export async function eachOf<T, R>(items: readonly T[], work: (item: T) => Promise<R>, atOnce = 6): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, async () => {
    while (next < items.length) {
      const at = next;
      next += 1;
      results[at] = await work(items[at]!);
    }
  }));
  return results;
}

// ---- Adding a Venule library ----------------------------------------------------------------------

export interface AddResult {
  readonly ok: true;
  readonly command: "add";
  readonly library: string;
  readonly version: string;
  readonly path: string;
  readonly files: readonly string[];
  /** Those it needs, which went in with it. */
  readonly also: readonly { readonly library: string; readonly why: string }[];
}

interface Origin {
  readonly url: string;
  readonly ref: string;
  readonly folder: string;
}

/** `github:owner/repo@v1.0.0`, `github:owner/repo/folder@v1.0.0` or `https://host/repo.git@v1.0.0`. Null for a folder. */
export function parseOrigin(from: string): Origin | null {
  if (!/^(github:|https:\/\/)/.test(from)) return null;
  const at = from.lastIndexOf("@");
  const ref = at < 0 ? "" : from.slice(at + 1);
  if (!/^\w[\w./+-]*$/.test(ref)) throw new Error(`Say which version to add, such as ${at < 0 ? from : from.slice(0, at)}@v1.0.0`);
  const place = from.slice(0, at);
  if (!place.startsWith("github:")) return { url: place, ref, folder: "" };
  const [owner, repository, ...folder] = place.slice("github:".length).split("/");
  if (!owner || !repository || folder.includes("..")) throw new Error(`${place} should be github:owner/repository`);
  return { url: `https://github.com/${owner}/${repository}`, ref, folder: folder.join("/") };
}

/** A library's files, without tests, examples and what building it left behind. */
async function libraryFiles(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => relative(folder, join(entry.parentPath, entry.name)))
    .filter((path) => !/(^|\/)(\.git|\.blood|build|node_modules)\/|^examples?\/|_tests\.blood$|(^|\/)\.DS_Store$/.test(path)).sort();
}

async function hashFiles(folder: string, files: readonly string[]): Promise<string> {
  const lines = await Promise.all(files.map(async (path) => `${sha256Of(await readFile(join(folder, path)))} ${path}`));
  return sha256Of(new TextEncoder().encode(lines.join("\n")));
}

async function git(folder: string, ...args: string[]): Promise<string> {
  const { stdout, stderr, exitCode } = await run(["git", "-C", folder, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (exitCode !== 0) throw new Error(stderr.trim() || `git ${args[0]} failed`);
  return stdout.trim();
}

/**
 * Copies a Venule library into the app, in place of an older version of it that nobody edited. `ours` holds the ones
 * that come with Venule, which go by their name alone.
 */
export async function addLibrary(root: string, from: string, ours?: string): Promise<AddResult> {
  const origin = parseOrigin(from);
  const named = ours !== undefined && /^\w+$/.test(from) && !existsSync(resolve(root, from)) && existsSync(join(ours, from)) ? join(ours, from) : from;
  const temporary = await mkdtemp(join(tmpdir(), "venule-add-"));
  try {
    let folder = origin === null ? resolve(root, named) : join(temporary, origin.folder);
    let commit: string | undefined;
    if (origin !== null) {
      await git(temporary, "init", "-q");
      await git(temporary, "fetch", "-q", "--depth", "1", origin.url, origin.ref);
      await git(temporary, "checkout", "-q", "FETCH_HEAD");
      commit = await git(temporary, "rev-parse", "HEAD");
      folder = join(temporary, origin.folder);
    }
    if (!(await isFile(join(folder, LIBRARY)))) throw new Error(`${from} has no ${LIBRARY}, so it isn't a Venule library`);
    const destination = await librariesFolder(root);
    const { added: locked = {} } = await readLock(root);

    // What it needs goes in with it. Nothing is written before all of them are known to fit.
    const planned = new Map<string, Planned>();
    const plan = async (source: string, origin: Pick<AddedLibrary, "from" | "commit">, why: string): Promise<LibraryInfo> => {
      const info = await readLibraryInfo(source, `${basename(source)}/${LIBRARY}`);
      const { name, version } = info;
      if (version === null) throw new Error(`${LIBRARY} needs a [library] version`);
      readSections(parseToml(await readText(join(source, LIBRARY))), source, LIBRARY); // Refuses settings that wouldn't build.
      planned.set(name, { info, version, source, origin, why, files: await libraryFiles(source) });
      for (const need of info.needs) {
        if (planned.has(need) || existsSync(join(destination, need, LIBRARY))) continue;
        if (ours !== undefined && existsSync(join(ours, "../modules", need))) continue; // Comes with Venule, and builds find it.
        if (ours === undefined || !existsSync(join(ours, need, LIBRARY))) throw new Error(`${name} needs a library called ${need}. Add that first.`);
        await plan(join(ours, need), { from: need }, `needed by ${name}`);
      }
      return info;
    };
    const { name } = await plan(folder, { from, ...(commit === undefined ? {} : { commit }) }, "asked for");
    const others = (await readdir(destination, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory() && !planned.has(entry.name) && existsSync(join(destination, entry.name, LIBRARY)));
    checkLibraries(parseMobileManifest(await readText(join(root, "venule.toml"))), [
      ...(await Promise.all(others.map((entry) => readLibraryInfo(join(destination, entry.name), `${entry.name}/${LIBRARY}`)))),
      ...[...planned.values()].map(({ info }) => info),
    ]);
    for (const library of planned.keys()) {
      const target = join(destination, library);
      if (!existsSync(target)) continue;
      const known = locked[library];
      if (known === undefined) throw new Error(`${relative(root, target)} is already there, and venule add didn't make it`);
      if ((await hashFiles(target, await libraryFiles(target))) !== known.sha256) {
        throw new Error(`${relative(root, target)} has been edited. Move your changes somewhere else, delete the folder and add it again.`);
      }
    }

    const records: Record<string, AddedLibrary> = { ...locked };
    for (const [library, { source, origin, files }] of planned) {
      const target = join(destination, library);
      await rm(target, { recursive: true, force: true });
      for (const path of files) {
        await mkdir(dirname(join(target, path)), { recursive: true });
        await cp(join(source, path), join(target, path));
      }
      records[library] = { ...origin, sha256: await hashFiles(target, files) };
    }
    const present = await readdir(destination);
    const kept = Object.entries(records).filter(([library]) => present.includes(library)).sort(([a], [b]) => (a < b ? -1 : 1));
    await writeLock(root, { added: Object.fromEntries(kept) });
    const { version, files } = planned.get(name)!;
    const also = [...planned].filter(([library]) => library !== name).map(([library, { why }]) => ({ library, why }));
    return { ok: true, command: "add", library: name, version, path: relative(root, join(destination, name)), files, also };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

interface Planned {
  readonly info: LibraryInfo;
  readonly version: string;
  readonly source: string;
  readonly origin: Pick<AddedLibrary, "from" | "commit">;
  readonly why: string;
  readonly files: readonly string[];
}

/** Whether version `a` comes after `b`. */
function isNewer(a: string, b: string): boolean {
  const [left, right] = [a.split(".").map(Number), b.split(".").map(Number)];
  const at = left.findIndex((part, i) => part !== (right[i] ?? 0));
  return at >= 0 && left[at]! > (right[at] ?? 0);
}

/** Refuses libraries that the app is too old for, or that can't be in one app. */
function checkLibraries({ framework, targets: { ios, android } }: MobileManifest, libraries: readonly LibraryInfo[]): void {
  const answers = new Map<string, string>();
  for (const { name, services, minimumVenule, minimumIos, minimumApi } of libraries) {
    for (const service of services) {
      const other = answers.get(service);
      if (other !== undefined) throw new Error(`${other} and ${name} both answer ${service}, so an app can only have one of them.`);
      answers.set(service, name);
    }
    if (minimumVenule !== null && framework !== undefined && isNewer(minimumVenule, framework)) {
      throw new Error(`${name} needs Venule ${minimumVenule}, and this app is on ${framework}. \`npx venule@latest upgrade\` moves it.`);
    }
    if (minimumIos !== null && isNewer(minimumIos, ios.minimumOs)) {
      throw new Error(`${name} needs iOS ${minimumIos}, and this app runs from ${ios.minimumOs}. Set minimum_os = "${minimumIos}" under [targets.ios] in venule.toml.`);
    }
    if (minimumApi !== null && minimumApi > android.minimumApi) {
      throw new Error(`${name} needs Android API ${minimumApi}, and this app runs from ${android.minimumApi}. Set minimum_api = ${minimumApi} under [targets.android] in venule.toml.`);
    }
  }
}

export function addText({ library, version, path, also }: AddResult): string {
  const others = also.map(({ library: other, why }) => `Added ${other} too, ${why}.\n`).join("");
  return `Added ${library} ${version} in ${path}. Commit it with your app, along with ${LOCK}.\n${others}Its native parts go in with the next venule build, or when venule dev starts again.`;
}

export const LIBRARIES_GUIDE = `# Libraries from outside

Everything here ends in a service that Blood calls with \`phone.ask(phone.raw.send("name.method", args, body), .Done)\`, and
whose answer is then in \`phone.reply\`, like that of the built-in ones.

## Your own native code
    native/android/Scanner.java     package dev.venule.services; public final class Scanner { public static void read(Call call) {..} }
    native/ios/Scanner.swift        import Venule; a class that follows PhoneServices and calls service("scanner.read") { call in .. }
    native/ios/Scanner.m            #import "PhoneServices.h"; PhoneRegister(@"scanner.read", ..) in a constructor
Beside them, when needed: native/android/AndroidManifest.xml, res/, assets/, jni/arm64-v8a/ and rules.pro (for release builds),
and native/ios/Info.plist (merged into the app's), resources/ (copied into the app) and extensions/Name/ (an app extension:
Objective-C and its Info.plist, signed with the profile in VENULE_IOS_EXTENSION_PROFILE). Java reads its resources from dev.venule.R.

## Other people's
    [libraries.android]
    maven = ["androidx.browser:browser:1.8.0"]      # with everything they depend on
    repositories = ["https://jitpack.io"]           # after Google's and Maven Central
    files = ["native/android/vendor.aar"]

    [libraries.android.placeholders]                # what a library's manifest writes as \${name}
    appAuthRedirectScheme = "com.example.todo"

    [libraries.ios.ZIPFoundation]
    package = "https://github.com/weichsel/ZIPFoundation"
    version = "0.9.20"
    products = ["ZIPFoundation"]                    # the section's name when left out

    [libraries.ios.Vendor]
    xcframework = "https://example.com/Vendor.xcframework.zip"   # or a path
    checksum = "the SHA-256 of the zip"

    [libraries.ios]
    linker_flags = ["-lsqlite3"]

    [libraries.ios.entitlements]                    # what the app is signed for, as Apple's lists have it
    "com.apple.developer.healthkit" = true
The first build downloads them and writes libraries.lock. Commit it: later builds use exactly those files, without a network.

## Packages of Blood code
    venule add csv
is all it takes, for one of Blood's own or one from git. The app then has a package.blood and a package.lock with just the
packages it added. For packages in the app's own folder, write a workspace.blood beside venule.toml:
    Workspace { toolchain: "0.0.23", members: [".", "packages/*"] }
Such packages can't use \`venule.\` names. Code that talks to the phone belongs in the app, or in a library like this:

## A library to share
A folder with library.toml, Blood files in a namespace of their own, and android/ and ios/ laid out like native/ above.
    [library]
    name = "qr"
    version = "1.0.0"
    services = ["qr"]               # the first part of what it answers, such as qr.make
    needs = ["push"]                # when needed: libraries it can't work without
    minimum_venule = "0.0.4"        # these three as well
    minimum_ios = "18.0"
    minimum_api = 30
library.toml takes the same [libraries..] sections. Add one with
    venule add github:owner/repository@v1.0.0
    venule add push                                 # Venule's own: push, purchases, map. How to use them is in their .blood file.
which copies it into libraries/ in the app. To remove it, delete that folder.
Its functions take the phone. With \`qr.make(mut phone: venule.Phone, text: str) -> u32\`, an app calls
    let _ = phone.ask(qr.make(mut phone.raw, "hello"), .Made)    // and gets .Made, with the answer in phone.reply
Venule's own libraries under \`needs\` go in with it. Others have to be there first.

## What it asks people for
Permissions and reasons in native/ count like those in venule.toml, and so does what its code uses: a build stops when that
isn't declared. Android libraries bring permissions of their own. The build and \`venule doctor --store\` list them, and
libraries.lock says which library each is from. To turn one away, put this in native/android/AndroidManifest.xml:
    <uses-permission android:name="android.permission.CAMERA" tools:node="remove" />
with xmlns:tools="http://schemas.android.com/tools" on its <manifest>.

The licences of Maven libraries and Swift packages end up in the app as assets/library-licenses.txt.
Release builds with Android libraries are shrunk by R8 with the rules the libraries bring.
`;
