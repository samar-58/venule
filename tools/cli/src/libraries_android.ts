/**
 * Puts native libraries and the app's own Java into an Android build, without Gradle. Google's tools do the
 * parts with rules of their own: the manifest merger from the SDK's command-line tools, aapt2, and D8, R8 and
 * L8 from build-tools. An app without any of this never gets here.
 */
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type AndroidSdkProbe, runTool, type StagedAndroidApp } from "./android.ts";
import { aarPermissions, manifestPermissions } from "./declare_native.ts";
import {
  cached, cacheFolder, eachOf, firstDownload, type LibrarySettings, loadLibraries, readLock, writeLock,
} from "./libraries.ts";
import { CENTRAL, fetchUrl, type Fetch, GOOGLE, type MavenArtifact, resolveMaven, sha256Of } from "./maven.ts";
import { type Picked, writeLeftOutJava } from "./modules.ts";
import { readText, run, which, writeText } from "./sys.ts";

export interface AndroidLibraries {
  /** The app with the libraries' manifests merged into its own, and their resources and assets under it. */
  readonly staged: StagedAndroidApp;
  /**
   * Compiles all Java, the host's included, into `stage` after the resources are linked. Returns the files
   * there that belong in the app besides classes.dex.
   */
  compile(stage: string): Promise<readonly string[]>;
  /** For the build's result. */
  readonly names: readonly string[];
  /** Where `compile` puts R8's mapping, which gives crash reports their line numbers back. Null when nothing is shrunk. */
  readonly mapping: string | null;
  /** What the libraries ask the phone for that the app itself doesn't. */
  readonly permissions: readonly string[];
}

export interface AndroidLibraryOptions {
  readonly root: string;
  readonly sdk: AndroidSdkProbe;
  readonly minSdk: number;
  readonly abis: readonly string[];
  readonly outDir: string;
  /** The app as branding.ts prepared it. */
  readonly staged: StagedAndroidApp;
  readonly release: boolean;
  readonly modules: Picked;
}

/** One library, unpacked. Paths are null when it has no such part. */
interface Layer {
  readonly name: string;
  readonly folder: string | null;
  readonly manifest: string | null;
  readonly resources: string | null;
  /** R.txt, which lists the resources its code uses. */
  readonly symbols: string | null;
  readonly assets: string | null;
  /** Holds a folder of .so files for each processor. */
  readonly natives: string | null;
  readonly jars: readonly string[];
  readonly rules: readonly string[];
}

const DESUGARING = { name: "com.android.tools:desugar_jdk_libs", version: "2.1.5" } as const;

async function must(command: string[], cwd?: string): Promise<void> {
  const error = await runTool(command, process.env, cwd);
  if (error !== null) throw new Error(error);
}

function javaTool(name: "java" | "javac"): string {
  const home = process.env.JAVA_HOME;
  const found = (home ? which(join(home, "bin", name)) : null) ?? which(name);
  if (found === null) throw new Error("Android libraries need a JDK (17 or newer). Install one or set JAVA_HOME.");
  return found;
}

// ---- Fetching -------------------------------------------------------------------------------------

async function lockArtifacts(wanted: readonly string[], repositories: readonly string[], get: Fetch): Promise<MavenArtifact[]> {
  const needs = wanted.map((item) => {
    const [group, artifact, version] = item.split(":") as [string, string, string];
    return { name: `${group}:${artifact}`, version };
  });
  const found = await resolveMaven(needs, repositories, get);
  return eachOf(found, async ({ name, version, url, licenses }) => {
    const sha256 = await firstDownload(url, get);
    const permissions = await aarPermissions(await cached(url, sha256, get));
    return { name, version, url, sha256, licenses, ...(permissions.length > 0 ? { permissions } : {}) };
  });
}

const sameList = (a: readonly string[], b: readonly string[] | undefined): boolean => b !== undefined && a.join("\n") === b.join("\n");

