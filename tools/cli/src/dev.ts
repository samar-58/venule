/**
 * `venule dev`: builds the app's Blood code as a library, starts a shell app that loads it, and swaps in a
 * new library after every change. See ios/VenuleDev.m and hosts/android/dev/loader.c for the shells.
 * A failed build leaves the running app alone.
 */
import { watch } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  androidBuildEnv,
  copyAndroidAppSources,
  ensureDebugKey,
  loadAndroidHostConfig,
  compileAndroidJava,
  packageAndroidResources,
  packApk,
  probeAndroidToolchain,
  runTool,
  signApk,
  stageAndroidCdylibPackage,
} from "./android.ts";
import { fetchPackages } from "./blood.ts";
import { prepareAndroidBranding, prepareIosBranding } from "./branding.ts";
import { parseAdbDevices, parseSimctlIosDevices, selectAndroidTarget, selectIosSimulator, spawnCommandRunner } from "./capture.ts";
import { undeclaredFeatures } from "./declare.ts";
import { librariesFolder, NATIVE } from "./libraries.ts";
import { prepareAndroidLibraries } from "./libraries_android.ts";
import { prepareIosLibraries } from "./libraries_ios.ts";
import { parseBloodPackage, parseMobileManifest } from "./manifest.ts";
import { pickModules } from "./modules.ts";
import { workspacePackages } from "./packages.ts";
import { FIREBASE, type Project, REPLACED } from "./project.ts";
import { readText, run, writeText } from "./sys.ts";

export type DevPlatform = "ios" | "android";

export interface DevOptions {
  readonly project: Project;
  readonly compiler: string;
  readonly platform: DevPlatform;
  readonly target?: string;
  /** Called for each step, for people and for `--json`. */
  readonly report: (event: DevEvent) => void;
  readonly signal: AbortSignal;
}

export type DevEvent =
  | { readonly event: "started"; readonly build: number; readonly ms: number; readonly target: string }
  | { readonly event: "reloaded"; readonly build: number; readonly ms: number; readonly target: string }
  | { readonly event: "build-failed"; readonly message: string }
  | { readonly event: "native-changed"; readonly file: string };

interface DevSession {
  readonly target: string;
  /** Builds the Blood code and returns the library's path. Throws the compiler's message. */
  build(build: number): Promise<string>;
  /** Picks up edited native host files before the next build. */
  refreshNative(): Promise<void>;
  /** Installs the shell app and starts it with the first library. */
  start(library: string): Promise<void>;
  /** Points the running app at a new library. */
  swap(library: string): Promise<void>;
  /** Where an app of the older kind has this phone's side of the framework. */
  readonly nativeFolder: string;
}

async function must(cmd: string[], env?: Record<string, string | undefined>, cwd?: string): Promise<void> {
  const error = await runTool(cmd, env, cwd);
  if (error !== null) throw new Error(error);
}

const manifestOf = async (root: string) => parseMobileManifest(await readText(join(root, "venule.toml")));

/** Replaces `path` in one step, so a watcher never reads half of it. */
async function replaceFile(path: string, content: string): Promise<void> {
  await writeText(`${path}.next`, content);
  await rename(`${path}.next`, path);
}

async function iosSession(options: DevOptions): Promise<DevSession> {
  const { project: { root }, compiler } = options;
  const listed = await spawnCommandRunner(["xcrun", "simctl", "list", "devices", "-j"]);
  if (listed.exitCode !== 0) throw new Error(listed.stderr.trim() || "xcrun simctl failed");
  const simulator = selectIosSimulator(parseSimctlIosDevices(listed.stdout), options.target);
  const out = join(root, "build/dev-ios");
  const live = join(out, "live");
  await rm(live, { recursive: true, force: true });
  await mkdir(live, { recursive: true });
  const script = join(root, "ios/build.sh");
  const env = { ...process.env, BLOOD_BIN: compiler };
  const use = (library: string) => replaceFile(join(live, "current"), library.slice(live.length + 1));
  return {
    target: `${simulator.name} (${simulator.udid})`,
    nativeFolder: "ios",
    async refreshNative() {},
    async build(build) {
      const library = join(live, `app-${build}.dylib`);
      await must([script, "dev-code", out, library], env, root); // It compiles the project it is started in.
      return library;
    },
    async start(library) {
      await use(library);
      const branding = await prepareIosBranding(root, await manifestOf(root), out, true);
      const libraries = await prepareIosLibraries({ root, device: false, release: false, infoPlist: branding.infoPlistPath });
      await must([script, "dev", out], { ...env, VENULE_IOS_STAGE_DIR: branding.stageDir, VENULE_IOS_LIBRARIES: libraries?.folder ?? "" }, root);
      const app = join(out, "Venule.app");
      const plist = await run(["plutil", "-extract", "CFBundleIdentifier", "raw", join(app, "Info.plist")]);
      if (plist.exitCode !== 0) throw new Error(plist.stderr.trim() || "The built app has no bundle ID");
      const bundle = plist.stdout.trim();
      await must(["xcrun", "simctl", "install", simulator.udid, app]);
      await must(["xcrun", "simctl", "launch", "--terminate-running-process", simulator.udid, bundle], {
        ...process.env,
        SIMCTL_CHILD_VENULE_DEV_DIR: live,
      });
    },
    swap: use,
  };
}

