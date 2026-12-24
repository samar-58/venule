#!/usr/bin/env bun
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { helpData, helpText, parseInvocation, UsageError, type ParsedOptions } from "./args.ts";
import { validateModuleSchema, type ModuleSchema } from "../../../runtime/bridge/src/index.ts";
import {
  BENCH_PROTOCOL,
  BLOOD_BENCH_EVENT_PREFIX,
  BLOOD_BENCH_META_PREFIX,
  BenchError,
  benchmark,
  compareReports,
  evaluateBench,
  ingestHostTrace,
  validateReport,
  validateThresholds,
  validateTrace,
  type BenchReport,
  type BenchThresholds,
  type BenchTrace,
  type HostTraceSource,
  type IngestFormat,
  type IngestTraceResult,
  type TraceBuildMode,
  type TracePlatform,
  type TraceProvenanceInput,
} from "../../bench/src/index.ts";
import { generateArtifacts } from "../../codegen/src/index.ts";
import {
  androidBuildEnv,
  ensureDebugKey,
  KEYSTORE_PASSWORD_ENV,
  packApk,
  compileAndroidJava,
  packageAndroidResources,
  probeAndroidToolchain,
  signApk,
  type AndroidSigningKey,
  stageAndroidCdylibPackage,
  validateAndroidHost,
} from "./android.ts";
import { guide, guideTopics } from "./guide.ts";
import { runDev, type DevEvent } from "./dev.ts";
import { captureHostTrace, type CaptureTargetInfo } from "./capture.ts";
import {
  createReleaseManifest,
  validateIosHost,
  writeReleaseManifest,
} from "./release.ts";
import { InitError, scaffoldProject } from "./init.ts";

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
  const name = (await manifest.exists()) ? /^name\s*=\s*"([^"]+)"/m.exec(await manifest.text())?.[1] : undefined;
  return name ?? "blood-mobile";
}