/** What libraries.lock says, after working it out again if the settings changed. */
export async function lockAndroid(root: string, settings: LibrarySettings, get: Fetch = fetchUrl): Promise<readonly MavenArtifact[]> {
  const { maven, repositories } = settings.android;
  const asked = [...maven, ...repositories];
  const { android } = await readLock(root);
  if (sameList(asked, android?.asked)) return android!.libraries;
  if (maven.length === 0) {
    if (android !== undefined) await writeLock(root, { android: undefined });
    return [];
  }
  console.error(`Working out what ${maven.join(", ")} ${maven.length === 1 ? "needs" : "need"}`);
  const libraries = await lockArtifacts(maven, [GOOGLE, CENTRAL, ...repositories], get);
  await writeLock(root, { android: { asked, libraries } });
  return libraries;
}

async function lockDesugaring(root: string): Promise<{ readonly library: string; readonly configuration: string }> {
  const { android } = await readLock(root);
  let locked = android?.desugaring;
  if (locked === undefined) {
    locked = await lockArtifacts([`${DESUGARING.name}:${DESUGARING.version}`], [GOOGLE, CENTRAL], fetchUrl);
    await writeLock(root, { android: { asked: [], libraries: [], ...android, desugaring: locked } });
  }
  const files = new Map(await eachOf(locked, async (item) => [item.name, await cached(item.url, item.sha256)] as const));
  return { library: files.get(DESUGARING.name)!, configuration: files.get(`${DESUGARING.name}_configuration`)! };
}

// ---- Unpacking ------------------------------------------------------------------------------------

async function filesIn(folder: string, pattern: RegExp): Promise<string[]> {
  if (!existsSync(folder)) return [];
  return (await readdir(folder, { recursive: true })).filter((name) => pattern.test(name)).sort().map((name) => join(folder, name));
}

const orNull = (path: string): string | null => (existsSync(path) ? path : null);

async function unpack(name: string, file: string): Promise<Layer> {
  if (file.endsWith(".jar")) {
    return { name, folder: null, manifest: null, resources: null, symbols: null, assets: null, natives: null, jars: [file], rules: [] };
  }
  const folder = join(cacheFolder(), "aar", sha256Of(await readFile(file)));
  if (!existsSync(folder)) {
    const partial = `${folder}.${process.pid}.part`;
    await mkdir(partial, { recursive: true });
    await must(["unzip", "-q", "-o", file, "-d", partial]);
    await rename(partial, folder).catch(async (error: unknown) => {
      if (!existsSync(folder)) throw error;
      await rm(partial, { recursive: true, force: true }); // Another build was first.
    });
  }
  return {
    name,
    folder,
    manifest: orNull(join(folder, "AndroidManifest.xml")),
    resources: (await filesIn(join(folder, "res"), /\.\w+$/)).length > 0 ? join(folder, "res") : null,
    symbols: orNull(join(folder, "R.txt")),
    assets: orNull(join(folder, "assets")),
    natives: orNull(join(folder, "jni")),
    jars: [...(orNull(join(folder, "classes.jar")) ? [join(folder, "classes.jar")] : []), ...(await filesIn(join(folder, "libs"), /\.jar$/))],
    rules: orNull(join(folder, "proguard.txt")) ? [join(folder, "proguard.txt")] : [],
  };
}

/**
 * Adds what the merger wants to know, and nobody should have to write down: whose manifest it is, and for which
 * Android. Without that it takes it for one from Android 1, and asks for the phone's state and storage on its behalf.
 */
export function completeManifest(source: string, name: string, minSdk: number): string {
  const open = /<manifest\b[^>]*?(\/?)>/.exec(source);
  if (open === null) return source;
  let tag = open[0];
  if (!/\bpackage=/.test(tag)) tag = tag.replace("<manifest", `<manifest package="dev.venule.${name}"`);
  if (!/<uses-sdk\b/.test(source)) {
    if (!tag.includes("xmlns:android=")) tag = tag.replace("<manifest", '<manifest xmlns:android="http://schemas.android.com/apk/res/android"');
    const sdk = `<uses-sdk android:minSdkVersion="${minSdk}" android:targetSdkVersion="${minSdk}" />`;
    tag = open[1] ? `${tag.replace(/\/>$/, ">")}${sdk}</manifest>` : `${tag}${sdk}`;
  }
  return source.replace(open[0], () => tag);
}

