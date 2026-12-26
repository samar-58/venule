import { chmod, cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { zip } from "./archive.ts";
import { coreFolder } from "./framework.ts";
import { parseBloodPackage, parseMobileManifest } from "./manifest.ts";
import { findModules, type Picked, writeLeftOutJava } from "./modules.ts";
import { appToolchain, copyWorkspace, packageCache, packageLists } from "./packages.ts";
import { type Env, readJson, readText, run, which, writeText } from "./sys.ts";

export interface AndroidHostConfig {
  readonly applicationId: string;
  readonly libName: string;
  readonly minSdk: number;
  readonly targetSdk: number;
  readonly abis: readonly string[];
  readonly bloodTarget: string;
  readonly hasCode: boolean;
  readonly activityClass: string;
  readonly renderer: string;
  readonly abiHeader: string;
  readonly exports: readonly string[];
  readonly nativeHostSources: readonly string[];
  readonly nativeHostLibs: readonly string[];
}

export interface LockedBloodDep {
  readonly name: string;
  readonly commit: string;
  readonly hash: string;
  readonly path: string;
}

export interface AndroidSdkProbe {
  readonly available: boolean;
  readonly root: string | null;
  readonly platformApi: number | null;
  readonly androidJar: string | null;
  readonly buildToolsVersion: string | null;
  readonly aapt2: string | null;
  readonly d8: string | null;
  readonly zipalign: string | null;
  readonly apksigner: string | null;
  readonly adb: string | null;
}

export interface AndroidNdkProbe {
  readonly available: boolean;
  readonly root: string | null;
  readonly source: "BLOOD_CC" | "ANDROID_NDK_HOME" | "ANDROID_NDK_ROOT" | "NDK_HOME" | "ANDROID_HOME" | null;
  readonly cc: string | null;
  readonly missing: readonly string[];
}

export interface AndroidToolchainProbe {
  readonly sdk: AndroidSdkProbe;
  readonly ndk: AndroidNdkProbe;
}

export interface AndroidHostValidation {
  readonly ok: boolean;
  readonly config: AndroidHostConfig;
  readonly errors: readonly string[];
}

export interface StagedAndroidPackage {
  readonly stageDir: string;
  readonly uiPackageDir: string;
  readonly uiHash: string;
  readonly manifestPath: string;
  readonly stagedSources: readonly string[];
}

/** What `aapt2 link` puts together: branding.ts makes the first two, and libraries_android.ts adds to them. */
export interface StagedAndroidApp {
  readonly resDir: string;
  readonly manifestPath: string;
  readonly linkArgs?: readonly string[];
}

export interface PackagedAndroidResources {
  readonly ok: boolean;
  readonly apkPath: string | null;
  readonly badging: string | null;
  readonly stderr: string | null;
}

/** Environment for the Android cdylib build: Blood invokes the NDK compiler directly. */
export function androidBuildEnv(
  ndkCc: string,
  env: Env = process.env,
): Env {
  return { ...env, BLOOD_CC: ndkCc };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function compareNumericVersions(a: string, b: string): number {
  const partsA = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const partsB = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const maxLen = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (partsB[i] ?? 0) - (partsA[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

/** hosts/android/host.json, with the names venule.toml gives the app instead. */
export async function loadAndroidHostConfig(root: string): Promise<AndroidHostConfig> {
  const config = await readHostConfig(root);
  const app = await readText(join(root, "venule.toml")).then(parseMobileManifest).catch(() => null);
  return {
    ...config,
    applicationId: app?.targets.android.applicationId ?? config.applicationId,
    targetSdk: app?.targets.android.targetApi ?? config.targetSdk,
  };
}

async function readHostConfig(root: string): Promise<AndroidHostConfig> {
  const raw = (await readJson(join(root, "hosts/android/host.json"))) as Partial<AndroidHostConfig>;
  if (
    typeof raw.applicationId !== "string" ||
    typeof raw.libName !== "string" ||
    typeof raw.minSdk !== "number" ||
    typeof raw.targetSdk !== "number" ||
    !Array.isArray(raw.abis) ||
    typeof raw.bloodTarget !== "string" ||
    typeof raw.hasCode !== "boolean" ||
    typeof raw.activityClass !== "string" ||
    typeof raw.renderer !== "string" ||
    typeof raw.abiHeader !== "string" ||
    !Array.isArray(raw.exports) ||
    !Array.isArray(raw.nativeHostSources) ||
    !Array.isArray(raw.nativeHostLibs)
  ) {
    throw new Error("Invalid hosts/android/host.json configuration");
  }
  return raw as AndroidHostConfig;
}

export function parseLockedBloodDeps(lockText: string): LockedBloodDep[] {
  const deps: LockedBloodDep[] = [];
  const blockPattern = /LockedDep\s*\{([\s\S]*?)\n\s*\}/g;
  for (const match of lockText.matchAll(blockPattern)) {
    const body = match[1] ?? "";
    const name = /name:\s*"([^"]+)"/.exec(body)?.[1];
    const commit = /commit:\s*"([^"]+)"/.exec(body)?.[1];
    const hash = /hash:\s*"blake3:([0-9a-f]{64})"/.exec(body)?.[1];
    const path = /path:\s*"([^"]+)"/.exec(body)?.[1];
    if (name && commit && hash && path) {
      deps.push({ name, commit, hash, path });
    }
  }
  return deps;
}

