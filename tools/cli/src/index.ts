#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { helpData, helpText, parseInvocation, UsageError, type CommandName, type ParsedOptions } from "./args.ts";
import { validateModuleSchema, type ModuleSchema } from "../../../runtime/bridge/src/index.ts";
import { generateArtifacts, javaClassName, objcFileName } from "../../codegen/src/index.ts";
import { probeAndroidToolchain, validateAndroidHost } from "./android.ts";
import { runBenchCommand, verifyBenchHarness } from "./commands/bench.ts";
import { bloodInstallCommand, compilerStatus, findBlood, missingBlood } from "./blood.ts";
import { runBuildCommand, runHostAppCommand } from "./commands/build.ts";
import { runCheckCommand, runTestCommand } from "./commands/check.ts";
import { runDev, type DevEvent } from "./dev.ts";
import { findPhone, type Platform } from "./devices.ts";
import { guide, guideTopics } from "./guide.ts";
import { InitError, scaffoldProject } from "./init.ts";
import { undeclaredFeatures } from "./declare.ts";
import { addLibrary, addText } from "./libraries.ts";
import { loadIosHostConfig, parseMobileManifest, parseToolchainManifest } from "./manifest.ts";
import { classicProject, isAppFolder, openProject, type Project, ProjectError } from "./project.ts";
import { runPublishCommand } from "./publish.ts";
import { createReleaseManifest, validateIosHost, writeReleaseManifest } from "./release.ts";
import { checksText, initText, resultText, upgradeText } from "./report.ts";
import { createAndroidKeystore, inspectAndroidKeystore, inspectIosProfile, storeReadinessChecks } from "./signing.ts";
import { isFile, readJson, readText, run, which, writeText } from "./sys.ts";
import { UpgradeError, upgradeProject } from "./upgrade.ts";
import { pickModules } from "./modules.ts";
import { addPackage } from "./packages.ts";

/** The nearest directory at or above `start` that has this file. */
function findAbove(start: string, file: string): string | null {
  for (let directory = resolve(start); ; directory = dirname(directory)) {
    if (existsSync(join(directory, file))) return directory;
    if (directory === dirname(directory)) return null;
  }
}

/** The framework files this CLI came with: a Venule checkout, or the installed package. */
const toolRoot = findAbove(import.meta.dirname, "blood-toolchain.toml") ?? import.meta.dirname;
const inCheckout = existsSync(join(toolRoot, "tools/cli/src")); // The package has only the pages from there.
const project = findAbove(process.cwd(), "venule.toml");
/** The app being worked on. Inside a checkout that is the checkout itself unless an app is nearer. */
const home = project ?? (inCheckout ? toolRoot : process.cwd());
/** The whole project it becomes: see project.ts. Commands in `USES_PROJECT` set these before they start. */
let root = home;
let opened: Project = classicProject(home);
/** Commands that mean nothing without a project. */
const NEEDS_PROJECT: ReadonlySet<CommandName> = new Set(["upgrade", "add", "inspect", "codegen", "build", "run", "dev", "check", "test"]);
const USES_PROJECT: ReadonlySet<CommandName> = new Set(["doctor", "add", "inspect", "codegen", "build", "run", "dev", "check", "test", "bench", "publish"]);

async function projectName(): Promise<string> {
  const manifest = join(root, "venule.toml");
  if (!(await isFile(manifest))) return "venule";
  try {
    return parseMobileManifest(await readText(manifest)).app.name;
  } catch {
    return "venule";
  }
}

/** The same with every text in it about the app's own files. */
function explained(value: unknown): unknown {
  if (typeof value === "string") return opened.explain(value);
  if (Array.isArray(value)) return value.map(explained);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, explained(item)]));
}

function output(result: unknown, json: boolean): void {
  const value = opened.home === opened.root ? result : explained(result);
  if (json) console.log(JSON.stringify(value, null, 2));
  else if ((value as { ok?: boolean }).ok === false) console.error(resultText(value));
  else console.log(resultText(value));
}

