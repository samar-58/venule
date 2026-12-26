import { cp, mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  packAab,
  packageAndroidProtoResources,
  packNativeDebugSymbols,
  signAab,
} from "../aab.ts";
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
  runTool,
  stripTool,
  validateAndroidHost,
  type AndroidSigningKey,
} from "../android.ts";
import { fetchPackages, findBlood, missingBlood } from "../blood.ts";
import { prepareAndroidBranding, prepareIosBranding } from "../branding.ts";
import { undeclaredFeatures } from "../declare.ts";
import { prepareAndroidLibraries, type AndroidLibraries } from "../libraries_android.ts";
import { prepareIosLibraries, type IosLibraries } from "../libraries_ios.ts";
import { parseMobileManifest } from "../manifest.ts";
import { type Picked, pickModules } from "../modules.ts";
import { isFile, readText, run } from "../sys.ts";

export interface BuildCommandContext {
  /** The app's folder, where results go and paths people type start. */
  readonly home: string;
  /** The whole project. */
  readonly root: string;
  readonly toolRoot: string;
  readonly projectName: () => Promise<string>;
  readonly optionValue: (args: readonly string[], name: string, fallback: string) => string;
  readonly output: (value: unknown, json: boolean) => void;
}

const UNDECLARED = "The app uses something it doesn't declare.";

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
  const name = ctx.root === ctx.toolRoot ? "venule-counter" : await ctx.projectName();
  return resolve(ctx.home, ctx.optionValue(args, "--out", join("build", name)));
}

