#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { helpData, helpText, parseInvocation, UsageError, type ParsedOptions } from "./args.ts";
import { validateModuleSchema, type ModuleSchema } from "../../../runtime/bridge/src/index.ts";
import { generateArtifacts, javaClassName, objcFileName } from "../../codegen/src/index.ts";
import { probeAndroidToolchain, validateAndroidHost } from "./android.ts";
import { runBenchCommand, verifyBenchHarness } from "./commands/bench.ts";
import { bloodCompiler, runBuildCommand, runHostAppCommand } from "./commands/build.ts";
import { runDev, type DevEvent } from "./dev.ts";
import { guide, guideTopics } from "./guide.ts";
import { InitError, scaffoldProject } from "./init.ts";
import { loadIosHostConfig, parseMobileManifest, parseToolchainManifest } from "./manifest.ts";
import { createReleaseManifest, validateIosHost, writeReleaseManifest } from "./release.ts";

/** The Blood Mobile checkout this CLI runs from: scaffold templates and benchmark fixtures. */
const toolRoot = join(import.meta.dir, "../../..");
/** The project being worked on: the nearest directory above the caller with a `blood.mobile.toml`. */
const root = findProjectRoot(process.cwd()) ?? toolRoot;

function findProjectRoot(start: string): string | null {
  for (let directory = resolve(start); ; directory = dirname(directory)) {
    if (existsSync(join(directory, "blood.mobile.toml"))) return directory;
    if (directory === dirname(directory)) return null;
  }
}

async function projectName(): Promise<string> {
  const manifest = Bun.file(join(root, "blood.mobile.toml"));
  if (!(await manifest.exists())) return "blood-mobile";
  try {
    return parseMobileManifest(await manifest.text()).app.name;
  } catch {
    return "blood-mobile";
  }
}

function output(value: unknown, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  console.log(value);
}