export async function validateAndroidHost(root: string): Promise<AndroidHostValidation> {
  const config = await readHostConfig(root);
  const errors: string[] = [];

  const [mobileToml, manifestXml, lockText, packageBlood] = await Promise.all([
    readText(join(root, "venule.toml")),
    readText(join(root, "hosts/android/AndroidManifest.xml")),
    readText(join(root, "package.lock")),
    readText(join(root, "package.blood")),
  ]);

  const mobile = parseMobileManifest(mobileToml);
  const pkg = parseBloodPackage(packageBlood);
  if (mobile.targets.android.minimumApi !== config.minSdk) {
    errors.push(`venule.toml minimum_api (${mobile.targets.android.minimumApi}) does not match host.json minSdk (${config.minSdk})`);
  }

  for (const abi of config.abis) {
    if (!mobile.targets.android.abi.includes(abi)) {
      errors.push(`venule.toml targets.android.abi is missing ${abi}`);
    }
  }

  if (!manifestXml.includes(`package="${config.applicationId}"`)) {
    errors.push(`AndroidManifest.xml package does not match ${config.applicationId}`);
  }
  if (!manifestXml.includes(`android:minSdkVersion="${config.minSdk}"`)) {
    errors.push(`AndroidManifest.xml minSdkVersion does not match ${config.minSdk}`);
  }
  if (!manifestXml.includes(`android:hasCode="${String(config.hasCode)}"`)) {
    errors.push(`AndroidManifest.xml hasCode does not match ${String(config.hasCode)}`);
  }
  if (!manifestXml.includes(`android:name="${config.activityClass}"`)) {
    errors.push(`AndroidManifest.xml activity does not reference ${config.activityClass}`);
  }
  if (manifestXml.includes("FileShareProvider") && !manifestXml.includes(`android:authorities="${config.applicationId}.files"`)) {
    errors.push(`AndroidManifest.xml FileShareProvider authority does not match ${config.applicationId}.files`);
  }
  if (!manifestXml.includes(`android:value="${config.libName}"`)) {
    errors.push(`AndroidManifest.xml android.app.lib_name does not match ${config.libName}`);
  }

  const locked = parseLockedBloodDeps(lockText);
  if (!locked.some((dep) => dep.name === "ui")) {
    errors.push("package.lock is missing locked ui dependency");
  }
  if (!locked.some((dep) => dep.name === "ui.android")) {
    errors.push("package.lock is missing locked ui.android dependency");
  }

  for (const symbol of config.exports) {
    if (!pkg.ffiSymbols.includes(symbol)) {
      errors.push(`package.blood ffi.symbols is missing required AndroidApp.h export ${symbol}`);
    }
  }

  return { ok: errors.length === 0, config: await loadAndroidHostConfig(root), errors };
}