async function buildAndroid(ctx: BuildCommandContext, args: readonly string[], json: boolean): Promise<number> {
  const { home, root, optionValue, output } = ctx;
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
  const toolchain = await probeAndroidToolchain(config.minSdk, process.env, config.targetSdk);
  const outDir = resolve(home, optionValue(args, "--out", "build/android"));
  const verifyHostOnly = args.includes("--verify-host");
  const release = args.includes("--release");
  const format = optionValue(args, "--format", "apk") as "apk" | "aab";
  const keystore = optionValue(args, "--keystore", "");
  const signingError = (message: string): number => {
    output({ ok: false, command: "build", platform: "android", code: "E_ANDROID_SIGNING", message }, json);
    return 1;
  };
  if (keystore !== "" && !verifyHostOnly) {
    if (!(await isFile(resolve(home, keystore)))) return signingError(`Keystore not found: ${keystore}`);
    if (!process.env[KEYSTORE_PASSWORD_ENV]) return signingError(`Set ${KEYSTORE_PASSWORD_ENV} to the keystore password.`);
  }

  let branding;
  let modules: Picked;
  try {
    const manifest = parseMobileManifest(await readText(join(root, "venule.toml")));
    modules = await pickModules(root, manifest);
    const missing = await undeclaredFeatures(root, manifest, "android");
    if (missing.length > 0) {
      output({ ok: false, command: "build", platform: "android", code: "E_UNDECLARED", message: UNDECLARED, errors: missing }, json);
      return 1;
    }
    branding = await prepareAndroidBranding(root, manifest, outDir);
  } catch (error) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_ANDROID_BRANDING",
        message: error instanceof Error ? error.message : String(error),
      },
      json,
    );
    return 1;
  }

  if (!toolchain.sdk.available) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_ANDROID_SDK_UNAVAILABLE",
        message: `Android SDK (API ${config.targetSdk}+ with build-tools aapt2) not found. ` +
          (toolchain.sdk.root === null
            ? "Set ANDROID_HOME or ANDROID_SDK_ROOT."
            : `Install it in Android Studio, or run: sdkmanager "platforms;android-${config.targetSdk}" "build-tools;${config.targetSdk}.0.0"`),
        sdk: toolchain.sdk,
        ndk: toolchain.ndk,
      },
      json,
    );
    return 2;
  }

  let libraries: AndroidLibraries | null;
  try {
    libraries = await prepareAndroidLibraries({ root, sdk: toolchain.sdk, minSdk: config.minSdk, abis: config.abis, outDir, staged: branding, release, modules });
  } catch (error) {
    output({ ok: false, command: "build", platform: "android", code: "E_ANDROID_LIBRARIES", message: error instanceof Error ? error.message : String(error) }, json);
    return 1;
  }
  const app = libraries?.staged ?? branding;
  const resources = await packageAndroidResources(root, toolchain.sdk, outDir, config.libName, false, app);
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

  const protoResources = format === "aab" && !verifyHostOnly
    ? await packageAndroidProtoResources(root, toolchain.sdk, outDir, config.libName, app)
    : null;
  if (protoResources !== null && !protoResources.ok) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_ANDROID_RESOURCE_PACKAGING",
        message: protoResources.stderr ?? "Failed to package Android protobuf resources for AAB via aapt2.",
        sdk: toolchain.sdk,
      },
      json,
    );
    return 1;
  }

  const compiler = await findBlood();
  let staged = null;
  let stageError: string | null = null;
  try {
    if (compiler !== null) await fetchPackages(root, compiler);
    staged = await stageAndroidCdylibPackage(root, join(outDir, "cdylib-pkg"), config, process.env, release);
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

  if (compiler === null) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_COMPILER_UNAVAILABLE",
        message: await missingBlood(root),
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

  const check = await run([compiler, "--json", "check"], { cwd: staged.stageDir });
  if (check.exitCode !== 0) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_BLOOD_CHECK_FAILED",
        compiler,
        compiler_result: parsedCompilerOutput(check.stdout),
        stderr: check.stderr.trim() || null,
      },
      json,
    );
    return check.exitCode || 1;
  }

  // A store turns the addresses in a crash report into names with the symbols, which people needn't download.
  const strip = release ? await stripTool(ndkCc) : null;
  const build = await run(
    [compiler, "--json", "build", "--frozen", ...(release ? ["--release"] : []), ...(strip === null ? [] : ["--symbols"]), "--emit", "cdylib", "--target", config.bloodTarget, "-o", soPath],
    { cwd: staged.stageDir, env: androidBuildEnv(ndkCc) },
  );
  if (build.exitCode !== 0) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: "E_ANDROID_CDYLIB_BUILD_FAILED",
        compiler,
        library: soPath,
        compiler_result: parsedCompilerOutput(build.stdout),
        stderr: build.stderr.trim() || null,
      },
      json,
    );
    return build.exitCode || 1;
  }

  let finalArtifact = format === "aab"
    ? join(outDir, `${config.libName}-unsigned.aab`)
    : join(outDir, `${config.libName}-${toolchain.sdk.zipalign ? "aligned" : "unsigned"}.apk`);
  let debugSymbols: string | null = null;
  const mapping = join(outDir, `${config.libName}-mapping.txt`);
  try {
    if (strip !== null) {
      debugSymbols = join(outDir, `${config.libName}-native-debug-symbols.zip`);
      await packNativeDebugSymbols(abi, soPath, config.libName, debugSymbols);
      const error = await runTool([strip, "--strip-all", soPath, "-o", `${soPath}.stripped`]);
      if (error !== null) throw new Error(error);
      await rename(`${soPath}.stripped`, soPath);
    }
    let libraryFiles: readonly string[] = [];
    await rm(mapping, { force: true }); // An older build's would name the wrong lines.
    if (libraries !== null) libraryFiles = await libraries.compile(join(outDir, "apk-stage"));
    else await compileAndroidJava(root, toolchain.sdk, config.minSdk, join(outDir, "apk-stage"), modules);
    if (libraries?.mapping) await cp(libraries.mapping, mapping);
    if (format === "aab") {
      await packAab(
        protoResources!.protoApkPath!,
        join(outDir, "apk-stage/classes.dex"),
        abi,
        soPath,
        config.libName,
        finalArtifact,
        libraryFiles,
      );
    } else {
      await packApk(
        toolchain.sdk,
        resources.apkPath!,
        join(outDir, "apk-stage"),
        ["classes.dex", `lib/${abi}/lib${config.libName}.so`, ...libraryFiles],
        finalArtifact,
      );
    }
  } catch (error) {
    output(
      {
        ok: false,
        command: "build",
        platform: "android",
        code: format === "aab" ? "E_ANDROID_AAB_PACKAGING" : "E_ANDROID_APK_PACKAGING",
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
    const alias = optionValue(args, "--key-alias", "");
    if (format === "aab") {
      try {
        const key: AndroidSigningKey = keystore === ""
          ? await ensureDebugKey()
          : { kind: "custom", keystore: resolve(home, keystore), ...(alias === "" ? {} : { alias }) };
        const signedAab = join(outDir, `${config.libName}-${release ? "release" : "debug"}.aab`);
        await signAab(key, finalArtifact, signedAab);
        finalArtifact = signedAab;
        signing = key.kind;
      } catch (error) {
        return signingError(error instanceof Error ? error.message : String(error));
      }
    } else if (!toolchain.sdk.zipalign || !toolchain.sdk.apksigner) {
      if (keystore !== "") return signingError("Signing needs zipalign and apksigner from Android build-tools.");
    } else {
      try {
        const key: AndroidSigningKey = keystore === ""
          ? await ensureDebugKey()
          : { kind: "custom", keystore: resolve(home, keystore), ...(alias === "" ? {} : { alias }) };
        const signedApk = join(outDir, `${config.libName}-${release ? "release" : "debug"}.apk`);
        await signApk(toolchain.sdk.apksigner, key, finalArtifact, signedApk);
        finalArtifact = signedApk;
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
      format,
      application_id: branding.applicationId,
      compiler,
      library: soPath,
      artifact: finalArtifact,
      ...(debugSymbols === null ? {} : { debug_symbols: debugSymbols }),
      ...(libraries?.mapping ? { mapping } : {}),
      ...(libraries === null ? {} : { libraries: libraries.names, library_permissions: libraries.permissions }),
      modules: modules.included.map(({ name }) => name),
      mode: release ? "release" : "debug",
      signing,
      branding: {
        icon: branding.hasIcon,
        splash: branding.hasSplash,
      },
      sdk: toolchain.sdk,
      ndk: toolchain.ndk,
      compiler_result: parsedCompilerOutput(build.stdout),
      stderr: build.stderr.trim() || null,
    },
    json,
  );
  return 0;
}

async function buildIos(ctx: BuildCommandContext, args: readonly string[], json: boolean): Promise<number> {
  const { home, root, optionValue, output } = ctx;
  const compiler = await findBlood();
  if (compiler === null) {
    output({ ok: false, command: "build", platform: "ios", code: "E_COMPILER_UNAVAILABLE", message: await missingBlood(root) }, json);
    return 2;
  }
  const format = optionValue(args, "--format", "app") as "app" | "ipa";
  const device = args.includes("--device") || format === "ipa";
  const release = args.includes("--release");
  const outDir = resolve(home, optionValue(args, "--out", device ? "build/ios-device" : "build/ios"));

  let branding;
  let modules: Picked;
  let appName = "Venule";
  try {
    const manifest = parseMobileManifest(await readText(join(root, "venule.toml")));
    modules = await pickModules(root, manifest);
    const missing = await undeclaredFeatures(root, manifest, "ios");
    if (missing.length > 0) {
      output({ ok: false, command: "build", platform: "ios", code: "E_UNDECLARED", message: UNDECLARED, errors: missing }, json);
      return 1;
    }
    appName = manifest.app.name;
    branding = await prepareIosBranding(root, manifest, outDir);
  } catch (error) {
    output(
      { ok: false, command: "build", platform: "ios", code: "E_IOS_BRANDING", message: error instanceof Error ? error.message : String(error) },
      json,
    );
    return 1;
  }

  try {
    await fetchPackages(root, compiler);
  } catch (error) {
    output({ ok: false, command: "build", platform: "ios", code: "E_PACKAGES", message: error instanceof Error ? error.message : String(error) }, json);
    return 1;
  }
  let libraries: IosLibraries | null;
  try {
    libraries = await prepareIosLibraries({ root, device, release, infoPlist: branding.infoPlistPath });
  } catch (error) {
    output({ ok: false, command: "build", platform: "ios", code: "E_IOS_LIBRARIES", message: error instanceof Error ? error.message : String(error) }, json);
    return 1;
  }
  const { stdout, stderr, exitCode } = await run([join(root, "ios/build.sh"), device ? "device" : "app", outDir], {
    cwd: root,
    env: {
      ...process.env,
      BLOOD_BIN: compiler,
      VENULE_IOS_RELEASE: release ? "1" : "",
      VENULE_IOS_STAGE_DIR: branding.stageDir,
      VENULE_IOS_FORMAT: format,
      VENULE_IOS_IPA_NAME: appName,
      VENULE_IOS_LIBRARIES: libraries?.folder ?? "",
    },
  });
  const dsymMatch = /^dsym:\s*(.+)$/m.exec(stdout);
  const ipaMatch = /^ipa:\s*(.+)$/m.exec(stdout);
  const artifact = format === "ipa" ? (ipaMatch?.[1]?.trim() ?? join(outDir, `${appName}.ipa`)) : join(outDir, "Venule.app");
  const signed = stdout.includes("signed: yes");
  const leftOut = [...stdout.matchAll(/^left out: (.+)$/gm)].map((match) => match[1]!);
  output(
    {
      ok: exitCode === 0,
      command: "build",
      platform: "ios",
      format,
      bundle_id: branding.bundleId,
      target: device ? "device" : "simulator",
      mode: release ? "release" : "debug",
      ...(exitCode === 0
        ? {
            artifact,
            signed,
            ...(dsymMatch?.[1] ? { dsym: dsymMatch[1].trim() } : {}),
            ...(libraries === null ? {} : { libraries: libraries.names }),
            modules: modules.included.map(({ name }) => name),
            ...(leftOut.length === 0 ? {} : { left_out: leftOut }),
            branding: {
              icon: branding.hasIcon,
              splash: branding.hasSplash,
              privacy_manifest: true,
            },
          }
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
    output({ ok: false, command: "build", code: "E_USAGE", message }, json);
    return 2;
  }
  if (args.includes("--verify-host") && !args.includes("--android") && optionValue(args, "--platform", "") !== "android") {
    output({ ok: false, command: "build", code: "E_USAGE", message: "--verify-host requires the android platform" }, json);
    return 2;
  }
  const named = optionValue(args, "--platform", "android");
  if (args.includes("--android") && named !== "android") {
    output({ ok: false, command: "build", code: "E_USAGE", message: `--android conflicts with --platform ${named}` }, json);
    return 2;
  }
  const format = args.includes("--format") ? optionValue(args, "--format", "") : "";
  if (format !== "") {
    if (platform === "host") {
      output({ ok: false, command: "build", code: "E_USAGE", message: "--format requires --platform android or --platform ios" }, json);
      return 2;
    }
    if (platform === "android" && format !== "apk" && format !== "aab") {
      output({ ok: false, command: "build", code: "E_USAGE", message: `Android builds only support --format apk or aab (got ${format})` }, json);
      return 2;
    }
    if (platform === "ios" && format !== "app" && format !== "ipa") {
      output({ ok: false, command: "build", code: "E_USAGE", message: `iOS builds only support --format app or ipa (got ${format})` }, json);
      return 2;
    }
  }
  if (platform === "android") return buildAndroid(ctx, args, json);
  if (platform === "ios") return buildIos(ctx, args, json);

  const compiler = await findBlood();
  if (compiler === null) {
    output(
      {
        ok: false,
        command: "build",
        code: "E_COMPILER_UNAVAILABLE",
        message: await missingBlood(root),
      },
      json,
    );
    return 2;
  }

  const artifactPath = await hostExecutable(ctx, args);
  const check = await run([compiler, "--json", "check"], { cwd: root });
  if (check.exitCode !== 0) {
    const result = {
      ok: false,
      command: "build",
      code: "E_BLOOD_CHECK_FAILED",
      compiler,
      artifact: artifactPath,
      compiler_result: parsedCompilerOutput(check.stdout),
      stderr: check.stderr.trim() || null,
    };
    output(result, json);
    return check.exitCode || 1;
  }
  const release = args.includes("--release") ? ["--release"] : [];
  const { stdout, stderr, exitCode } = await run([compiler, "--json", "build", "--frozen", ...release, "-o", artifactPath], { cwd: root });
  const result = {
    ok: exitCode === 0,
    command: "build",
    compiler,
    artifact: artifactPath,
    compiler_result: parsedCompilerOutput(stdout),
    stderr: stderr.trim() || null,
  };
  output(result, json);
  return result.ok ? 0 : exitCode || 1;
}

export async function runHostAppCommand(ctx: BuildCommandContext, args: readonly string[], json: boolean): Promise<number> {
  const { root, output } = ctx;
  const compiler = await findBlood();
  if (compiler === null) {
    output({ ok: false, command: "run", code: "E_COMPILER_UNAVAILABLE", message: await missingBlood(root) }, json);
    return 2;
  }
  const artifactPath = await hostExecutable(ctx, args);
  const check = await run([compiler, "--json", "check"], { cwd: root });
  if (check.exitCode !== 0) {
    output({ ok: false, command: "run", code: "E_BLOOD_CHECK_FAILED", compiler, artifact: artifactPath, compiler_result: parsedCompilerOutput(check.stdout), stderr: check.stderr.trim() || null }, json);
    return check.exitCode || 1;
  }
  const build = await run([compiler, "--json", "build", "--frozen", "-o", artifactPath], { cwd: root });
  if (build.exitCode !== 0) {
    output({ ok: false, command: "run", code: "E_BLOOD_BUILD_FAILED", compiler, artifact: artifactPath, compiler_result: parsedCompilerOutput(build.stdout), stderr: build.stderr.trim() || null }, json);
    return build.exitCode || 1;
  }
  if (!json) console.error(`Running ${artifactPath}`);
  const { stdout, stderr, exitCode, signal } = await run([artifactPath], { cwd: root, stdin: true, inherit: !json });
  if (!json) return exitCode;
  output({ ok: exitCode === 0, command: "run", ...(exitCode === 0 ? {} : { code: "E_APP_EXIT", message: `App exited with code ${exitCode}` }), compiler, artifact: artifactPath, app: { exit_code: exitCode, signal: signal, stdout, stderr } }, true);
  return exitCode;
}