async function androidSession(options: DevOptions): Promise<DevSession> {
  const { project: { root }, compiler } = options;
  const config = await loadAndroidHostConfig(root);
  const { sdk, ndk } = await probeAndroidToolchain(config.minSdk);
  if (!sdk.available || !sdk.adb || !sdk.zipalign || !sdk.apksigner || !ndk.cc) {
    throw new Error("venule dev needs the Android SDK, build-tools, platform-tools and NDK. Run venule doctor.");
  }
  const { adb, apksigner } = sdk;
  const cc = ndk.cc;
  const listed = await spawnCommandRunner([adb, "devices"]);
  const serial = selectAndroidTarget(parseAdbDevices(listed.stdout), options.target);
  const out = join(root, "build/dev-android");
  const stage = join(out, "stage");
  const abi = config.abis[0] ?? "arm64-v8a";
  const onDevice = (...cmd: string[]) => must([adb, "-s", serial, ...cmd]);
  const refreshNative = async () => { await stageAndroidCdylibPackage(root, stage, config); };
  await refreshNative();

  // `run-as` works because the shell app is debuggable. `mv` is what the loader watches for.
  const push = async (library: string) => {
    const name = library.slice(library.lastIndexOf("/") + 1);
    const inbox = `/data/local/tmp/${config.applicationId}-${name}`;
    await onDevice("push", library, inbox);
    await onDevice("shell", `run-as ${config.applicationId} sh -c 'mkdir -p files/dev && cp ${inbox} files/dev/${name} && ` +
      `echo ${name} > files/dev/next && mv files/dev/next files/dev/current'; status=$?; rm -f ${inbox}; exit $status`);
  };
  return {
    target: serial,
    nativeFolder: "hosts/android",
    refreshNative,
    async build(build) {
      const library = join(out, `app-${build}.so`);
      await copyAndroidAppSources(root, stage);
      await must(
        [compiler, "build", "--dev", "--emit", "cdylib", "--target", config.bloodTarget, "-o", library],
        androidBuildEnv(cc),
        stage,
      );
      return library;
    },
    async start(library) {
      const loader = `lib/${abi}/lib${config.libName}.so`;
      await mkdir(join(out, "apk", "lib", abi), { recursive: true });
      await must([
        cc, "-std=c23", "-Wall", "-Wextra", "-Werror", "-shared", "-fPIC", join(root, "hosts/android/dev/loader.c"),
        "-landroid", "-llog", "-ldl", "-o", join(out, "apk", loader),
      ]);
      const branding = await prepareAndroidBranding(root, await manifestOf(root), out, true);
      const modules = await pickModules(root, await manifestOf(root), true);
      const libraries = await prepareAndroidLibraries({ root, sdk, minSdk: config.minSdk, abis: config.abis, outDir: out, staged: branding, release: false, modules });
      const resources = await packageAndroidResources(root, sdk, out, config.libName, true, libraries?.staged ?? branding);
      if (!resources.ok) throw new Error(resources.stderr ?? "aapt2 failed");
      let libraryFiles: readonly string[] = [];
      if (libraries !== null) libraryFiles = await libraries.compile(join(out, "apk"));
      else await compileAndroidJava(root, sdk, config.minSdk, join(out, "apk"), modules);
      const unsigned = join(out, "dev-unsigned.apk");
      const apk = join(out, "dev.apk");
      await packApk(sdk, resources.apkPath!, join(out, "apk"), ["classes.dex", loader, ...libraryFiles], unsigned);
      await signApk(apksigner, await ensureDebugKey(), unsigned, apk);
      await onDevice("install", "-r", apk);
      await onDevice("shell", "am", "force-stop", config.applicationId);
      await push(library);
      await onDevice("shell", "am", "start", "-n", `${config.applicationId}/${config.activityClass}`);
    },
    swap: push,
  };
}