async function loadModuleSchemas(): Promise<ModuleSchema[]> {
  const modulesDirectory = join(root, "modules");
  if (!existsSync(modulesDirectory)) return []; // Native modules are optional in an app.
  const moduleNames = (await readdir(modulesDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const schemas: ModuleSchema[] = [];
  for (const moduleName of moduleNames) {
    const path = join(modulesDirectory, moduleName, "module.json");
    const schema = await Bun.file(path).json();
    schemas.push(validateModuleSchema(schema));
  }
  return schemas;
}

async function loadModuleSchema(path: string): Promise<ModuleSchema> {
  return validateModuleSchema(await Bun.file(path).json());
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
    const result = await Bun.$`git -C ${root} ls-files`.text();
    return result.split("\n").map((file) => file.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function forbiddenTrackedFiles(files: readonly string[]): string[] {
  const blocked = /(^|\/)(AGENTS\.md|docs|reference|notes)(\/|$)|\.(md|mdx|rst|adoc)$/i;
  return files.filter((file) => blocked.test(file));
}

async function doctor(json: boolean): Promise<number> {
  const modules = await loadModuleSchemas();
  // Keeping documentation out of the tree is this repository's rule, not one for every app.
  const blockedFiles = root === toolRoot ? forbiddenTrackedFiles(await trackedFiles()) : [];
  let toolchainPinOk = false;
  try {
    const toolchain = parseToolchainManifest(await Bun.file(join(root, "blood-toolchain.toml")).text());
    toolchainPinOk = /^[0-9a-f]{40}$/.test(toolchain.blood.revision);
  } catch {
    toolchainPinOk = false;
  }
  const generated = modules.every((module) => Object.values(generateArtifacts(module)).every((content) => content.length > 0));
  const iosHost = await validateIosHost(root);
  const androidHost = await validateAndroidHost(root);
  const androidToolchain = await probeAndroidToolchain(androidHost.config.minSdk);
  const checks = [
    { name: "manifest", ok: await Bun.file(join(root, "blood.mobile.toml")).exists() },
    { name: "blood_package", ok: await Bun.file(join(root, "package.blood")).exists() && await Bun.file(join(root, "package.lock")).exists() },
    { name: "toolchain_pin", ok: toolchainPinOk },
    { name: "module_schemas", ok: modules.length > 0 || root !== toolRoot, count: modules.length },
    { name: "codegen", ok: generated },
    { name: "ios_host", ok: iosHost.ok, errors: iosHost.errors },
    { name: "android_host", ok: androidHost.ok, errors: androidHost.errors },
    {
      name: "android_sdk",
      ok: androidToolchain.sdk.available,
      detail: androidToolchain.sdk.available
        ? `platform=android-${androidToolchain.sdk.platformApi}, build_tools=${androidToolchain.sdk.buildToolsVersion}`
        : "optional unless building Android host",
    },
    {
      name: "android_ndk",
      ok: androidToolchain.ndk.available,
      detail: androidToolchain.ndk.available
        ? `source=${androidToolchain.ndk.source}, cc=${androidToolchain.ndk.cc}`
        : `missing: ${androidToolchain.ndk.missing.join(", ")}`,
    },
    { name: "blood_compiler", ok: bloodCompiler() !== undefined, detail: "optional during bootstrap" },
    { name: "repository_hygiene", ok: blockedFiles.length === 0, blocked_files: blockedFiles },
  ];
  const optionalChecks = new Set(["blood_compiler", "android_sdk", "android_ndk"]);
  const result = {
    ok: checks.every((check) => check.ok || optionalChecks.has(check.name)),
    project: root === toolRoot ? "blood-mobile" : await projectName(),
    checks,
  };
  output(result, json);
  return result.ok ? 0 : 1;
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
    const result = await scaffoldProject({ root: toolRoot, output: resolve(outputArg), ...(nameArg === undefined ? {} : { name: nameArg }) });
    output(result, json);
    return 0;
  } catch (error) {
    if (!(error instanceof InitError)) throw error;
    const failure = { ok: false, command: "init", code: error.code, message: error.message };
    if (json) output(failure, true);
    else console.error(`error[${error.code}]: ${error.message}`);
    return 2;
  }
}

async function codegen(args: readonly string[], json: boolean): Promise<number> {
  const modulePath = optionValue(args, "--module", join(existsSync(join(root, "modules")) ? root : toolRoot, "modules/haptics/module.json"));
  let schema: ModuleSchema;
  try {
    schema = await loadModuleSchema(modulePath);
  } catch (error) {
    const failure = { ok: false, command: "codegen", code: "E_MODULE_SCHEMA", message: `Cannot load module schema ${modulePath}: ${error instanceof Error ? error.message : String(error)}` };
    if (json) output(failure, true);
    else console.error(`error[E_MODULE_SCHEMA]: ${failure.message}`);
    return 2;
  }
  const artifacts = generateArtifacts(schema);
  const outputDirectory = args.includes("--out") ? optionValue(args, "--out", "") : "";

  if (outputDirectory.length > 0) {
    const directory = outputDirectory.startsWith("/") ? outputDirectory : join(root, outputDirectory);
    await mkdir(directory, { recursive: true });
    await Bun.write(join(directory, `${schema.name}.blood`), artifacts.blood);
    await Bun.write(join(directory, `${schema.name}.h`), artifacts.header);
    await Bun.write(join(directory, objcFileName(schema)), artifacts.objc);
    await Bun.write(join(directory, `${javaClassName(schema)}.java`), artifacts.java);
    await Bun.write(join(directory, `${schema.name}.fake.blood`), artifacts.fake);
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
    output({ ok: false, command: "release", code: "E_RELEASE_PROJECT", message: "bm release checks the Blood Mobile repository itself. To ship an app, use bm build --release." }, json);
    return 2;
  }
  const rootPackage = (await Bun.file(join(root, "package.json")).json()) as { version?: unknown };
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
    "modules/haptics/package.json",
  ];
  const workspaceVersions = await Promise.all(
    workspacePackagePaths.map(async (path) => {
      const packageJson = (await Bun.file(join(root, path)).json()) as { version?: unknown };
      return { path, version: packageJson.version };
    }),
  );
  let toolchainPinOk = false;
  try {
    toolchainPinOk = /^[0-9a-f]{40}$/.test(parseToolchainManifest(await Bun.file(join(root, "blood-toolchain.toml")).text()).blood.revision);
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
      ok: await Bun.file(join(root, "LICENSE")).exists(),
    },
    {
      name: "mobile_manifest",
      ok: await Bun.file(join(root, "blood.mobile.toml")).exists(),
    },
    {
      name: "blood_package",
      ok: await Bun.file(join(root, "package.blood")).exists() && await Bun.file(join(root, "package.lock")).exists(),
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
    project: "blood-mobile",
    version,
    checks,
    dry_run: dryRun,
    manifest_path: manifestPath,
    ...(dryRun || manifestPath !== null ? { manifest } : {}),
  };
  output(result, json);
  return result.ok ? 0 : 1;
}

async function dev(args: readonly string[], json: boolean): Promise<number> {
  const fail = (code: string, message: string): number => {
    if (json) output({ ok: false, command: "dev", code, message }, true);
    else console.error(`error[${code}]: ${message}`);
    return 2;
  };
  const platform = optionValue(args, "--platform", "");
  if (platform !== "ios" && platform !== "android") return fail("E_USAGE", "bm dev needs --platform ios or --platform android");
  const compiler = bloodCompiler();
  if (compiler === undefined || !(await Bun.file(compiler).exists())) {
    return fail("E_COMPILER_UNAVAILABLE", "Blood compiler not found. Install the pinned toolchain or set BLOOD_BIN.");
  }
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
  const target = optionValue(args, "--target", "");
  try {
    await runDev({ root, compiler, platform, report, signal: stop.signal, ...(target === "" ? {} : { target }) });
    return 0;
  } catch (error) {
    fail("E_DEV_START", error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function showGuide(args: string[], json: boolean): Promise<number> {
  const asked = optionValue(args, "--topic", "");
  const topics = await guideTopics(root);
  const text = await guide(root, asked === "" ? "basics" : asked);
  if (text === null) throw new UsageError("E_USAGE", `No guide called ${asked}. Topics: ${topics.map(({ name }) => name).join(", ")}`, "guide");
  if (json) {
    output({ ok: true, command: "guide", topic: asked === "" ? "basics" : asked, text, ...(asked === "" ? { topics } : {}) }, true);
  } else {
    console.log(text);
    if (asked === "") console.log(`## More\n${topics.map(({ name, summary }) => `  bm guide ${name.padEnd(14)} ${summary}`).join("\n")}`);
  }
  return 0;
}

async function help(command: Parameters<typeof helpData>[0], json: boolean): Promise<number> {
  if (json) output({ ok: true, command: "help", commands: helpData(command) }, true);
  else console.log(helpText(command));
  return 0;
}

async function main(): Promise<number> {
  const argv = Bun.argv.slice(2);
  const json = argv.includes("--json");
  try {
    const invocation = parseInvocation(argv);
    if (invocation.kind === "version") {
      const manifest = (await Bun.file(join(import.meta.dir, "../package.json")).json()) as { version: string };
      if (json) output({ ok: true, command: "version", version: manifest.version }, true);
      else console.log(manifest.version);
      return 0;
    }
    if (invocation.kind === "help") return help(invocation.command, json);
    const args = optionArgs(invocation.options);
    const buildCtx = { root, toolRoot, projectName, optionValue, output };
    const benchCtx = { root, toolRoot, optionValue, output };
    if (invocation.command === "doctor") return doctor(json);
    if (invocation.command === "init") return init(args, json);
    if (invocation.command === "guide") return showGuide(args, json);
    if (invocation.command === "inspect") return inspect(json);
    if (invocation.command === "codegen") return codegen(args, json);
    if (invocation.command === "build") return runBuildCommand(buildCtx, args, json);
    if (invocation.command === "run") return runHostAppCommand(buildCtx, args, json);
    if (invocation.command === "dev") return dev(args, json);
    if (invocation.command === "bench") return runBenchCommand(benchCtx, args, json);
    if (invocation.command === "release") return releaseCheck(args, json);
  } catch (error) {
    if (error instanceof UsageError) {
      const failure = { ok: false, ...(error.command === null ? {} : { command: error.command }), code: error.code, message: error.message };
      if (json) output(failure, true);
      else console.error(`error[${error.code}]: ${error.message}`);
      return 2;
    }
    throw error;
  }
  return 2;
}

process.exitCode = await main();
