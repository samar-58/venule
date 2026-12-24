import { homedir } from "node:os";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  androidBuildEnv,
  compileAndroidJava,
  ensureDebugKey,
  KEYSTORE_PASSWORD_ENV,
  packageAndroidResources,
  packApk,
  probeAndroidToolchain,
  signApk,
  stageAndroidCdylibPackage,
  validateAndroidHost,
  type AndroidSigningKey,
} from "../android.ts";

export interface BuildCommandContext {
  readonly root: string;
  readonly toolRoot: string;
  readonly projectName: () => Promise<string>;
  readonly optionValue: (args: readonly string[], name: string, fallback: string) => string;
  readonly output: (value: unknown, json: boolean) => void;
}

/** $BLOOD_BIN, then PATH, then where Blood installs itself, which many shells don't have on PATH. */
export function bloodCompiler(): string | undefined {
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

async function hostExecutable(ctx: BuildCommandContext, args: readonly string[]): Promise<string> {
  const name = ctx.root === ctx.toolRoot ? "blood-mobile-counter" : await ctx.projectName();
  return resolve(ctx.root, ctx.optionValue(args, "--out", join("build", name)));
}

async function buildAndroid(ctx: BuildCommandContext, args: readonly string[], json: boolean): Promise<number> {
  const { root, optionValue, output } = ctx;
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

async function buildIos(ctx: BuildCommandContext, args: readonly string[], json: boolean): Promise<number> {
  const { root, optionValue, output } = ctx;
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

export async function runBuildCommand(ctx: BuildCommandContext, args: readonly string[], json: boolean): Promise<number> {
  const { root, optionValue, output } = ctx;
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
  if (platform === "android") return buildAndroid(ctx, args, json);
  if (platform === "ios") return buildIos(ctx, args, json);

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

  const artifactPath = await hostExecutable(ctx, args);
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
  const proc = Bun.spawn([compiler, "--json", "build", "--frozen", ...release, "-o", artifactPath], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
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

export async function runHostAppCommand(ctx: BuildCommandContext, args: readonly string[], json: boolean): Promise<number> {
  const { root, output } = ctx;
  const compiler = bloodCompiler();
  if (compiler === undefined || !(await Bun.file(compiler).exists())) {
    output({ ok: false, command: "run", code: "E_COMPILER_UNAVAILABLE", message: "Blood compiler not found. Install the pinned toolchain or set BLOOD_BIN." }, json);
    return 2;
  }
  const artifactPath = await hostExecutable(ctx, args);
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