const NATIVE_FILE = /\.(c|cpp|h|java|m|mm|swift|sh|xml|plist|json|toml|pro|aar|jar|so)$/;

/** What a changed file asks for: only new Blood code, or a new app because the file is part of the installed one. */
export function changeOf(path: string, { code, native }: { readonly code: readonly string[]; readonly native: readonly string[] }): "code" | "app" | null {
  const inside = (folders: readonly string[]) => folders.some((folder) => path.startsWith(`${folder}/`));
  if (/(^|\/)(build|\.blood|\.git|node_modules)\//.test(path)) return null;
  // What venule.toml declares is part of the installed app too, and builds have copies of the others.
  if (["venule.toml", "package.blood", "workspace.blood", FIREBASE].includes(path) || path.startsWith("assets/")) return "app";
  if (path.endsWith(".blood")) return inside(code) && !path.endsWith("_tests.blood") ? "code" : null;
  return inside(native) && NATIVE_FILE.test(path) ? "app" : null;
}

/** The folders an app's code is in, and those with native code. */
async function watchedFolders({ home, root }: Project, nativeFolder: string) {
  const packages = await workspacePackages(home);
  if (home !== root) return { code: ["src", "libraries", REPLACED, ...packages], native: [NATIVE, "libraries", REPLACED] };
  const source = parseBloodPackage(await readText(join(home, "package.blood"))).src ?? "examples";
  return { code: [source, ...packages], native: [nativeFolder, NATIVE, relative(home, await librariesFolder(home))] };
}

/** Runs until `signal` aborts. Throws if the first build or launch fails. */
export async function runDev(options: DevOptions): Promise<void> {
  const { project } = options;
  const { home, root } = project;
  await fetchPackages(root, options.compiler);
  const session = options.platform === "ios" ? await iosSession(options) : await androidSession(options);
  // An iPhone ends an app that reaches for the camera without having declared it, so it doesn't get that far.
  const compile = async (number: number) => {
    const missing = await undeclaredFeatures(root, await manifestOf(root), options.platform);
    if (missing.length > 0) throw new Error(missing.join("\n"));
    return session.build(number);
  };
  let wake: () => void = () => {};
  let changed = false;
  const appChanges = new Set<string>();
  const folders = await watchedFolders(project, session.nativeFolder);
  const watcher = watch(home, { recursive: true }, (_event, name) => {
    const change = name === null ? null : changeOf(name, folders);
    if (change === null) return;
    if (change === "code") changed = true;
    else appChanges.add(name!);
    wake();
  });
  options.signal.addEventListener("abort", () => wake());
  try {
    let build = 1;
    let started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    // Start watching before the first build. A save during that build must cause the next one to run.
    await session.start(await compile(build));
    await project.finish();
    options.report({ event: "started", build, ms: elapsed(), target: session.target });
    while (!options.signal.aborted) {
      if (!changed && appChanges.size === 0) {
        await new Promise<void>((resolve) => { wake = resolve; });
        await sleep(50); // Editors often write a file in several steps.
        continue;
      }
      started = performance.now();
      const native = [...appChanges][0];
      changed = false;
      appChanges.clear();
      try {
        await project.sync();
        if (native !== undefined) await session.refreshNative();
        const library = await compile(build + 1);
        build += 1;
        if (native === undefined) {
          await session.swap(library);
        } else {
          options.report({ event: "native-changed", file: native });
          await session.start(library);
          await project.finish();
        }
        options.report({ event: native === undefined ? "reloaded" : "started", build, ms: elapsed(), target: session.target });
      } catch (error) {
        options.report({ event: "build-failed", message: project.explain(error instanceof Error ? error.message : String(error)) });
      }
    }
  } finally {
    watcher.close();
  }
}