/** The app's own native/android, or the android folder of a Venule library. */
async function ownLayer(name: string, folder: string, minSdk: number, outDir: string): Promise<Layer> {
  let manifest = orNull(join(folder, "AndroidManifest.xml"));
  if (manifest !== null) {
    const source = await readText(manifest);
    manifest = join(outDir, "manifests", `${name}.xml`);
    await writeText(manifest, completeManifest(source, name, minSdk));
  }
  return {
    name, folder, manifest,
    resources: orNull(join(folder, "res")), symbols: null, assets: orNull(join(folder, "assets")), natives: orNull(join(folder, "jni")),
    jars: [], rules: orNull(join(folder, "rules.pro")) ? [join(folder, "rules.pro")] : [],
  };
}

async function metadata(layer: Layer): Promise<ReadonlyMap<string, string>> {
  const path = layer.folder === null ? null : orNull(join(layer.folder, "META-INF/com/android/build/gradle/aar-metadata.properties"));
  if (path === null) return new Map();
  return new Map((await readText(path)).split(/\r?\n/).filter((line) => line.includes("=")).map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()] as const;
  }));
}

/** What Google's Gradle plugin reads from google-services.json for one app, as placeholders. Empty if it isn't in there. */
export function firebaseValues(text: string, applicationId: string): Record<string, string> {
  const services = JSON.parse(text) as {
    readonly project_info?: { readonly project_id?: string };
    readonly client?: ReadonlyArray<{
      readonly client_info?: { readonly mobilesdk_app_id?: string; readonly android_client_info?: { readonly package_name?: string } };
      readonly api_key?: ReadonlyArray<{ readonly current_key?: string }>;
    }>;
  };
  const client = services.client?.find((one) => one.client_info?.android_client_info?.package_name === applicationId);
  if (client === undefined) return {};
  const values = { firebase_app_id: client.client_info?.mobilesdk_app_id, firebase_api_key: client.api_key?.[0]?.current_key, firebase_project_id: services.project_info?.project_id };
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""));
}

// ---- Manifests ------------------------------------------------------------------------------------

/**
 * Merging has some forty rules, with markers that libraries use to replace and remove each other's entries.
 * Every one matters to somebody, so this runs the merger that Gradle and Android Studio use.
 */
async function mergeManifests(options: AndroidLibraryOptions, layers: readonly Layer[], placeholders: Readonly<Record<string, string>>): Promise<string> {
  const manifests = layers.map((layer) => layer.manifest).filter((path) => path !== null);
  const { manifestPath } = options.staged;
  if (manifests.length === 0) return manifestPath;
  const tools = join(options.sdk.root ?? "", "cmdline-tools");
  const versions = existsSync(tools) ? (await readdir(tools)).sort().reverse() : [];
  const home = versions.map((version) => join(tools, version, "lib")).find((lib) => existsSync(join(lib, "build-system/tools.manifest-merger.jar")));
  if (home === undefined) {
    throw new Error("Android libraries need the SDK's command-line tools, which hold Google's manifest merger. Install them in Android Studio: Settings, Android SDK, SDK Tools.");
  }
  const jars = (await filesIn(home, /\.jar$/)).filter((path) => !path.endsWith("-classpath.jar"));
  const applicationId = /<manifest\b[^>]*\bpackage="([^"]+)"/.exec(await readText(manifestPath))?.[1] ?? "";
  const services = join(options.root, "google-services.json");
  const firebase = existsSync(services) ? firebaseValues(await readText(services), applicationId) : {};
  const merged = join(options.outDir, "AndroidManifest-merged.xml");
  await rm(merged, { force: true });
  await must([
    javaTool("java"), "-cp", jars.join(":"), "com.android.manifmerger.Merger", "--main", manifestPath,
    "--libs", manifests.join(":"), // The first wins.
    "--remove-tools-declarations", "--out", merged,
    ...Object.entries({ applicationId, ...firebase, ...placeholders }).flatMap(([name, value]) => ["--placeholder", `${name}=${value}`]),
  ]);
  const missing = /\$\{(\w+)\}/.exec(await readText(merged))?.[1];
  if (missing !== undefined) {
    const file = missing.startsWith("firebase_") ? `Put a google-services.json that has ${applicationId} in it beside venule.toml, or add` : "Add";
    throw new Error(`A library's manifest needs a value for ${missing}. ${file} ${missing} = "..." to [libraries.android.placeholders] in venule.toml.`);
  }
  return merged;
}