async function version(): Promise<string> {
  return ((await readJson(join(toolRoot, "package.json"))) as { version: string }).version;
}

async function loadModuleSchemas(): Promise<ModuleSchema[]> {
  const path = join(root, "tools/codegen/module.json");
  return (await isFile(path)) ? [validateModuleSchema(await readJson(path))] : []; // Only the framework's repository has one.
}

async function loadModuleSchema(path: string): Promise<ModuleSchema> {
  return validateModuleSchema(await readJson(path));
}

function optionValue(args: readonly string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  return typeof value === "string" ? value : fallback;
}

function optionArgs(options: ParsedOptions): string[] {
  const args: string[] = [];
  for (const [name, value] of options.values) args.push(name, value);
  for (const flag of options.flags) if (flag !== "--json") args.push(flag);
  return args;
}

async function trackedFiles(): Promise<string[]> {
  try {
    const { stdout } = await run(["git", "-C", root, "ls-files"]);
    return stdout.split("\n").map((file) => file.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function forbiddenTrackedFiles(files: readonly string[]): string[] {
  const blocked = /(^|\/)(AGENTS\.md|docs|reference|notes)(\/|$)|\.(md|mdx|rst|adoc)$/i;
  return files.filter((file) => file !== "README.md" && blocked.test(file));
}

interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  /** Missing tools only matter to someone building for that phone. */
  readonly optional?: boolean;
  readonly detail?: string;
  readonly errors?: readonly string[];
}

/** What this machine needs before it can build for either phone. */
async function machineChecks(minSdk: number, targetSdk = minSdk): Promise<DoctorCheck[]> {
  const [blood, { sdk, ndk }] = await Promise.all([compilerStatus(project === null ? toolRoot : root), probeAndroidToolchain(minSdk, process.env, targetSdk)]);
  const javac = process.env.JAVA_HOME ? which(join(process.env.JAVA_HOME, "bin/javac")) : null;
  const java = await run([javac ?? "javac", "-version"]).catch(() => null);
  const xcode = process.platform === "darwin" ? await run(["xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"]).catch(() => null) : null;
  const tool = (name: string, ok: boolean, detail: string): DoctorCheck => ({ name, ok, optional: true, detail });
  return [
    tool("blood_compiler", blood.ok, blood.ok
      ? `${blood.version} at ${blood.path}`
      : `${blood.path === null ? "missing" : `${blood.version ?? "an unknown version"} at ${blood.path}`}, needs ${blood.wanted}: ${bloodInstallCommand(blood.wanted)}`),
    tool("xcode", xcode?.exitCode === 0, xcode?.exitCode === 0
      ? `iOS ${xcode.stdout.trim()} SDK`
      : process.platform === "darwin" ? "missing, needed for iOS: install Xcode from the App Store" : "iOS apps can only be built on a Mac"),
    tool("android_sdk", sdk.available, sdk.available
      ? `API ${sdk.platformApi}, build-tools ${sdk.buildToolsVersion}`
      : "missing, needed for Android: install it with Android Studio, then set ANDROID_HOME"),
    tool("android_ndk", ndk.available, ndk.available
      ? ndk.root ?? ndk.cc ?? ""
      : `missing, needed for Android: ${ndk.missing.join(", ")}`),
    tool("java", java?.exitCode === 0, java?.exitCode === 0
      ? (java.stdout + java.stderr).trim()
      : "missing, needed for Android: install JDK 17 or newer"),
  ];
}

async function doctor(args: readonly string[], json: boolean): Promise<number> {
  const store = args.includes("--store");
  const finish = (name: string | null, checks: readonly DoctorCheck[]): number => {
    const result = { ok: checks.every((check) => check.ok || check.optional), project: name, checks };
    if (json) output(result, true);
    else console.log(checksText(checks));
    return result.ok ? 0 : 1;
  };
  if (project === null && !inCheckout) return finish(null, await machineChecks(28, 36));

  const modules = await loadModuleSchemas();
  const blockedFiles = root === toolRoot ? forbiddenTrackedFiles(await trackedFiles()) : [];
  let toolchainPinOk = false;
  try {
    const toolchain = parseToolchainManifest(await readText(join(root, "blood-toolchain.toml")));
    toolchainPinOk = /^[0-9a-f]{40}$/.test(toolchain.blood.revision);
  } catch {
    toolchainPinOk = false;
  }
  const generated = modules.every((module) => Object.values(generateArtifacts(module)).every((content) => content.length > 0));
  const iosHost = await validateIosHost(root);
  const androidHost = await validateAndroidHost(root);
  const storeChecks = store ? await storeReadinessChecks(root) : [];
  const manifest = parseMobileManifest(await readText(join(root, "venule.toml")));
  const missing = await undeclaredFeatures(root, manifest);
  const { because } = await pickModules(root, manifest);
  return finish(root === toolRoot ? "venule" : await projectName(), [
    { name: "manifest", ok: await isFile(join(root, "venule.toml")) },
    { name: "blood_package", ok: await isFile(join(root, "package.blood")) && await isFile(join(root, "package.lock")) },
    { name: "toolchain_pin", ok: toolchainPinOk },
    { name: "module_schemas", ok: modules.length > 0 || root !== toolRoot, detail: `${modules.length}` },
    { name: "codegen", ok: generated },
    { name: "ios_host", ok: iosHost.ok, errors: iosHost.errors },
    { name: "android_host", ok: androidHost.ok, errors: androidHost.errors },
    { name: "declared_features", ok: missing.length === 0, errors: missing },
    { name: "modules", ok: true, detail: [...because].map(([name, at]) => `${name} (${at})`).join(", ") || "none" },
    // Keeping documentation out of the tree is this repository's rule, not one for every app.
    ...(root === toolRoot ? [{ name: "repository_hygiene", ok: blockedFiles.length === 0, errors: blockedFiles }] : []),
    ...storeChecks,
    ...(await machineChecks(androidHost.config.minSdk, androidHost.config.targetSdk)),
  ]);
}

async function inspect(json: boolean): Promise<number> {
  const [modules, iosHost, androidHost] = await Promise.all([
    loadModuleSchemas(),
    loadIosHostConfig(root),
    validateAndroidHost(root),
  ]);
  output(
    {
      protocol: 1,
      renderer: "blood.pkg.ui",
      hostBoundary: "typed-c-abi",
      hosts: {
        ios: {
          bundleIdentifier: iosHost.bundleIdentifier,
          deploymentTarget: iosHost.deploymentTarget,
          sdkRoot: iosHost.sdkRoot,
          renderer: iosHost.renderer,
          abiHeader: iosHost.abiHeader,
          exports: iosHost.exports,
        },
        android: {
          applicationId: androidHost.config.applicationId,
          libName: androidHost.config.libName,
          minSdk: androidHost.config.minSdk,
          targetSdk: androidHost.config.targetSdk,
          abis: androidHost.config.abis,
          bloodTarget: androidHost.config.bloodTarget,
          activityClass: androidHost.config.activityClass,
          renderer: androidHost.config.renderer,
          abiHeader: androidHost.config.abiHeader,
        },
      },
      modules: modules.map((module) => ({
        name: module.name,
        version: module.version,
        ...(module.service === undefined ? {} : { service: module.service }),
        operations: module.operations.map((operation) => operation.name),
        platforms: module.platforms,
      })),
    },
    json,
  );
  return 0;
}

async function init(args: readonly string[], json: boolean): Promise<number> {
  const outputArg = optionValue(args, "--out", ".");
  const nameArg = args.includes("--name") ? optionValue(args, "--name", "") : undefined;
  try {
    const result = await scaffoldProject({
      root: toolRoot,
      output: resolve(outputArg),
      version: await version(),
      ...(nameArg === undefined ? {} : { name: nameArg }),
    });
    const blood = await compilerStatus(toolRoot);
    if (json) output(result, true);
    else console.log(initText(result, blood.ok ? null : bloodInstallCommand(blood.wanted)));
    return 0;
  } catch (error) {
    if (!(error instanceof InitError)) throw error;
    output({ ok: false, command: "init", code: error.code, message: error.message }, json);
    return 2;
  }
}

async function upgrade(args: readonly string[], json: boolean): Promise<number> {
  try {
    if (home === toolRoot) throw new UpgradeError("E_UPGRADE_PROJECT", "This is the framework itself. Run venule upgrade inside an app.");
    const result = await upgradeProject({ toolRoot, root: home, version: await version(), dryRun: args.includes("--dry-run") });
    if (json) output(result, true);
    else console.log(upgradeText(result));
    return 0;
  } catch (error) {
    if (!(error instanceof UpgradeError)) throw error;
    output({ ok: false, command: "upgrade", code: error.code, message: error.message }, json);
    return 2;
  }
}

async function add(args: readonly string[], json: boolean): Promise<number> {
  const from = optionValue(args, "--from", "");
  if (from === "") throw new UsageError("E_USAGE", "Say which library to add, such as github:owner/repository@v1.0.0", "add");
  try {
    const own = join(toolRoot, "libraries"); // Such as push.
    if (/^[a-z][a-z0-9_.]*$/.test(from) && !existsSync(resolve(home, from)) && !existsSync(join(own, from))) {
      const compiler = await findBlood();
      if (compiler === null) throw new Error(await missingBlood(root));
      await addPackage(opened, compiler, from);
      if (json) output({ ok: true, command: "add", package: from }, true);
      else console.log(`Added ${from}, one of Blood's own packages. Commit package.blood and package.lock with your app.`);
      return 0;
    }
    const result = await addLibrary(home, from, own);
    if (json) output(result, true);
    else console.log(addText(result));
    return 0;
  } catch (error) {
    output({ ok: false, command: "add", code: "E_ADD", message: error instanceof Error ? error.message : String(error) }, json);
    return 1;
  }
}

async function codegen(args: readonly string[], json: boolean): Promise<number> {
  const modulePath = optionValue(args, "--module", join(toolRoot, "tools/codegen/module.json"));
  let schema: ModuleSchema;
  try {
    schema = await loadModuleSchema(modulePath);
  } catch (error) {
    const failure = { ok: false, command: "codegen", code: "E_MODULE_SCHEMA", message: `Cannot load module schema ${modulePath}: ${error instanceof Error ? error.message : String(error)}` };
    output(failure, json);
    return 2;
  }
  const artifacts = generateArtifacts(schema);
  const outputDirectory = args.includes("--out") ? optionValue(args, "--out", "") : "";

  if (outputDirectory.length > 0) {
    const directory = resolve(home, outputDirectory);
    await mkdir(directory, { recursive: true });
    await writeText(join(directory, `${schema.name}.blood`), artifacts.blood);
    await writeText(join(directory, `${schema.name}.h`), artifacts.header);
    await writeText(join(directory, objcFileName(schema)), artifacts.objc);
    await writeText(join(directory, `${javaClassName(schema)}.java`), artifacts.java);
    await writeText(join(directory, `${schema.name}.fake.blood`), artifacts.fake);
  }

  output(
    {
      ok: true,
      module: schema.name,
      output_directory: outputDirectory || null,
      artifacts: Object.fromEntries(
        Object.entries(artifacts).map(([name, content]) => [name, { bytes: Buffer.byteLength(content), content }]),
      ),
    },
    json,
  );
  return 0;
}

interface ReleaseCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

function isReleaseVersion(value: unknown): value is string {
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value);
}

async function releaseCheck(args: readonly string[], json: boolean): Promise<number> {
  if (root !== toolRoot) {
    output({ ok: false, command: "release", code: "E_RELEASE_PROJECT", message: "venule release checks the Venule repository itself. To ship an app, use venule build --release." }, json);
    return 2;
  }
  const rootPackage = (await readJson(join(root, "package.json"))) as { version?: unknown };
  const modules = await loadModuleSchemas();
  const version = isReleaseVersion(rootPackage.version) ? rootPackage.version : null;
  const dryRun = args.includes("--dry-run");
  const outArg = optionValue(args, "--out", "");
  const manifestPath = outArg.length > 0 ? resolve(root, outArg) : null;
  const iosHost = await validateIosHost(root);
  const androidHost = await validateAndroidHost(root);
  const manifest = await createReleaseManifest(root, version, manifestPath === null ? [] : [manifestPath]);
  const repeatedManifest = await createReleaseManifest(root, version, manifestPath === null ? [] : [manifestPath]);
  const manifestIsDeterministic = JSON.stringify(manifest) === JSON.stringify(repeatedManifest);
  if (manifestPath !== null) await writeReleaseManifest(manifestPath, manifest);
  const workspacePackagePaths = [
    "runtime/bridge/package.json",
    "tools/bench/package.json",
    "tools/cli/package.json",
    "tools/codegen/package.json",
  ];
  const workspaceVersions = await Promise.all(
    workspacePackagePaths.map(async (path) => {
      const packageJson = (await readJson(join(root, path))) as { version?: unknown };
      return { path, version: packageJson.version };
    }),
  );
  let toolchainPinOk = false;
  try {
    toolchainPinOk = /^[0-9a-f]{40}$/.test(parseToolchainManifest(await readText(join(root, "blood-toolchain.toml"))).blood.revision);
  } catch {
    toolchainPinOk = false;
  }
  const checks: ReleaseCheck[] = [
    {
      name: "semantic_version",
      ok: isReleaseVersion(version),
      detail: typeof version === "string" ? version : "missing root package version",
    },
    {
      name: "workspace_versions",
      ok: isReleaseVersion(version) && workspaceVersions.every((entry) => entry.version === version),
      detail: workspaceVersions
        .map((entry) => `${entry.path}=${typeof entry.version === "string" ? entry.version : "missing"}`)
        .join(", "),
    },
    {
      name: "license",
      ok: await isFile(join(root, "LICENSE")),
    },
    {
      name: "mobile_manifest",
      ok: await isFile(join(root, "venule.toml")),
    },
    {
      name: "blood_package",
      ok: await isFile(join(root, "package.blood")) && await isFile(join(root, "package.lock")),
    },
    {
      name: "toolchain_pin",
      ok: toolchainPinOk,
    },
    {
      name: "module_codegen",
      ok: modules.every((module) => {
        const first = generateArtifacts(module);
        const second = generateArtifacts(module);
        return JSON.stringify(first) === JSON.stringify(second) && Object.values(first).every((content) => content.length > 0);
      }),
      detail: `${modules.length} module${modules.length === 1 ? "" : "s"}`,
    },
    {
      name: "ios_host_contract",
      ok: iosHost.ok,
      detail: iosHost.ok ? "UIKit and Metal host inputs are present" : iosHost.errors.join("; "),
    },
    {
      name: "android_host_contract",
      ok: androidHost.ok,
      detail: androidHost.ok ? "NativeActivity and Vulkan host inputs are present" : androidHost.errors.join("; "),
    },
    {
      name: "artifact_manifest",
      ok: manifest.artifacts.every((artifact) => artifact.files.length > 0 && artifact.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256))),
      detail: `${manifest.artifacts[0]?.files.length ?? 0} source files with SHA-256 checksums`,
    },
    {
      name: "reproducible_manifest",
      ok: manifestIsDeterministic,
      detail: "identical input scans produce identical manifest output",
    },
    await verifyBenchHarness(toolRoot),
  ];
  const result = {
    ok: checks.every((check) => check.ok),
    project: "venule",
    version,
    checks,
    dry_run: dryRun,
    manifest_path: manifestPath,
    ...(dryRun || manifestPath !== null ? { manifest } : {}),
  };
  if (json) output(result, true);
  else console.log(checksText(checks));
  return result.ok ? 0 : 1;
}