async function hostExecutable(args: readonly string[]): Promise<string> {
  const name = root === toolRoot ? "blood-mobile-counter" : await projectName();
  return resolve(root, optionValue(args, "--out", join("build", name)));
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
  const toolchain = await Bun.file(join(root, "blood-toolchain.toml")).text();
  const generated = modules.every((module) => Object.values(generateArtifacts(module)).every((content) => content.length > 0));
  const androidHost = await validateAndroidHost(root);
  const androidToolchain = await probeAndroidToolchain(androidHost.config.minSdk);
  const checks = [
    { name: "manifest", ok: await Bun.file(join(root, "blood.mobile.toml")).exists() },
    { name: "blood_package", ok: await Bun.file(join(root, "package.blood")).exists() && await Bun.file(join(root, "package.lock")).exists() },
    { name: "toolchain_pin", ok: /revision\s*=\s*"[0-9a-f]{40}"/.test(toolchain) },
    { name: "module_schemas", ok: modules.length > 0 || root !== toolRoot, count: modules.length },
    { name: "codegen", ok: generated },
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
  const modules = await loadModuleSchemas();
  const androidHost = await validateAndroidHost(root);
  output(
    {
      protocol: 1,
      renderer: "blood.pkg.ui",
      hostBoundary: "typed-c-abi",
      hosts: {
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
    await Bun.write(join(directory, `${schema.name}.swift`), artifacts.swift);
    await Bun.write(join(directory, `${schema.name}.kt`), artifacts.kotlin);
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

/** $BLOOD_BIN, then PATH, then where Blood installs itself, which many shells don't have on PATH. */
function bloodCompiler(): string | undefined {
  if (Bun.env.BLOOD_BIN) return Bun.env.BLOOD_BIN;
  return Bun.which("blood") ?? Bun.which(join(homedir(), ".blood/bin/blood")) ?? undefined;
}

function parsedCompilerOutput(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

async function buildAndroid(args: readonly string[], json: boolean): Promise<number> {
  const validation = await validateAndroidHost(root);
  if (!validation.ok) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_ANDROID_HOST_INVALID",
        errors: validation.errors,
      },
      json,
    );
    return 1;
  }

  const config = validation.config;
  const toolchain = await probeAndroidToolchain(config.minSdk);
  const outRootArg = optionValue(args, "--out", join(root, "build/android"));
  const outDir = outRootArg.startsWith("/") ? outRootArg : join(root, outRootArg);
  const verifyHostOnly = args.includes("--verify-host");
  const release = args.includes("--release");
  const keystore = optionValue(args, "--keystore", "");
  const signingError = (message: string): number => {
    output({ ok: false, command: "build", platform: "android", code: "E_ANDROID_SIGNING", message }, json);
    return 1;
  };
  if (keystore !== "" && !verifyHostOnly) {
    if (!(await Bun.file(resolve(root, keystore)).exists())) return signingError(`Keystore not found: ${keystore}`);
    if (!Bun.env[KEYSTORE_PASSWORD_ENV]) return signingError(`Set ${KEYSTORE_PASSWORD_ENV} to the keystore password.`);
  }

  if (!toolchain.sdk.available) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_ANDROID_SDK_UNAVAILABLE",
        message: `Android SDK (API ${config.minSdk}+ with build-tools aapt2) not found. Set ANDROID_HOME or ANDROID_SDK_ROOT.`,
        sdk: toolchain.sdk,
        ndk: toolchain.ndk,
      },
      json,
    );
    return 2;
  }

  const resources = await packageAndroidResources(root, toolchain.sdk, outDir, config.libName);
  if (!resources.ok) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_ANDROID_RESOURCE_PACKAGING",
        message: resources.stderr ?? "Failed to package Android manifest and resources via aapt2.",
        sdk: toolchain.sdk,
      },
      json,
    );
    return 1;
  }

  let staged = null;
  let stageError: string | null = null;
  try {
    staged = await stageAndroidCdylibPackage(root, join(outDir, "cdylib-pkg"), config, Bun.env, release);
  } catch (error) {
    stageError = error instanceof Error ? error.message : String(error);
  }

  if (verifyHostOnly) {
    const ok = resources.ok && staged !== null;
    output(
      {
        ok,
        command: "build",
        platform: "android",
        mode: "verify-host",
        host: config,
        sdk: toolchain.sdk,
        ndk: toolchain.ndk,
        resources,
        staged,
        stage_error: stageError,
      },
      json,
    );
    return ok ? 0 : 1;
  }

  const compiler = bloodCompiler();
  if (compiler === undefined) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_COMPILER_UNAVAILABLE",
        message: "Blood compiler not found. Install the pinned toolchain or set BLOOD_BIN.",
        sdk: toolchain.sdk,
        ndk: toolchain.ndk,
        resources,
        staged,
      },
      json,
    );
    return 2;
  }

  if (!staged) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_ANDROID_HOST_STAGE",
        message: stageError ?? "Failed to stage Blood Android native host sources from locked pkg/ui.",
      },
      json,
    );
    return 1;
  }

  const ndkCc = toolchain.ndk.cc;
  if (!toolchain.ndk.available || ndkCc === null) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_ANDROID_NDK_UNAVAILABLE",
        message:
          `Complete Android NDK (API ${config.minSdk}+) not found (${toolchain.ndk.missing.join(", ")}). ` +
          "Install an NDK under $ANDROID_HOME/ndk or set ANDROID_NDK_HOME / BLOOD_CC.",
        sdk: toolchain.sdk,
        ndk: toolchain.ndk,
        resources,
        staged,
      },
      json,
    );
    return 2;
  }

  const abi = config.abis[0] ?? "arm64-v8a";
  const abiDir = join(outDir, "apk-stage/lib", abi);
  await mkdir(abiDir, { recursive: true });
  const soPath = join(abiDir, `lib${config.libName}.so`);

  const checkProc = Bun.spawn([compiler, "--json", "check"], {
    cwd: staged.stageDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [checkOut, checkErr, checkExit] = await Promise.all([
    new Response(checkProc.stdout).text(),
    new Response(checkProc.stderr).text(),
    checkProc.exited,
  ]);
  if (checkExit !== 0) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_BLOOD_CHECK_FAILED",
        compiler,
        compiler_result: parsedCompilerOutput(checkOut),
        stderr: checkErr.trim() || null,
      },
      json,
    );
    return checkExit || 1;
  }

  const buildProc = Bun.spawn(
    [compiler, "--json", "build", "--frozen", ...(release ? ["--release"] : []), "--emit", "cdylib", "--target", config.bloodTarget, "-o", soPath],
    {
      cwd: staged.stageDir,
      env: androidBuildEnv(root, ndkCc),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [buildOut, buildErr, buildExit] = await Promise.all([
    new Response(buildProc.stdout).text(),
    new Response(buildProc.stderr).text(),
    buildProc.exited,
  ]);
  if (buildExit !== 0) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_ANDROID_CDYLIB_BUILD_FAILED",
        compiler,
        library: soPath,
        compiler_result: parsedCompilerOutput(buildOut),
        stderr: buildErr.trim() || null,
      },
      json,
    );
    return buildExit || 1;
  }

  let finalApk = join(outDir, `${config.libName}-${toolchain.sdk.zipalign ? "aligned" : "unsigned"}.apk`);
  try {
    await compileAndroidJava(root, toolchain.sdk, config.minSdk, join(outDir, "apk-stage"));
    await packApk(toolchain.sdk, resources.apkPath!, join(outDir, "apk-stage"), ["classes.dex", `lib/${abi}/lib${config.libName}.so`], finalApk);
  } catch (error) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_ANDROID_APK_PACKAGING",
        message: error instanceof Error ? error.message : String(error),
      },
      json,
    );
    return 1;
  }

  // Debug builds install straight away with the shared debug key. A release build is only ever
  // signed with a key the developer names, so it can't ship under the debug key by accident.
  let signing: AndroidSigningKey["kind"] | null = null;
  if (keystore !== "" || !release) {
    if (!toolchain.sdk.zipalign || !toolchain.sdk.apksigner) {
      if (keystore !== "") return signingError("Signing needs zipalign and apksigner from Android build-tools.");
    } else {
      try {
        const alias = optionValue(args, "--key-alias", "");
        const key: AndroidSigningKey = keystore === ""
          ? await ensureDebugKey()
          : { kind: "custom", keystore: resolve(root, keystore), ...(alias === "" ? {} : { alias }) };
        const signedApk = join(outDir, `${config.libName}-${release ? "release" : "debug"}.apk`);
        await signApk(toolchain.sdk.apksigner, key, finalApk, signedApk);
        finalApk = signedApk;
        signing = key.kind;
      } catch (error) {
        return signingError(error instanceof Error ? error.message : String(error));
      }
    }
  }

  output(
    {
      ok: true,
      command: "build",
      platform: "android",
      compiler,
      library: soPath,
      artifact: finalApk,
      mode: release ? "release" : "debug",
      signing,
      sdk: toolchain.sdk,
      ndk: toolchain.ndk,
      compiler_result: parsedCompilerOutput(buildOut),
      stderr: buildErr.trim() || null,
    },
    json,
  );
  return 0;
}