// ---- Resources ------------------------------------------------------------------------------------

/** `int string app_name 0x7f020000` and `int[] styleable Bar { 0x7f010000 }`, by type and name. */
export function parseSymbols(text: string): Map<string, string> {
  const symbols = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^(int|int\[\]) (\w+) (\S+) (.+)$/.exec(line.trim());
    if (match) symbols.set(`${match[1]} ${match[2]} ${match[3]!.replaceAll(".", "_")}`, match[4]!);
  }
  return symbols;
}

/** The R class a library's code reads resource ids from. A resource that was overridden away gets 0, as Gradle does. */
export function renderR(packageName: string, wanted: Iterable<string>, ids: ReadonlyMap<string, string>): string {
  const types = new Map<string, string[]>();
  for (const symbol of wanted) {
    const [kind, type, name] = symbol.split(" ") as [string, string, string];
    const value = ids.get(symbol) ?? (kind === "int[]" ? "{}" : "0");
    const fields = types.get(type) ?? [];
    fields.push(`        public static final ${kind} ${name} = ${value};`);
    types.set(type, fields);
  }
  const classes = [...types].map(([type, fields]) => `    public static final class ${type} {\n${fields.join("\n")}\n    }`);
  return `package ${packageName};\n\npublic final class R {\n${classes.join("\n")}\n}\n`;
}

// ---- Code -----------------------------------------------------------------------------------------

/** Kept in every release build. The rest comes from the libraries themselves, and from aapt2 for the manifest. */
const RULES = `# Venule finds services by name, and its C code calls these.
-keep class dev.venule.** { *; }
# Names stay, so that a crash report can be read.
-dontobfuscate
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,Exceptions,SourceFile,LineNumberTable
# What Android itself looks for by name, as in the rules every Gradle build starts from.
-keepclasseswithmembernames,includedescriptorclasses class * { native <methods>; }
-keepclassmembers enum * { public static **[] values(); public static ** valueOf(java.lang.String); }
-keepclassmembers class * implements android.os.Parcelable { public static final ** CREATOR; }
-keepclassmembers class **.R$* { public static <fields>; }
-keep class androidx.annotation.Keep
-keep @androidx.annotation.Keep class * { *; }
-keepclasseswithmembers class * { @androidx.annotation.Keep <methods>; }
-keepclasseswithmembers class * { @androidx.annotation.Keep <fields>; }
-keepclasseswithmembers class * { @androidx.annotation.Keep <init>(...); }
-dontwarn androidx.**
`;

/** Files in jars that only matter to build tools, or belong to the jar itself. */
const NOT_SHIPPED = /\.(class|kotlin_metadata)$|\/$|^META-INF\/(MANIFEST\.MF|INDEX\.LIST|[^/]+\.(SF|DSA|RSA|EC)|(LICENSE|NOTICE|DEPENDENCIES|AL2\.0|LGPL2\.1)[^/]*|(maven|proguard|com\.android\.tools|versions)\/.*)$|^(LICENSE|NOTICE)[^/]*$/i;