async function dev(args: readonly string[], json: boolean): Promise<number> {
  const fail = (code: string, message: string): number => {
    output({ ok: false, command: "dev", code, message }, json);
    return 2;
  };
  const compiler = await findBlood();
  if (compiler === null) return fail("E_COMPILER_UNAVAILABLE", await missingBlood(root));
  // With --json, one event per line so tools can follow along.
  const report = (event: DevEvent): void => {
    if (json) console.log(JSON.stringify(event));
    else if (event.event === "build-failed") console.error(`${event.message}\nStill running the last good build.`);
    else if (event.event === "started") console.log(`Running on ${event.target} (${event.ms} ms). Watching for changes, Ctrl-C to stop.`);
    else if (event.event === "reloaded") console.log(`Reloaded in ${event.ms} ms`);
    else console.log(`${event.file} changed, rebuilding the app`);
  };
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  const wanted = optionValue(args, "--platform", "") as Platform | "";
  const named = optionValue(args, "--target", "");
  try {
    const phone = await findPhone({
      ...(wanted === "" ? {} : { platform: wanted }),
      ...(named === "" ? {} : { target: named }),
      sdk: (await probeAndroidToolchain(28)).sdk.root,
      say: (text) => { if (!json) console.log(text); },
    });
    if (!json) console.log("Building the app. The first time takes a few minutes, and later ones seconds.");
    await runDev({ project: opened, compiler, report, signal: stop.signal, ...phone });
    return 0;
  } catch (error) {
    await opened.finish();
    fail("E_DEV_START", error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function showGuide(args: string[], json: boolean): Promise<number> {
  const asked = optionValue(args, "--topic", "");
  // Outside an app, the framework files this CLI came with say the same things.
  const source = project !== null && !isAppFolder(project) ? project : toolRoot;
  const topics = await guideTopics(source, toolRoot);
  const text = await guide(source, asked === "" ? "basics" : asked, toolRoot);
  if (text === null) throw new UsageError("E_USAGE", `There is no topic called ${asked}, only ${topics.map(({ name }) => name).join(", ")}.`, "guide");
  if (json) {
    output({ ok: true, command: "guide", topic: asked === "" ? "basics" : asked, text, ...(asked === "" ? { topics } : {}) }, true);
  } else {
    console.log(text);
    const width = Math.max(...topics.map(({ name }) => name.length));
    if (asked === "") console.log(`## More\n${topics.map(({ name, summary }) => `  venule guide ${name.padEnd(width)} ${summary}`).join("\n")}`);
  }
  return 0;
}

async function help(command: Parameters<typeof helpData>[0], json: boolean): Promise<number> {
  if (json) output({ ok: true, command: "help", commands: helpData(command) }, true);
  else console.log(helpText(command));
  return 0;
}

async function signing(args: readonly string[], json: boolean): Promise<number> {
  const initAndroid = args.includes("--init-android") ? optionValue(args, "--init-android", "") : "";
  const inspectKeystore = args.includes("--inspect-keystore") ? optionValue(args, "--inspect-keystore", "") : "";
  const inspectProfile = args.includes("--inspect-profile") ? optionValue(args, "--inspect-profile", "") : "";
  const actions = [initAndroid, inspectKeystore, inspectProfile].filter((value) => value.length > 0);
  if (actions.length !== 1) {
    output(
      {
        ok: false,
        command: "signing",
        code: "E_USAGE",
        message: "Pass exactly one of --init-android <path>, --inspect-keystore <path>, or --inspect-profile <path>",
      },
      json,
    );
    return 2;
  }
  const alias = optionValue(args, "--alias", "upload");
  try {
    if (initAndroid.length > 0) {
      const app = await projectName();
      const dname = optionValue(args, "--dname", `CN=${app}`);
      const info = await createAndroidKeystore({ keystore: resolve(home, initAndroid), alias, dname });
      output({ ok: true, command: "signing", action: "init-android", ...info }, json);
      return 0;
    }
    if (inspectKeystore.length > 0) {
      const explicitAlias = args.includes("--alias") ? alias : undefined;
      const info = await inspectAndroidKeystore(resolve(home, inspectKeystore), explicitAlias);
      output({ ok: true, command: "signing", action: "inspect-keystore", ...info }, json);
      return 0;
    }
    const iosHost = await loadIosHostConfig(root).catch(() => null);
    const info = await inspectIosProfile(resolve(home, inspectProfile), iosHost?.bundleIdentifier);
    output({ ok: true, command: "signing", action: "inspect-profile", ...info }, json);
    return 0;
  } catch (error) {
    output(
      { ok: false, command: "signing", code: "E_SIGNING", message: error instanceof Error ? error.message : String(error) },
      json,
    );
    return 1;
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  try {
    const invocation = parseInvocation(argv);
    if (invocation.kind === "version") {
      if (json) output({ ok: true, command: "version", version: await version() }, true);
      else console.log(await version());
      return 0;
    }
    if (invocation.kind === "help") return await help(invocation.command, json);
    const args = optionArgs(invocation.options);
    if (invocation.command === "init") return await init(args, json);
    if (NEEDS_PROJECT.has(invocation.command) && project === null && !inCheckout) {
      throw new UsageError("E_NO_PROJECT", "There's no app here. Go into an app's folder, or make one with venule init my-app.", invocation.command);
    }
    if (USES_PROJECT.has(invocation.command) && project !== null && isAppFolder(project)) {
      opened = await openProject(project, toolRoot, await version());
      root = opened.root;
    }
    const buildCtx = { home, root, toolRoot, projectName, optionValue, output };
    const benchCtx = { home, root, toolRoot, optionValue, output };
    const checkCtx = { project: opened, output };
    if (invocation.command === "doctor") return await doctor(args, json);
    if (invocation.command === "upgrade") return await upgrade(args, json);
    if (invocation.command === "add") return await add(args, json);
    if (invocation.command === "check") return await runCheckCommand(checkCtx, json);
    if (invocation.command === "test") return await runTestCommand(checkCtx, optionValue(args, "--only", ""), optionValue(args, "--timeout", ""), json);
    if (invocation.command === "guide") return await showGuide(args, json);
    if (invocation.command === "inspect") return await inspect(json);
    if (invocation.command === "codegen") return await codegen(args, json);
    if (invocation.command === "build") {
      try {
        return await runBuildCommand(buildCtx, args, json);
      } finally {
        await opened.finish();
      }
    }
    if (invocation.command === "run") return await runHostAppCommand(buildCtx, args, json);
    if (invocation.command === "dev") return await dev(args, json);
    if (invocation.command === "bench") return await runBenchCommand(benchCtx, args, json);
    if (invocation.command === "signing") return await signing(args, json);
    if (invocation.command === "publish") return await runPublishCommand({ root: home, project: root, output }, args, json);
    if (invocation.command === "release") return await releaseCheck(args, json);
  } catch (error) {
    if (error instanceof ProjectError) {
      output({ ok: false, code: error.code, message: error.message }, json);
      return 2;
    }
    if (error instanceof UsageError) {
      const failure = { ok: false, ...(error.command === null ? {} : { command: error.command }), code: error.code, message: error.message };
      output(failure, json);
      return 2;
    }
    throw error;
  }
  return 2;
}

process.exitCode = await main();