async function buildIos(args: readonly string[], json: boolean): Promise<number> {
  const compiler = bloodCompiler();
  if (compiler === undefined || !(await Bun.file(compiler).exists())) {
    output({ ok: false, command: "build", platform: "ios", code: "E_COMPILER_UNAVAILABLE", message: "Blood compiler not found. Install the pinned toolchain or set BLOOD_BIN." }, json);
    return 2;
  }
  const device = args.includes("--device");
  const release = args.includes("--release");
  const outDir = resolve(root, optionValue(args, "--out", device ? "build/ios-device" : "build/ios"));
  const proc = Bun.spawn([join(root, "ios/build.sh"), device ? "device" : "app", outDir], {
    cwd: root,
    env: { ...Bun.env, BLOOD_BIN: compiler, BLOOD_IOS_RELEASE: release ? "1" : "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const artifact = join(outDir, "BloodMobile.app");
  output(
    {
      ok: exitCode === 0,
      command: "build",
      platform: "ios",
      target: device ? "device" : "simulator",
      mode: release ? "release" : "debug",
      ...(exitCode === 0
        ? { artifact, signed: stdout.includes("signed: yes") }
        : { code: "E_IOS_BUILD_FAILED", message: stderr.trim() || stdout.trim() }),
    },
    json,
  );
  return exitCode;
}

async function build(args: readonly string[], json: boolean): Promise<number> {
  const platform = args.includes("--android") ? "android" : optionValue(args, "--platform", "host");
  const misplaced = [
    ...(platform === "ios" ? [] : ["--device"]),
    ...(platform === "android" ? [] : ["--keystore", "--key-alias"]),
  ].find((name) => args.includes(name));
  if (misplaced !== undefined) {
    const message = `${misplaced} requires --platform ${misplaced === "--device" ? "ios" : "android"}`;
    if (json) output({ ok: false, command: "build", code: "E_USAGE", message }, true);
    else console.error(`error[E_USAGE]: ${message}`);
    return 2;
  }
  if (args.includes("--verify-host") && !args.includes("--android") && optionValue(args, "--platform", "") !== "android") {
    if (json) output({ ok: false, command: "build", code: "E_USAGE", message: "--verify-host requires the android platform" }, true);
    else console.error("error[E_USAGE]: --verify-host requires the android platform");
    return 2;
  }
  const named = optionValue(args, "--platform", "android");
  if (args.includes("--android") && named !== "android") {
    if (json) output({ ok: false, command: "build", code: "E_USAGE", message: `--android conflicts with --platform ${named}` }, true);
    else console.error(`error[E_USAGE]: --android conflicts with --platform ${named}`);
    return 2;
  }
  if (platform === "android") return buildAndroid(args, json);
  if (platform === "ios") return buildIos(args, json);

  const compiler = bloodCompiler();
  if (compiler === undefined || !(await Bun.file(compiler).exists())) {
    output(
      {
        ok: false,
        code: "E_COMPILER_UNAVAILABLE",
        message: "Blood compiler not found. Install the pinned toolchain or set BLOOD_BIN.",
      },
      json,
    );
    return 2;
  }

  const artifactPath = await hostExecutable(args);
  const checkProcess = Bun.spawn([compiler, "--json", "check"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [checkStdout, checkStderr, checkExitCode] = await Promise.all([
    new Response(checkProcess.stdout).text(),
    new Response(checkProcess.stderr).text(),
    checkProcess.exited,
  ]);
  if (checkExitCode !== 0) {
    const result = {
      ok: false,
      command: "build",
      code: "E_BLOOD_CHECK_FAILED",
      compiler,
      artifact: artifactPath,
      compiler_result: parsedCompilerOutput(checkStdout),
      stderr: checkStderr.trim() || null,
    };
    output(result, json);
    return checkExitCode || 1;
  }
  const release = args.includes("--release") ? ["--release"] : [];
  const process = Bun.spawn([compiler, "--json", "build", "--frozen", ...release, "-o", artifactPath], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  const result = {
    ok: exitCode === 0,
    command: "build",
    compiler,
    artifact: artifactPath,
    compiler_result: parsedCompilerOutput(stdout),
    stderr: stderr.trim() || null,
  };
  if (json) {
    output(result, true);
  } else {
    if (stdout.trim().length > 0) console.log(stdout.trim());
    if (stderr.trim().length > 0) console.error(stderr.trim());
    console.log(result.ok ? `Built ${artifactPath}` : `Blood build failed with exit code ${exitCode}`);
  }
  return result.ok ? 0 : exitCode || 1;
}

function optionArgs(options: ParsedOptions): string[] {
  const args: string[] = [];
  for (const [name, value] of options.values) args.push(name, value);
  for (const flag of options.flags) if (flag !== "--json") args.push(flag);
  return args;
}

async function runCommand(args: readonly string[], json: boolean): Promise<number> {
  const compiler = bloodCompiler();
  if (compiler === undefined || !(await Bun.file(compiler).exists())) {
    output({ ok: false, command: "run", code: "E_COMPILER_UNAVAILABLE", message: "Blood compiler not found. Install the pinned toolchain or set BLOOD_BIN." }, json);
    return 2;
  }
  const artifactPath = await hostExecutable(args);
  const check = Bun.spawn([compiler, "--json", "check"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [checkStdout, checkStderr, checkExit] = await Promise.all([
    new Response(check.stdout).text(), new Response(check.stderr).text(), check.exited,
  ]);
  if (checkExit !== 0) {
    output({ ok: false, command: "run", code: "E_BLOOD_CHECK_FAILED", compiler, artifact: artifactPath, compiler_result: parsedCompilerOutput(checkStdout), stderr: checkStderr.trim() || null }, json);
    return checkExit || 1;
  }
  const buildProcess = Bun.spawn([compiler, "--json", "build", "--frozen", "-o", artifactPath], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [buildStdout, buildStderr, buildExit] = await Promise.all([
    new Response(buildProcess.stdout).text(), new Response(buildProcess.stderr).text(), buildProcess.exited,
  ]);
  if (buildExit !== 0) {
    output({ ok: false, command: "run", code: "E_BLOOD_BUILD_FAILED", compiler, artifact: artifactPath, compiler_result: parsedCompilerOutput(buildStdout), stderr: buildStderr.trim() || null }, json);
    return buildExit || 1;
  }
  const app = Bun.spawn([artifactPath], { cwd: root, stdin: "inherit", stdout: json ? "pipe" : "inherit", stderr: json ? "pipe" : "inherit" });
  if (!json) {
    console.error(`Running ${artifactPath}`);
    return app.exited;
  }
  const [stdout, stderr, exitCode] = await Promise.all([new Response(app.stdout).text(), new Response(app.stderr).text(), app.exited]);
  output({ ok: exitCode === 0, command: "run", ...(exitCode === 0 ? {} : { code: "E_APP_EXIT", message: `App exited with code ${exitCode}` }), compiler, artifact: artifactPath, app: { exit_code: exitCode, signal: app.signalCode, stdout, stderr } }, true);
  return exitCode;
}

function benchPath(args: readonly string[], name: string): string | undefined {
  if (!args.includes(name)) return undefined;
  const value = optionValue(args, name, "");
  if (value.length === 0 || value.startsWith("--")) {
    throw new BenchError("E_BENCH_INPUT", `${name} requires a path`);
  }
  return value.startsWith("/") ? value : join(root, value);
}

async function loadTrace(path: string): Promise<BenchTrace> {
  let value: unknown;
  try {
    value = await Bun.file(path).json();
  } catch {
    throw new BenchError("E_BENCH_TRACE", `Trace is not readable JSON: ${path}`);
  }
  return validateTrace(value);
}

async function loadBaseline(path: string): Promise<BenchReport> {
  let value: unknown;
  try {
    value = await Bun.file(path).json();
  } catch {
    throw new BenchError("E_BENCH_BASELINE", `Baseline is not readable JSON: ${path}`);
  }
  return validateReport(value);
}

async function loadThresholds(path: string): Promise<BenchThresholds> {
  let value: unknown;
  try {
    value = await Bun.file(path).json();
  } catch {
    throw new BenchError("E_BENCH_THRESHOLDS", `Thresholds file is not readable JSON: ${path}`);
  }
  return validateThresholds(value);
}

async function artifactSize(path: string): Promise<number> {
  const artifact = await stat(path).catch(() => undefined);
  if (!artifact?.isFile()) {
    throw new BenchError("E_BENCH_ARTIFACT", `Artifact is not a file: ${path}`);
  }
  return artifact.size;
}

function benchOption(args: readonly string[], name: string): string | undefined {
  if (!args.includes(name)) return undefined;
  const value = optionValue(args, name, "");
  if (value.length === 0 || value.startsWith("--")) {
    throw new BenchError("E_BENCH_INPUT", `${name} requires a value`);
  }
  return value;
}

function benchPositiveIntOption(args: readonly string[], name: string): number | undefined {
  const raw = benchOption(args, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new BenchError("E_BENCH_INPUT", `${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new BenchError("E_BENCH_INPUT", `${name} must be a positive integer`);
  }
  return value;
}

function benchNonNegativeBigIntOption(args: readonly string[], name: string): bigint | undefined {
  const raw = benchOption(args, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new BenchError("E_BENCH_INPUT", `${name} must be a non-negative integer`);
  }
  return BigInt(raw);
}

function benchProvenanceOptions(args: readonly string[]): TraceProvenanceInput {
  const source = benchOption(args, "--source") as HostTraceSource | undefined;
  const platform = benchOption(args, "--platform") as TracePlatform | undefined;
  const device = benchOption(args, "--device");
  const os_version = benchOption(args, "--os-version");
  const app = benchOption(args, "--app");
  const build_mode = benchOption(args, "--build-mode") as TraceBuildMode | undefined;
  const clock = benchOption(args, "--clock");
  const captured_at = benchOption(args, "--captured-at");
  const frame_budget_us = benchPositiveIntOption(args, "--frame-budget-us");
  return {
    ...(source === undefined ? {} : { source }),
    ...(platform === undefined ? {} : { platform }),
    ...(device === undefined ? {} : { device }),
    ...(os_version === undefined ? {} : { os_version }),
    ...(app === undefined ? {} : { app }),
    ...(build_mode === undefined ? {} : { build_mode }),
    ...(clock === undefined ? {} : { clock }),
    ...(captured_at === undefined ? {} : { captured_at }),
    ...(frame_budget_us === undefined ? {} : { frame_budget_us }),
  };
}

async function loadRawText(path: string, code: string, label: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new BenchError(code, `${label} not found: ${path}`);
  }
  try {
    return await file.text();
  } catch (error) {
    throw new BenchError(code, `${label} is not readable: ${path} (${error instanceof Error ? error.message : String(error)})`);
  }
}

async function bench(args: readonly string[], json: boolean): Promise<number> {
  try {
    const tracePath = benchPath(args, "--trace");
    const ingestPath = benchPath(args, "--ingest");
    const capturePlatform = benchOption(args, "--capture") as TracePlatform | undefined;
    const format = benchOption(args, "--format") as IngestFormat | undefined;
    const target = benchOption(args, "--target");
    const hostTracePath = benchOption(args, "--host-trace-path");
    const logWindow = benchOption(args, "--log-window");
    const launchAtNs = benchNonNegativeBigIntOption(args, "--launch-at-ns");
    const meminfoPath = benchPath(args, "--meminfo");
    const traceOutPath = benchPath(args, "--trace-out");
    const artifactPath = benchPath(args, "--artifact");
    const baselinePath = benchPath(args, "--baseline");
    const thresholdsPath = benchPath(args, "--thresholds");
    const outPath = benchPath(args, "--out");
    const failOnRegression = args.includes("--fail-on-regression");
    const provenance = benchProvenanceOptions(args);

    const traceInputs = [tracePath !== undefined, ingestPath !== undefined, capturePlatform !== undefined].filter(Boolean).length;
    if (traceInputs > 1) {
      throw new BenchError("E_BENCH_INPUT", "Specify only one of --trace, --ingest, or --capture");
    }
    if (traceInputs === 0 && artifactPath === undefined) {
      throw new BenchError("E_BENCH_INPUT", "Provide --trace, --ingest, --capture, --artifact, or a trace with --artifact");
    }

    const usingIngestOrCapture = ingestPath !== undefined || capturePlatform !== undefined;
    const hasProvenanceOptions = Object.keys(provenance).length > 0;
    if (!usingIngestOrCapture && (format !== undefined || hasProvenanceOptions || launchAtNs !== undefined || traceOutPath !== undefined)) {
      throw new BenchError(
        "E_BENCH_INPUT",
        "Ingestion provenance, --format, --launch-at-ns, and --trace-out require --ingest or --capture",
      );
    }
    if (capturePlatform === undefined && (target !== undefined || hostTracePath !== undefined || logWindow !== undefined)) {
      throw new BenchError("E_BENCH_INPUT", "--target, --host-trace-path, and --log-window require --capture");
    }
    if (logWindow !== undefined && capturePlatform !== "ios") {
      throw new BenchError("E_BENCH_INPUT", "--log-window is only supported with --capture ios");
    }
    if (meminfoPath !== undefined && ingestPath === undefined) {
      throw new BenchError("E_BENCH_INPUT", "--meminfo requires --ingest");
    }
    if (failOnRegression && baselinePath === undefined) {
      throw new BenchError("E_BENCH_INPUT", "--fail-on-regression requires --baseline");
    }

    let trace: BenchTrace | undefined;
    let ingestion: IngestTraceResult | undefined;
    let captureTarget: CaptureTargetInfo | undefined;

    if (tracePath !== undefined) {
      trace = await loadTrace(tracePath);
    } else if (ingestPath !== undefined) {
      const rawText = await loadRawText(ingestPath, "E_BENCH_INGEST", "Host trace input");
      const meminfoText =
        meminfoPath === undefined ? undefined : await loadRawText(meminfoPath, "E_BENCH_INGEST", "Meminfo input");
      ingestion = ingestHostTrace(rawText, {
        ...(format === undefined ? {} : { format }),
        ...(hasProvenanceOptions ? { provenance } : {}),
        ...(launchAtNs === undefined ? {} : { launchAtNs }),
        ...(meminfoText === undefined ? {} : { meminfoText }),
      });
      trace = ingestion.trace;
    } else if (capturePlatform !== undefined) {
      const captured = await captureHostTrace({
        root,
        platform: capturePlatform,
        ...(target === undefined ? {} : { target }),
        ...(format === undefined ? {} : { format }),
        ...(hostTracePath === undefined ? {} : { hostTracePath }),
        ...(logWindow === undefined ? {} : { logWindow }),
        ...(hasProvenanceOptions ? { provenance } : {}),
        ...(launchAtNs === undefined ? {} : { launchAtNs }),
      });
      ingestion = captured.ingestion;
      captureTarget = captured.target;
      trace = captured.ingestion.trace;
    }

    if (traceOutPath !== undefined && trace !== undefined) {
      if (ingestPath !== undefined && traceOutPath === ingestPath) {
        throw new BenchError("E_BENCH_OUTPUT", "--trace-out cannot overwrite --ingest");
      }
      if (baselinePath !== undefined && traceOutPath === baselinePath) {
        throw new BenchError("E_BENCH_OUTPUT", "--trace-out cannot overwrite --baseline");
      }
      if (outPath !== undefined && traceOutPath === outPath) {
        throw new BenchError("E_BENCH_OUTPUT", "--trace-out cannot be the same path as --out");
      }
      try {
        await mkdir(dirname(traceOutPath), { recursive: true });
        await Bun.write(traceOutPath, `${JSON.stringify(trace, null, 2)}\n`);
      } catch (error) {
        throw new BenchError(
          "E_BENCH_OUTPUT",
          `Normalized trace is not writable: ${traceOutPath} (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }

    const report = benchmark({
      trace,
      artifactBytes: artifactPath === undefined ? undefined : await artifactSize(artifactPath),
    });
    const baseline = baselinePath === undefined ? undefined : await loadBaseline(baselinePath);
    const thresholds = thresholdsPath === undefined ? undefined : await loadThresholds(thresholdsPath);

    const comparison = baseline === undefined ? undefined : compareReports(baseline, report);
    const evaluation =
      thresholds === undefined ? undefined : evaluateBench({ report, thresholds, baseline, comparison });

    const thresholdFailed = evaluation !== undefined && !evaluation.passed;
    const regressionFailed =
      failOnRegression && comparison !== undefined && (!comparison.comparable || comparison.regressed.length > 0);
    const failed = thresholdFailed || regressionFailed;

    if (outPath !== undefined) {
      if (baselinePath !== undefined && outPath === baselinePath && (failOnRegression || thresholds !== undefined)) {
        throw new BenchError("E_BENCH_OUTPUT", "--out cannot overwrite --baseline while a gate is active");
      }
      try {
        await mkdir(dirname(outPath), { recursive: true });
        await Bun.write(outPath, `${JSON.stringify(report, null, 2)}\n`);
      } catch (error) {
        throw new BenchError("E_BENCH_OUTPUT", `Benchmark report is not writable: ${outPath} (${error instanceof Error ? error.message : String(error)})`);
      }
    }

    const payload = {
      ok: !failed,
      command: "bench",
      ...(failed ? { code: thresholdFailed ? "E_BENCH_GATE_FAILED" : "E_BENCH_REGRESSION" } : {}),
      ...report,
      ...(ingestion === undefined
        ? {}
        : {
            ingestion: {
              format: ingestion.format,
              events_ingested: ingestion.events_ingested,
              lines_scanned: ingestion.lines_scanned,
              warnings: ingestion.warnings,
              ...(traceOutPath === undefined ? {} : { trace_output: traceOutPath }),
            },
          }),
      ...(captureTarget === undefined ? {} : { capture_target: captureTarget }),
      ...(outPath === undefined ? {} : { output: outPath }),
      ...(comparison === undefined ? {} : { comparison }),
      ...(evaluation === undefined ? {} : { evaluation }),
    };

    output(payload, json);
    return failed ? 1 : 0;
  } catch (error) {
    if (!(error instanceof BenchError)) throw error;
    const failure = { ok: false, command: "bench", code: error.code, message: error.message };
    if (json) output(failure, true);
    else console.error(`error[${error.code}]: ${error.message}`);
    return 2;
  }
}

async function verifyBenchHarness(): Promise<ReleaseCheck> {
  try {
    const trace = await loadTrace(join(toolRoot, "tools/bench/fixtures/counter.trace.json"));
    const baseline = await loadBaseline(join(toolRoot, "tools/bench/fixtures/counter.baseline.synthetic.json"));
    const thresholds = await loadThresholds(join(toolRoot, "tools/bench/fixtures/counter.thresholds.synthetic.json"));

    const firstReport = benchmark({ trace });
    const secondReport = benchmark({ trace });
    const firstComparison = compareReports(baseline, firstReport);
    const secondComparison = compareReports(baseline, secondReport);
    const firstEvaluation = evaluateBench({ report: firstReport, thresholds, baseline, comparison: firstComparison });
    const secondEvaluation = evaluateBench({ report: secondReport, thresholds, baseline, comparison: secondComparison });

    const deviceGuard = validateThresholds({
      protocol: BENCH_PROTOCOL,
      label: "device-release-guard",
      synthetic: false,
      allowed_sources: ["device"],
      require_complete: true,
      require_capture_metadata: true,
      metrics: { "startup.value": { max: 100000 } },
    });
    const guardEvaluation = evaluateBench({ report: firstReport, thresholds: deviceGuard });

    let syntheticIngestRejected = false;
    try {
      ingestHostTrace(
        [
          `${BLOOD_BENCH_META_PREFIX} ${JSON.stringify({
            protocol: BENCH_PROTOCOL,
            source: "synthetic",
            frame_budget_us: 16667,
            capture: {
              platform: "ios",
              device: "Synthetic",
              os_version: "18.0",
              app: "blood-counter",
              build_mode: "debug",
              clock: "clock_uptime_raw",
              captured_at: "2026-12-23T00:00:00Z",
            },
          })}`,
          `${BLOOD_BENCH_EVENT_PREFIX} {"kind":"launch","at_us":0}`,
        ].join("\n"),
      );
    } catch (error) {
      syntheticIngestRejected = error instanceof BenchError && error.code === "E_BENCH_INGEST";
    }

    const deterministic =
      JSON.stringify(firstReport) === JSON.stringify(secondReport) &&
      JSON.stringify(firstComparison) === JSON.stringify(secondComparison) &&
      JSON.stringify(firstEvaluation) === JSON.stringify(secondEvaluation);

    const ok =
      deterministic &&
      trace.source === "synthetic" &&
      baseline.source === "synthetic" &&
      thresholds.synthetic &&
      firstComparison.comparable &&
      firstComparison.regressed.length === 0 &&
      firstEvaluation.passed &&
      !guardEvaluation.passed &&
      syntheticIngestRejected;

    return {
      name: "bench_harness",
      ok,
      detail: ok
        ? "synthetic fixture smoke gate and host trace ingestion guard verified (not device proof)"
        : "benchmark harness fixture gate failed verification",
    };
  } catch (error) {
    return {
      name: "bench_harness",
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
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
      ok: /revision\s*=\s*"[0-9a-f]{40}"/.test(await Bun.file(join(root, "blood-toolchain.toml")).text()),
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
    await verifyBenchHarness(),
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
    if (invocation.command === "doctor") return doctor(json);
    if (invocation.command === "init") return init(args, json);
    if (invocation.command === "guide") return showGuide(args, json);
    if (invocation.command === "inspect") return inspect(json);
    if (invocation.command === "codegen") return codegen(args, json);
    if (invocation.command === "build") return build(args, json);
    if (invocation.command === "run") return runCommand(args, json);
    if (invocation.command === "dev") return dev(args, json);
    if (invocation.command === "bench") return bench(args, json);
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