async function jarEntries(jar: string): Promise<string[]> {
  const { stdout, exitCode } = await run(["unzip", "-Z1", jar]);
  return exitCode === 0 ? stdout.split("\n").filter(Boolean) : []; // An empty jar isn't an error.
}

/** Shrinking rules inside a jar. Newer jars also have rules for particular versions of R8. */
export function embeddedRules(entries: readonly string[], r8: string): string[] {
  const [major = 0, minor = 0] = r8.split(".").map(Number);
  const [version, limit] = [major * 1000 + minor, (text: string) => { const [a = 0, b = 0] = text.split(".").map(Number); return a * 1000 + b; }];
  const targeted = entries.filter((entry) => {
    const range = /^META-INF\/com\.android\.tools\/r8(?:-from-([\d.]+?))?(?:-upto-([\d.]+?))?\/.+[^/]$/.exec(entry);
    return range !== null && (range[1] === undefined || version >= limit(range[1])) && (range[2] === undefined || version < limit(range[2]));
  });
  return targeted.length > 0 ? targeted : entries.filter((entry) => /^META-INF\/proguard\/.+[^/]$/.test(entry));
}

/** Everything in the jars that isn't code: into `folder`, native libraries included. Returns the paths there. */
async function unpackJarFiles(jars: readonly string[], abis: readonly string[], folder: string): Promise<string[]> {
  const services = new Map<string, Set<string>>();
  const taken = new Set<string>();
  for (const jar of jars) {
    const wanted = (await jarEntries(jar)).filter((entry) => {
      const abi = /^lib\/([^/]+)\/[^/]+\.so$/.exec(entry)?.[1];
      return abi === undefined ? !NOT_SHIPPED.test(entry) : abis.includes(abi);
    });
    // Several jars may offer the same service, and all of them count. Of other files the first one does.
    for (const entry of wanted.filter((name) => name.startsWith("META-INF/services/"))) {
      const { stdout } = await run(["unzip", "-p", jar, entry]);
      const lines = services.get(entry) ?? new Set<string>();
      for (const line of stdout.split("\n")) if (line.trim() !== "") lines.add(line.trim());
      services.set(entry, lines);
    }
    const plain = wanted.filter((name) => !name.startsWith("META-INF/services/") && !taken.has(name));
    if (plain.length === 0) continue;
    for (const name of plain) taken.add(name);
    // unzip reads names as patterns.
    await must(["unzip", "-q", "-o", jar, ...plain.map((name) => name.replaceAll(/[[\]*?\\]/g, "\\$&")), "-d", folder]);
  }
  for (const [entry, lines] of services) await writeText(join(folder, entry), `${[...lines].join("\n")}\n`);
  return [...taken, ...services.keys()].sort();
}

async function copyNatives(layers: readonly Layer[], abis: readonly string[], stage: string): Promise<string[]> {
  const from = new Map<string, { readonly layer: string; readonly sha256: string }>();
  for (const layer of layers) {
    if (layer.natives === null) continue;
    const offered = (await readdir(layer.natives)).filter((name) => !name.startsWith("."));
    for (const abi of abis) {
      const folder = join(layer.natives, abi);
      const names = existsSync(folder) ? (await readdir(folder)).filter((name) => name.endsWith(".so")) : [];
      if (names.length === 0 && offered.length > 0) throw new Error(`${layer.name} has no native code for ${abi}, only for ${offered.join(", ")}`);
      for (const name of names) {
        const file = `lib/${abi}/${name}`;
        const sha256 = sha256Of(await readFile(join(folder, name)));
        const known = from.get(file);
        if (known !== undefined && known.sha256 !== sha256) throw new Error(`${known.layer} and ${layer.name} both have a different ${name}`);
        from.set(file, { layer: layer.name, sha256 });
        await mkdir(join(stage, "lib", abi), { recursive: true });
        await cp(join(folder, name), join(stage, file), { force: true });
      }
    }
  }
  return [...from.keys()];
}