/** Where Blood keeps the locked `ui` package, and the one inside it for Android, which has a folder of its own. */
export async function resolveLockedUiPackage(
  root: string,
  env: Env = process.env,
): Promise<{ readonly hash: string; readonly dir: string; readonly androidDir: string } | null> {
  const deps = parseLockedBloodDeps(await readText(join(root, "package.lock")));
  const hash = deps.find((dep) => dep.name === "ui")?.hash;
  const androidHash = deps.find((dep) => dep.name === "ui.android")?.hash;
  if (!hash || !androidHash) return null;

  const cache = packageCache(env);
  const [dir, androidDir] = [join(cache, hash), join(cache, androidHash)];
  const present = (await pathExists(join(dir, "ui_host_abi.h"))) && (await pathExists(join(androidDir, "AndroidApp.h")));
  return present ? { hash, dir, androidDir } : null;
}

async function probeNdkDirectory(
  ndkRoot: string,
  source: Exclude<AndroidNdkProbe["source"], null | "BLOOD_CC">,
  minSdk: number,
): Promise<AndroidNdkProbe> {
  const prebuiltDir = join(ndkRoot, "toolchains/llvm/prebuilt");
  const missing: string[] = [];
  if (!(await pathExists(prebuiltDir))) {
    return {
      available: false,
      root: ndkRoot,
      source,
      cc: null,
      missing: ["toolchains/llvm/prebuilt", "clang", "ld.lld", "sysroot/usr/include", `API ${minSdk} crtbegin_so.o`],
    };
  }

  const hostTags = (await readdir(prebuiltDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const hostTag = hostTags[0];
  if (!hostTag) {
    return {
      available: false,
      root: ndkRoot,
      source,
      cc: null,
      missing: ["llvm prebuilt host directory", "clang", "ld.lld", "sysroot/usr/include", `API ${minSdk} crtbegin_so.o`],
    };
  }

  const llvmRoot = join(prebuiltDir, hostTag);
  const cc = join(llvmRoot, "bin", `aarch64-linux-android${minSdk}-clang`);
  const lld = join(llvmRoot, "bin/ld.lld");
  const sysrootInclude = join(llvmRoot, "sysroot/usr/include");
  const crtBegin = join(llvmRoot, `sysroot/usr/lib/aarch64-linux-android/${minSdk}/crtbegin_so.o`);

  if (!(await pathExists(cc))) missing.push(`aarch64-linux-android${minSdk}-clang`);
  if (!(await pathExists(lld))) missing.push("ld.lld");
  if (!(await pathExists(sysrootInclude))) missing.push("sysroot/usr/include");
  if (!(await pathExists(crtBegin))) missing.push(`API ${minSdk} crtbegin_so.o`);

  return {
    available: missing.length === 0,
    root: ndkRoot,
    source,
    cc: missing.length === 0 ? cc : null,
    missing,
  };
}

export async function probeAndroidToolchain(
  minSdk: number,
  env: Env = process.env,
  platformApiFloor = minSdk,
): Promise<AndroidToolchainProbe> {
  const home = env.HOME ?? homedir();
  const sdkCandidates = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    join(home, "Library/Android/sdk"),
    join(home, "Android/Sdk"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);

  let sdkRoot: string | null = null;
  for (const candidate of sdkCandidates) {
    if (await pathExists(candidate)) {
      sdkRoot = candidate;
      break;
    }
  }

  let platformApi: number | null = null;
  let androidJar: string | null = null;
  let buildToolsVersion: string | null = null;
  let aapt2: string | null = null;
  let d8: string | null = null;
  let zipalign: string | null = null;
  let apksigner: string | null = null;
  let adb: string | null = null;

  if (sdkRoot) {
    const platformsDir = join(sdkRoot, "platforms");
    if (await pathExists(platformsDir)) {
      const apis = (await readdir(platformsDir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => /^android-(\d+)$/.exec(entry.name)?.[1])
        .filter((value): value is string => value !== undefined)
        .map((value) => Number.parseInt(value, 10))
        .filter((api) => api >= platformApiFloor)
        .sort((a, b) => b - a);
      for (const api of apis) {
        const jar = join(platformsDir, `android-${api}/android.jar`);
        if (await pathExists(jar)) {
          platformApi = api;
          androidJar = jar;
          break;
        }
      }
    }

    const buildToolsDir = join(sdkRoot, "build-tools");
    if (await pathExists(buildToolsDir)) {
      const versions = (await readdir(buildToolsDir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(compareNumericVersions);
      for (const version of versions) {
        const dir = join(buildToolsDir, version);
        const candidateAapt2 = join(dir, "aapt2");
        if (await pathExists(candidateAapt2)) {
          buildToolsVersion = version;
          aapt2 = candidateAapt2;
          const candidateD8 = join(dir, "d8");
          const candidateZipalign = join(dir, "zipalign");
          const candidateApksigner = join(dir, "apksigner");
          d8 = (await pathExists(candidateD8)) ? candidateD8 : null;
          zipalign = (await pathExists(candidateZipalign)) ? candidateZipalign : null;
          apksigner = (await pathExists(candidateApksigner)) ? candidateApksigner : null;
          break;
        }
      }
    }

    const candidateAdb = join(sdkRoot, "platform-tools/adb");
    adb = (await pathExists(candidateAdb)) ? candidateAdb : null;
  }

  const sdk: AndroidSdkProbe = {
    available: sdkRoot !== null && androidJar !== null && aapt2 !== null,
    root: sdkRoot,
    platformApi,
    androidJar,
    buildToolsVersion,
    aapt2,
    d8,
    zipalign,
    apksigner,
    adb,
  };

  if (env.BLOOD_CC && env.BLOOD_CC.length > 0) {
    const ccExists = await pathExists(env.BLOOD_CC);
    return {
      sdk,
      ndk: {
        available: ccExists,
        root: null,
        source: "BLOOD_CC",
        cc: ccExists ? env.BLOOD_CC : null,
        missing: ccExists ? [] : [`BLOOD_CC (${env.BLOOD_CC})`],
      },
    };
  }

  const envNdkSources: ReadonlyArray<readonly [Exclude<AndroidNdkProbe["source"], null | "BLOOD_CC" | "ANDROID_HOME">, string | undefined]> = [
    ["ANDROID_NDK_HOME", env.ANDROID_NDK_HOME],
    ["ANDROID_NDK_ROOT", env.ANDROID_NDK_ROOT],
    ["NDK_HOME", env.NDK_HOME],
  ];
  for (const [source, ndkPath] of envNdkSources) {
    if (ndkPath && ndkPath.length > 0 && (await pathExists(ndkPath))) {
      return { sdk, ndk: await probeNdkDirectory(ndkPath, source, minSdk) };
    }
  }

  if (sdkRoot) {
    const ndkBase = join(sdkRoot, "ndk");
    if (await pathExists(ndkBase)) {
      const versions = (await readdir(ndkBase, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(compareNumericVersions);
      if (versions[0]) {
        return { sdk, ndk: await probeNdkDirectory(join(ndkBase, versions[0]), "ANDROID_HOME", minSdk) };
      }
    }
  }

  return {
    sdk,
    ndk: {
      available: false,
      root: null,
      source: null,
      cc: null,
      missing: [
        `Android NDK (API ${minSdk}+)`,
        `aarch64-linux-android${minSdk}-clang`,
        "ld.lld",
        "sysroot/usr/include",
        `API ${minSdk} crtbegin_so.o`,
      ],
    },
  };
}

const HOST_HEADER_FILES = [
  "android/host/android_renderer.h",
  "android/host/font_assets.h",
  "android/host/image_store.h",
  "android/host/shaders_card_spv.h",
  "android/host/shaders_spv.h",
  "android/host/shaders_text_spv.h",
  "android/host/text_android.h",
  "android/host/text_atlas_android.h",
  "android/host/view_jni.inc",
  "android/host/vulkan_android.h",
  "android/host/vulkan_text_android.h",
] as const;

/** Venule's own C layer, staged beside the locked host. Every hosts/android file but this one. */
const HOST_ABI_CHECK = "abi_check.c";

async function appHostFiles(root: string): Promise<string[]> {
  const names = await readdir(join(root, "hosts/android"));
  return names.filter((name) => /\.[ch]$/.test(name) && name !== HOST_ABI_CHECK).sort();
}

/** Blood code shared by the iOS and Android entrypoints, inside the package source root. */

const ROOT_ABI_HEADERS = [
  "ui_host_abi.h",
  "ui_host_abi_gen.h",
  "ui_clips.h",
  "ui_icons.h",
  "mac/ui_types.h",
] as const;

export interface AndroidSigningKey {
  readonly kind: "debug" | "custom";
  readonly keystore: string;
  readonly alias?: string;
}

export const KEYSTORE_PASSWORD_ENV = "VENULE_ANDROID_KEYSTORE_PASSWORD";
export const KEY_PASSWORD_ENV = "VENULE_ANDROID_KEY_PASSWORD";

const DEBUG_KEY = { alias: "androiddebugkey", password: "android" } as const;

/** Takes the symbols out of a library, for the copy people download. Null when this NDK has no llvm-strip. */
export async function stripTool(ndkCc: string): Promise<string | null> {
  const tool = join(dirname(ndkCc), "llvm-strip");
  return (await pathExists(tool)) ? tool : null;
}

/** Runs a command and returns null, or what went wrong. */
export async function runTool(
  cmd: string[],
  env: Env = process.env,
  cwd?: string,
): Promise<string | null> {
  const { stdout, stderr, exitCode } = await run(cmd, { env, ...(cwd === undefined ? {} : { cwd }) });
  return exitCode === 0 ? null : stderr.trim() || stdout.trim() || `${cmd[0]} exited with ${exitCode}`;
}

/** The standard Android debug key, created on first use exactly as Android Studio does. */
export async function ensureDebugKey(env: Env = process.env): Promise<AndroidSigningKey> {
  const keystore = join(env.HOME ?? homedir(), ".android/debug.keystore");
  if (!(await pathExists(keystore))) {
    await mkdir(dirname(keystore), { recursive: true });
    const error = await runTool([
      "keytool", "-genkeypair", "-keystore", keystore, "-alias", DEBUG_KEY.alias,
      "-storepass", DEBUG_KEY.password, "-keypass", DEBUG_KEY.password,
      "-dname", "CN=Android Debug,O=Android,C=US", "-keyalg", "RSA", "-keysize", "2048", "-validity", "10950",
    ]);
    if (error !== null) throw new Error(`Could not create the Android debug keystore: ${error}`);
  }
  return { kind: "debug", keystore, alias: DEBUG_KEY.alias };
}

/** Signs `input` into `output` and verifies it. Custom passwords stay in the environment, never in argv. */
export async function signApk(
  apksigner: string,
  key: AndroidSigningKey,
  input: string,
  output: string,
  env: Env = process.env,
): Promise<void> {
  const passwords = key.kind === "debug"
    ? ["--ks-pass", `pass:${DEBUG_KEY.password}`, "--key-pass", `pass:${DEBUG_KEY.password}`]
    : ["--ks-pass", `env:${KEYSTORE_PASSWORD_ENV}`,
       ...(env[KEY_PASSWORD_ENV] ? ["--key-pass", `env:${KEY_PASSWORD_ENV}`] : [])];
  const error =
    (await runTool([
      apksigner, "sign", "--ks", key.keystore, ...(key.alias ? ["--ks-key-alias", key.alias] : []),
      ...passwords, "--out", output, input,
    ], env)) ?? (await runTool([apksigner, "verify", output], env));
  if (error !== null) {
    await rm(output, { force: true });
    throw new Error(error);
  }
}

async function bloodSources(directory: string): Promise<string[]> {
  const names = await readdir(directory, { recursive: true });
  return names.filter((name) => name.endsWith(".blood") && !name.endsWith("_tests.blood"));
}

/** Copies the app's Blood code into a stage, replacing what was there. Tests and iOS entrypoints stay out. */
export async function copyAndroidAppSources(
  root: string,
  stageDir: string,
): Promise<{ readonly entry: string; readonly toolchain: string }> {
  const pkg = parseBloodPackage(await readText(join(root, "package.blood")));
  const sourceRoot = pkg.src;
  const entry = pkg.entry;
  const app = /^apps\.(.+)\.main$/.exec(entry ?? "")?.[1]?.replaceAll(".", "/");
  if (!sourceRoot || !entry || !app) {
    throw new Error("package.blood must declare src and an apps.*.main entry for Android staging");
  }
  const appSources = (await bloodSources(join(root, sourceRoot, app))).filter((name) => name !== "ios.blood");
  for (const source of ["main.blood", "android.blood"]) {
    if (!appSources.includes(source)) throw new Error(`Blood app source is missing ${join(sourceRoot, app, source)}`);
  }
  const core = relative(sourceRoot, coreFolder(sourceRoot));
  const coreSources = await bloodSources(join(root, sourceRoot, core));

  await rm(join(stageDir, "src"), { recursive: true, force: true });
  const libraries = (await pathExists(join(root, sourceRoot, "libraries"))) ? await bloodSources(join(root, sourceRoot, "libraries")) : [];
  for (const [directory, sources] of [[app, appSources], [core, coreSources], ["libraries", libraries]] as const) {
    for (const source of sources) {
      await cp(join(root, sourceRoot, directory, source), join(stageDir, "src", directory, source));
    }
  }
  for (const path of (await findModules(root)).flatMap((module) => module.blood)) await cp(path, join(stageDir, "src", relative(join(root, sourceRoot), path)));
  await copyWorkspace(root, stageDir);
  return { entry, toolchain: (await appToolchain(root)) ?? "0.0.23" };
}

/** Compiles hosts/android/java and the picked modules into `outDir`/classes.dex. */
export async function compileAndroidJava(root: string, sdk: AndroidSdkProbe, minSdk: number, outDir: string, { included, leftOut }: Picked): Promise<void> {
  if (!sdk.androidJar || !sdk.d8) throw new Error("Compiling hosts/android/java needs an Android platform and d8 from build-tools.");
  const source = join(root, "hosts/android/java");
  const files = (await readdir(source, { recursive: true })).filter((name) => name.endsWith(".java")).sort();
  const classes = join(outDir, "java");
  const left = await writeLeftOutJava(join(outDir, "LeftOut.java"), leftOut);
  await rm(classes, { recursive: true, force: true });
  await mkdir(classes, { recursive: true });
  const javaHome = process.env.JAVA_HOME;
  const javac = javaHome && (await pathExists(join(javaHome, "bin/javac"))) ? join(javaHome, "bin/javac") : which("javac");
  if (javac === null) throw new Error("Android apps need a JDK (17 or newer) to compile hosts/android/java. Install one or set JAVA_HOME.");
  const error =
    (await runTool([
      javac, "-nowarn", "--release", "11", "-encoding", "UTF-8", "-cp", sdk.androidJar, "-d", classes,
      ...files.map((file) => join(source, file)), ...included.flatMap((module) => module.java), left,
    ])) ??
    (await runTool([
      sdk.d8, "--release", "--min-api", String(minSdk), "--lib", sdk.androidJar, "--output", outDir,
      ...(await readdir(classes, { recursive: true })).filter((name) => name.endsWith(".class")).sort().map((name) => join(classes, name)),
    ]));
  if (error !== null) throw new Error(error);
}

/** Adds `files` (paths inside `stageDir`) to a resource APK and aligns it when zipalign exists. */
export async function packApk(
  sdk: AndroidSdkProbe,
  resourcesApk: string,
  stageDir: string,
  files: readonly string[],
  output: string,
): Promise<void> {
  const unaligned = sdk.zipalign ? `${output}.unaligned` : output;
  await cp(resourcesApk, unaligned, { force: true });
  await zip(unaligned, stageDir, files, { stored: true });
  // Phones with 16 KB memory pages load a library straight from the APK only when it starts on such a page.
  const pages = compareNumericVersions("35.0.0", sdk.buildToolsVersion ?? "0") <= 0 ? ["-P", "16"] : ["-p"];
  const error = sdk.zipalign ? await runTool([sdk.zipalign, "-f", ...pages, "4", unaligned, output]) : null;
  if (sdk.zipalign) await rm(unaligned, { force: true });
  if (error !== null) throw new Error(error);
}

/**
 * Lets Android start the app without an activity, by a function it looks for by name. The library only shows what Blood
 * code in the app's own namespace exports, and this can't be in the app, which iPhone apps are made of too.
 */
const onLoad = (namespace: string): string => `namespace ${namespace}

priv extern service VenuleJavaHost {
    priv fn on_load(vm: std.ffi.MutPtr<u8>, reserved: Option<std.ffi.MutPtr<u8>>) -> i32 = "venule_on_load"
}

@export("JNI_OnLoad")
pub fn venule_android_on_load(vm: std.ffi.MutPtr<u8>, reserved: Option<std.ffi.MutPtr<u8>>) -> i32 needs { VenuleJavaHost } { VenuleJavaHost.on_load(vm, reserved) }
`;

export async function stageAndroidCdylibPackage(
  root: string,
  stageDir: string,
  config: AndroidHostConfig,
  env: Env = process.env,
  release = false,
): Promise<StagedAndroidPackage> {
  const lockedUi = await resolveLockedUiPackage(root, env);
  if (!lockedUi) {
    throw new Error("Locked Blood pkg/ui package not found in ~/.cache/blood/v1/pkgs; run `blood pkg fetch` first.");
  }

  // Blood package files are commonly read-only in the content-addressed cache.
  // Recreate the stage so repeated builds never inherit those permissions.
  await rm(stageDir, { recursive: true, force: true });

  const { entry, toolchain } = await copyAndroidAppSources(root, stageDir);
  await writeText(join(stageDir, "src/venule_android.blood"), onLoad(entry.slice(0, entry.lastIndexOf("."))));

  await mkdir(join(stageDir, "mac"), { recursive: true });
  await mkdir(join(stageDir, "android/host"), { recursive: true });

  const filesToCopy: string[] = [
    ...ROOT_ABI_HEADERS,
    config.abiHeader,
    ...config.nativeHostSources,
    ...HOST_HEADER_FILES,
  ];

  for (const relativePath of filesToCopy) {
    const src = relativePath.startsWith("android/")
      ? join(lockedUi.androidDir, relativePath.slice("android/".length))
      : join(lockedUi.dir, relativePath);
    if (!(await pathExists(src))) {
      throw new Error(`Locked pkg/ui is missing required Android host file: ${relativePath}`);
    }
    await cp(src, join(stageDir, relativePath), { force: true });
  }

  const appHost = await appHostFiles(root);
  const sources = [
    ...config.nativeHostSources,
    ...appHost.filter((name) => name.endsWith(".c")).map((name) => `android/host/${name}`),
  ];
  for (const file of appHost) {
    await cp(join(root, "hosts/android", file), join(stageDir, "android/host", file), { force: true });
  }
  // The pinned renderer is private to its files, so ours is hooked in with a small patch for each.
  for (const patch of (await readdir(join(root, "hosts/android"))).filter((name) => name.endsWith(".patch"))) {
    const target = join(stageDir, "android/host", patch.replace(/\.patch$/, ".c"));
    await chmod(target, 0o644); // The package cache is read-only.
    const patchError = await runTool(["patch", "-s", target, join(root, "hosts/android", patch)]);
    if (patchError !== null) throw new Error(`hosts/android/${patch} does not fit the locked ui package: ${patchError}`);
  }

  await cp(join(root, "package.lock"), join(stageDir, "package.lock"), { force: true });
  const packageBlood = await readText(join(root, "package.blood"));

  const symbolsList = [...config.exports, "JNI_OnLoad", "venule_on_load"].map((symbol) => `                "${symbol}",`).join("\n");
  const sourcesList = sources.map((source) => `                    "${source}",`).join("\n");
  const libsList = config.nativeHostLibs.map((lib) => `"${lib}"`).join(", ");

  const manifestContent = [
    "Package {",
    `    name: "venule-android"`,
    // A workspace says it for all its packages.
    ...((await pathExists(join(stageDir, "workspace.blood"))) ? [] : [`    toolchain: "${toolchain}"`]),
    `    src: "src"`,
    `    entry: "${entry}"`,
    // The app's own packages, just as it asks for them. They have to match package.lock, which is copied too.
    ...packageLists(packageBlood),
    "    ffi: .Some {",
    "        value: Ffi {",
    "            symbols: [",
    symbolsList,
    "            ]",
    "            common: Link {",
    "                c_sources: [",
    sourcesList,
    "                ]",
    `                include_dirs: ["android"]`,
    `                c_flags: ["-std=c23", ${release ? '"-O2", "-DNDEBUG", ' : ""}"-DANativeActivity_onCreate=venule_ui_android_on_create", "-Dblood_android_event=venule_android_event", "-DAKeyEvent_getKeyCode=venule_key_code", "-DAInputQueue_preDispatchEvent=venule_pre_dispatch", "-DANativeActivity_showSoftInput=venule_show_keyboard", "-DANativeActivity_hideSoftInput=venule_hide_keyboard", "-Dblood_ui_a11y_update=venule_ui_a11y_update", "-Dblood_ui_a11y_announce=venule_ui_a11y_announce"]`,
    `                libs: [${libsList}]`,
    "            }",
    "        }",
    "    }",
    "}",
    "",
  ].join("\n");

  const manifestPath = join(stageDir, "package.blood");
  await writeText(manifestPath, manifestContent);

  return {
    stageDir,
    uiPackageDir: lockedUi.dir,
    uiHash: lockedUi.hash,
    manifestPath,
    stagedSources: sources,
  };
}

export async function packageAndroidResources(
  root: string,
  sdk: AndroidSdkProbe,
  outDir: string,
  libName: string,
  debuggable: boolean,
  { resDir, manifestPath, linkArgs = [] }: StagedAndroidApp,
): Promise<PackagedAndroidResources> {
  if (!sdk.available || !sdk.aapt2 || !sdk.androidJar) {
    return {
      ok: false,
      apkPath: null,
      badging: null,
      stderr: "Android SDK with platforms/android-28+ and build-tools aapt2 is required.",
    };
  }

  await mkdir(outDir, { recursive: true });
  const compiledRes = join(outDir, "res.zip");
  const apkPath = join(outDir, `${libName}-resources.apk`);

  const compiled = await run([sdk.aapt2, "compile", "--dir", resDir, "-o", compiledRes]);
  if (compiled.exitCode !== 0) {
    return { ok: false, apkPath: null, badging: null, stderr: compiled.stderr.trim() || "aapt2 compile failed" };
  }

  const linked = await run([
    sdk.aapt2,
    "link",
    ...(debuggable ? ["--debug-mode"] : []),
    ...((await pathExists(join(root, "assets"))) ? ["-A", join(root, "assets")] : []),
    "-I",
    sdk.androidJar,
    "--manifest",
    manifestPath,
    ...linkArgs,
    compiledRes,
    "-o",
    apkPath,
  ]);
  if (linked.exitCode !== 0) {
    return { ok: false, apkPath: null, badging: null, stderr: linked.stderr.trim() || "aapt2 link failed" };
  }

  const dumped = await run([sdk.aapt2, "dump", "badging", apkPath]);
  if (dumped.exitCode !== 0) {
    return { ok: false, apkPath, badging: null, stderr: dumped.stderr.trim() || "aapt2 dump badging failed" };
  }

  return { ok: true, apkPath, badging: dumped.stdout.trim(), stderr: null };
}