const dexOrder = (name: string): number => Number(/^classes(\d*)\.dex$/.exec(name)?.[1] || 1);

async function dexFiles(folder: string): Promise<string[]> {
  return (await readdir(folder)).filter((name) => /^classes\d*\.dex$/.test(name)).sort((a, b) => dexOrder(a) - dexOrder(b)).map((name) => join(folder, name));
}

async function emptyFolder(path: string): Promise<string> {
  await rm(path, { recursive: true, force: true });
  await mkdir(path, { recursive: true });
  return path;
}

// ---- Putting it together --------------------------------------------------------------------------

function licenseText(libraries: readonly MavenArtifact[]): string {
  return libraries.map(({ name, version, licenses }) => `${name} ${version}\n${(licenses.length > 0 ? licenses : ["No licence stated"]).map((line) => `  ${line}`).join("\n")}\n`).join("\n");
}

export async function prepareAndroidLibraries(options: AndroidLibraryOptions): Promise<AndroidLibraries | null> {
  const settings = await loadLibraries(options.root);
  if (settings === null) return null;
  const own = settings.folders.map(({ name, path }) => ({ name, path: join(path, "android") })).filter(({ path }) => existsSync(path));
  const { files, maven, placeholders } = settings.android;
  if (own.length + files.length + maven.length === 0) return null;

  const { root, sdk, minSdk, abis, release } = options;
  const outDir = join(options.outDir, "libraries");
  const { aapt2, androidJar, d8 } = sdk;
  if (!aapt2 || !androidJar || !d8) throw new Error("Android libraries need an Android platform, and aapt2 and d8 from build-tools.");
  const r8Jar = join(dirname(d8), "lib/d8.jar");
  await mkdir(outDir, { recursive: true });

  const locked = await lockAndroid(root, settings);
  const downloads = await eachOf(locked, async (item) => ({ name: `${item.name}:${item.version}`, file: await cached(item.url, item.sha256) }));
  const outside = await eachOf([...downloads, ...files.map((file) => ({ name: basename(file), file }))], ({ name, file }) => unpack(name, file));
  // The app first, then its libraries, then theirs: whoever is nearer to the app wins.
  const layers = [...(await eachOf(own, ({ name, path }) => ownLayer(name, path, minSdk, outDir))), ...outside.reverse()];

  let desugared = false;
  for (const layer of layers) {
    const about = await metadata(layer);
    const needs = Number(about.get("minCompileSdk") ?? 0);
    if (sdk.platformApi !== null && needs > sdk.platformApi) {
      throw new Error(`${layer.name} needs Android platform ${needs}, and the newest installed is ${sdk.platformApi}. Install it in Android Studio's SDK manager.`);
    }
    desugared ||= about.get("coreLibraryDesugaringEnabled") === "true";
  }

  const manifestPath = await mergeManifests({ ...options, outDir }, layers, placeholders);

  const [before, after] = await Promise.all([options.staged.manifestPath, manifestPath].map(readText));
  const already = new Set(manifestPermissions(before!).asks);
  const applicationId = /<manifest\b[^>]*\bpackage="([^"]+)"/.exec(before!)?.[1];
  // Those named after the app only keep other apps out.
  const permissions = manifestPermissions(after!).asks.filter((name) => !already.has(name) && !name.startsWith(`${applicationId}.`));

  const compileResources = async (folder: string, output: string): Promise<string> => {
    await must([aapt2, "compile", "--legacy", "--dir", folder, "-o", output]);
    return output;
  };
  const layered: string[] = [];
  for (const [index, layer] of [...layers].reverse().entries()) {
    if (layer.resources === null) continue;
    if (layer.jars.length === 0 && layer.symbols === null) {
      layered.push(await compileResources(layer.resources, join(outDir, `res-${index}.zip`)));
      continue;
    }
    // A downloaded library never changes, so its resources are compiled once for all apps.
    const output = join(layer.folder!, `res-${sdk.buildToolsVersion}.zip`);
    if (!existsSync(output)) {
      const partial = join(layer.folder!, `res-${process.pid}.zip`);
      await rename(await compileResources(layer.resources, partial), output);
    }
    layered.push(output);
  }
  // Later ones win, so the app's resources go in again on top.
  if (layered.length > 0) layered.push(await compileResources(options.staged.resDir, join(outDir, "res-app.zip")));

  const notices = join(outDir, "assets");
  if (locked.length > 0) await writeText(join(notices, "library-licenses.txt"), licenseText(locked));
  else await rm(notices, { recursive: true, force: true });
  const symbolsPath = join(outDir, "R.txt");
  const keptByResources = join(outDir, "resources.pro");
  const linkArgs = [
    "--auto-add-overlay", ...layered.flatMap((path) => ["-R", path]),
    ...[...layers.map((layer) => layer.assets), orNull(notices)].filter((path) => path !== null).flatMap((path) => ["-A", path]),
    "--output-text-symbols", symbolsPath, "--proguard", keptByResources,
  ];

  const mapping = release ? join(outDir, "mapping.txt") : null;
  const libraryJars = layers.flatMap((layer) => layer.jars);

  const renderSymbols = async (folder: string): Promise<string[]> => {
    const ids = parseSymbols(existsSync(symbolsPath) ? await readText(symbolsPath) : "");
    const wanted = new Map<string, Set<string>>();
    for (const layer of layers) {
      if (layer.symbols === null || layer.manifest === null) continue;
      const names = parseSymbols(await readText(layer.symbols));
      const packageName = /<manifest\b[^>]*\bpackage="([^"]+)"/.exec(await readText(layer.manifest))?.[1];
      if (names.size === 0 || packageName === undefined) continue;
      wanted.set(packageName, new Set([...(wanted.get(packageName) ?? []), ...names.keys()]));
    }
    // One R for everything written for this app, whatever its application ID.
    if (layers.some((layer) => layer.jars.length === 0 && layer.resources !== null)) wanted.set("dev.venule", new Set(ids.keys()));
    return Promise.all([...wanted].map(async ([packageName, names]) => {
      const path = join(folder, ...packageName.split("."), "R.java");
      await writeText(path, renderR(packageName, names, ids));
      return path;
    }));
  };

  const compile = async (stage: string): Promise<readonly string[]> => {
    const [javaFolder, classes] = [await emptyFolder(join(outDir, "java")), await emptyFolder(join(outDir, "classes"))];
    const sources = [
      ...(await filesIn(join(root, "hosts/android/java"), /\.java$/)),
      ...(await Promise.all(own.map(({ path }) => filesIn(path, /\.java$/)))).flat(),
      ...options.modules.included.flatMap((module) => module.java),
      await writeLeftOutJava(join(javaFolder, "dev/venule/LeftOut.java"), options.modules.leftOut),
      ...(await renderSymbols(javaFolder)),
    ];
    await must([
      javaTool("javac"), "-nowarn", "--release", "11", "-encoding", "UTF-8", "-cp", [androidJar, ...libraryJars].join(":"), "-d", classes, ...sources,
    ]);
    const compiled = await filesIn(classes, /\.class$/);

    const desugaring = desugared ? await lockDesugaring(root) : null;
    let desugarArgs: string[] = [];
    if (desugaring !== null) {
      const folder = await emptyFolder(join(outDir, "desugaring"));
      await must(["unzip", "-q", "-o", desugaring.configuration, "META-INF/desugar/*", "-d", folder]);
      desugarArgs = ["--desugared-lib", (await filesIn(folder, /desugar\.json$/))[0]!];
    }
    const tool = (name: string) => [javaTool("java"), "-Xmx2g", "-cp", r8Jar, `com.android.tools.r8.${name}`];
    const common = ["--release", "--min-api", String(minSdk), "--lib", androidJar, ...desugarArgs];

    // Downloaded code is the same in every build until libraries.lock changes.
    const key = sha256Of(new TextEncoder().encode([
      await Promise.all(libraryJars.map(async (jar) => sha256Of(await readFile(jar)))), sdk.buildToolsVersion, minSdk, abis, desugared,
    ].join("\n"))).slice(0, 16);
    const kept = join(outDir, "code");
    if (!existsSync(join(kept, key))) {
      const partial = await emptyFolder(join(kept, "part"));
      for (const name of ["files", "dex", "runtime"]) await mkdir(join(partial, name));
      await unpackJarFiles(libraryJars, abis, join(partial, "files"));
      if (!release && libraryJars.length > 0) await must([...tool("D8"), ...common, "--output", join(partial, "dex"), ...libraryJars]);
      if (desugaring !== null) await must([...tool("L8"), ...common, "--output", join(partial, "runtime"), desugaring.library, desugaring.configuration]);
      for (const old of await readdir(kept)) if (old !== "part") await rm(join(kept, old), { recursive: true, force: true });
      await rename(partial, join(kept, key));
    }
    const library = (name: string) => join(kept, key, name);

    const dex = await emptyFolder(join(outDir, "dex"));
    if (release) {
      const base = join(outDir, "venule.pro");
      await writeText(base, RULES);
      const version = /D8 (\S+?)[\s-]/.exec((await run([...tool("D8"), "--version"])).stdout)?.[1] ?? "0";
      const embedded = await emptyFolder(join(outDir, "rules"));
      for (const [index, jar] of libraryJars.entries()) {
        for (const [part, entry] of embeddedRules(await jarEntries(jar), version).entries()) {
          await writeText(join(embedded, `${index}-${part}.pro`), (await run(["unzip", "-p", jar, entry])).stdout);
        }
      }
      const rules = [base, keptByResources, ...layers.flatMap((layer) => layer.rules), ...(await filesIn(embedded, /\.pro$/))].filter((path) => existsSync(path));
      await must([
        ...tool("R8"), ...common, "--pg-compat", ...rules.flatMap((path) => ["--pg-conf", path]), "--pg-map-output", mapping!, "--output", dex, ...compiled, ...libraryJars,
      ]).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(/Missing class/.test(message) ? `${message}\nIf the library works without these, add -dontwarn rules for them to native/android/rules.pro.` : message);
      });
    } else {
      await must([...tool("D8"), ...common, ...libraryJars.flatMap((jar) => ["--classpath", jar]), "--output", dex, ...compiled]);
    }

    await mkdir(stage, { recursive: true });
    const code = [...(await dexFiles(dex)), ...(release ? [] : await dexFiles(library("dex"))), ...(await dexFiles(library("runtime")))];
    const out: string[] = [];
    for (const [index, path] of code.entries()) {
      const name = index === 0 ? "classes.dex" : `classes${index + 1}.dex`;
      await cp(path, join(stage, name), { force: true });
      if (index > 0) out.push(name);
    }
    const plain = (await readdir(library("files"), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(library("files").length + 1)).sort();
    await cp(library("files"), stage, { recursive: true, force: true });
    return [...new Set([...out, ...plain, ...(await copyNatives(layers, abis, stage))])];
  };

  return { staged: { ...options.staged, manifestPath, linkArgs }, compile, names: layers.map(({ name }) => name), mapping, permissions };
}

/** Puts what `compile` returned where an app bundle keeps it. */
export async function addToBundle(stage: string, base: string, files: readonly string[]): Promise<void> {
  for (const file of files) {
    const target = /^classes\d+\.dex$/.test(file) ? join("dex", file) : /^lib\//.test(file) ? file : join("root", file);
    await mkdir(dirname(join(base, target)), { recursive: true });
    await cp(join(stage, file), join(base, target), { force: true });
  }
}
