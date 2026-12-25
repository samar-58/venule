/**
 * Zero-dependency Android App Bundle (`.aab`) and Play Console native debug symbols packaging.
 * Uses `aapt2 link --proto-format`, pure-TypeScript protobuf encoding for `BundleConfig.pb`,
 * and `jarsigner` for Google Play-compatible JAR signing.
 */
import { cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type AndroidSdkProbe,
  type StagedAndroidApp,
  type AndroidSigningKey,
  KEY_PASSWORD_ENV,
  KEYSTORE_PASSWORD_ENV,
  runTool,
} from "./android.ts";
import { zipNew } from "./archive.ts";
import { addToBundle } from "./libraries_android.ts";
import { type Env, isFile, run, which } from "./sys.ts";

// --- Minimal protobuf wire encoder (proto3) for android.bundle.BundleConfig ---

function encodeVarint(value: number): Uint8Array {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return new Uint8Array(bytes);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function protoVarintField(fieldNumber: number, value: number): Uint8Array {
  return concatBytes([encodeVarint((fieldNumber << 3) | 0), encodeVarint(value)]);
}

function protoBytesField(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return concatBytes([encodeVarint((fieldNumber << 3) | 2), encodeVarint(payload.length), payload]);
}

function protoStringField(fieldNumber: number, value: string): Uint8Array {
  return protoBytesField(fieldNumber, new TextEncoder().encode(value));
}

/**
 * Encodes `android.bundle.BundleConfig` (`src/main/proto/config.proto` from google/bundletool):
 * - Bundletool { version: "1.18.3" } (field 1 -> field 2)
 * - Optimizations (field 2):
 *   - SplitsConfig (field 1): ABI (1), SCREEN_DENSITY (2), LANGUAGE (3)
 *   - UncompressNativeLibraries (field 2): enabled = true (field 1), alignment = PAGE_ALIGNMENT_16K (2) (field 2)
 *   - UncompressDexFiles (field 3): enabled = true (field 1)
 */
export function encodeBundleConfig(bundletoolVersion = "1.18.3"): Uint8Array {
  const bundletool = protoStringField(2, bundletoolVersion);
  const splitDim = (dim: number) => protoVarintField(1, dim);
  const splitsConfig = concatBytes([
    protoBytesField(1, splitDim(1)), // ABI
    protoBytesField(1, splitDim(2)), // SCREEN_DENSITY
    protoBytesField(1, splitDim(3)), // LANGUAGE
  ]);
  const uncompressNativeLibs = concatBytes([
    protoVarintField(1, 1), // enabled = true
    protoVarintField(2, 2), // alignment = PAGE_ALIGNMENT_16K (Google Play Android 15+ requirement)
  ]);
  const uncompressDex = protoVarintField(1, 1); // enabled = true
  const optimizations = concatBytes([
    protoBytesField(1, splitsConfig),
    protoBytesField(2, uncompressNativeLibs),
    protoBytesField(3, uncompressDex),
  ]);
  return concatBytes([
    protoBytesField(1, bundletool),
    protoBytesField(2, optimizations),
  ]);
}

/** Google's numbers for each ABI: `Abi.AbiAlias` in bundletool's targeting.proto. */
const ABI_ALIAS: Readonly<Record<string, number>> = { "armeabi-v7a": 2, "arm64-v8a": 3, x86: 4, x86_64: 5, riscv64: 8 };

/**
 * Encodes `android.bundle.NativeLibraries` (files.proto): which processor each folder of libraries is for. A
 * bundle without it is accepted, but then the settings above for libraries don't apply to it.
 */
export function encodeNativeLibraries(abi: string): Uint8Array {
  const alias = ABI_ALIAS[abi];
  if (alias === undefined) throw new Error(`Google Play has no ABI called ${abi}`);
  const targeting = protoBytesField(1, protoVarintField(1, alias)); // NativeDirectoryTargeting.abi
  return protoBytesField(1, concatBytes([protoStringField(1, `lib/${abi}`), protoBytesField(2, targeting)]));
}

export interface PackagedProtoResources {
  readonly ok: boolean;
  readonly protoApkPath: string | null;
  readonly stderr: string | null;
}

/** Links Android resources in protobuf format (`aapt2 link --proto-format`) for `.aab` packaging. */
export async function packageAndroidProtoResources(
  root: string,
  sdk: AndroidSdkProbe,
  outDir: string,
  libName: string,
  { resDir, manifestPath, linkArgs = [] }: StagedAndroidApp,
): Promise<PackagedProtoResources> {
  if (!sdk.available || !sdk.aapt2 || !sdk.androidJar) {
    return {
      ok: false,
      protoApkPath: null,
      stderr: "Android SDK with platforms/android-28+ and build-tools aapt2 is required.",
    };
  }

  await mkdir(outDir, { recursive: true });
  const compiledRes = join(outDir, "res-proto.zip");
  const protoApkPath = join(outDir, `${libName}-proto-resources.apk`);

  const compiled = await run([sdk.aapt2, "compile", "--dir", resDir, "-o", compiledRes]);
  if (compiled.exitCode !== 0) {
    return { ok: false, protoApkPath: null, stderr: compiled.stderr.trim() || "aapt2 compile failed" };
  }

  const assetsDir = join(root, "assets");

  const linked = await run([
    sdk.aapt2,
    "link",
    "--proto-format",
    "--exclude-sources", // Where the files were on this computer is nobody else's business.
    ...(existsSync(assetsDir) ? ["-A", assetsDir] : []),
    "-I",
    sdk.androidJar,
    "--manifest",
    manifestPath,
    ...linkArgs,
    compiledRes,
    "-o",
    protoApkPath,
  ]);
  if (linked.exitCode !== 0) {
    return { ok: false, protoApkPath: null, stderr: linked.stderr.trim() || "aapt2 link --proto-format failed" };
  }

  return { ok: true, protoApkPath, stderr: null };
}

/**
 * Assembles a standard Google Play `.aab` bundle from proto-linked resources, `classes.dex`,
 * and the compiled native shared library.
 */
export async function packAab(
  protoApkPath: string,
  dexPath: string,
  abi: string,
  soPath: string,
  libName: string,
  outputAab: string,
  libraryFiles: readonly string[] = [],
): Promise<void> {
  const stageDir = join(dirname(outputAab), "aab-stage");
  const baseDir = join(stageDir, "base");
  await rm(stageDir, { recursive: true, force: true });
  await mkdir(join(baseDir, "manifest"), { recursive: true });
  await mkdir(join(baseDir, "dex"), { recursive: true });
  await mkdir(join(baseDir, "lib", abi), { recursive: true });

  const unzipError = await runTool(["unzip", "-q", "-o", protoApkPath, "-d", baseDir]);
  if (unzipError !== null) throw new Error(`Failed to extract proto resources for AAB: ${unzipError}`);

  await rename(join(baseDir, "AndroidManifest.xml"), join(baseDir, "manifest/AndroidManifest.xml"));
  await cp(dexPath, join(baseDir, "dex/classes.dex"), { force: true });
  await cp(soPath, join(baseDir, "lib", abi, `lib${libName}.so`), { force: true });
  await addToBundle(dirname(dexPath), baseDir, libraryFiles);
  await writeFile(join(stageDir, "BundleConfig.pb"), encodeBundleConfig());
  await writeFile(join(baseDir, "native.pb"), encodeNativeLibraries(abi));
  await zipNew(outputAab, stageDir);
  await rm(stageDir, { recursive: true });
}

async function resolveJdkBinary(name: string, env: Env = process.env): Promise<string> {
  const javaHome = env.JAVA_HOME;
  if (javaHome) {
    const candidate = join(javaHome, "bin", name);
    if (await isFile(candidate)) return candidate;
  }
  const found = which(name);
  if (found === null) throw new Error(`Android App Bundle signing needs JDK \`${name}\`. Install JDK 17+ or set JAVA_HOME.`);
  return found;
}

/** The names of the private keys in what `keytool -list` prints. Between a name and its kind is a date, which has a comma in some countries. */
export function privateKeyAliases(listed: string): string[] {
  return [...listed.matchAll(/^([^,\n]+),.*,\s*PrivateKeyEntry,/gm)].map((match) => match[1]!.trim());
}

/** Finds the sole PrivateKeyEntry alias inside a keystore when `--key-alias` was omitted. */
async function inferKeystoreAlias(keytool: string, keystore: string, env: Env): Promise<string> {
  const { stdout, stderr, exitCode } = await run(
    [keytool, "-list", "-keystore", keystore, `-storepass:env`, KEYSTORE_PASSWORD_ENV],
    { env },
  );
  if (exitCode !== 0) {
    throw new Error(`Could not inspect keystore aliases: ${stderr.trim() || stdout.trim()}`);
  }
  const aliases = privateKeyAliases(stdout);
  if (aliases.length === 1) return aliases[0]!;
  if (aliases.length === 0) throw new Error("Keystore contains no PrivateKeyEntry key. Generate an upload key first.");
  throw new Error(`Keystore has multiple keys (${aliases.join(", ")}). Pass --key-alias to choose one.`);
}

/** Signs an `.aab` with `jarsigner` (required by Google Play) and verifies the signature. */
export async function signAab(
  key: AndroidSigningKey,
  inputAab: string,
  outputAab: string,
  env: Env = process.env,
): Promise<void> {
  const jarsigner = await resolveJdkBinary("jarsigner", env);
  const alias = key.alias ?? await inferKeystoreAlias(await resolveJdkBinary("keytool", env), key.keystore, env);

  await cp(inputAab, outputAab, { force: true });

  const passArgs = key.kind === "debug"
    ? ["-storepass", "android", "-keypass", "android"]
    : [
        `-storepass:env`,
        KEYSTORE_PASSWORD_ENV,
        ...(env[KEY_PASSWORD_ENV] ? [`-keypass:env`, KEY_PASSWORD_ENV] : []),
      ];

  const signError =
    (await runTool(
      [
        jarsigner,
        "-keystore",
        key.keystore,
        ...passArgs,
        "-sigalg",
        "SHA256withRSA",
        "-digestalg",
        "SHA-256",
        outputAab,
        alias,
      ],
      env,
    )) ?? (await runTool([jarsigner, "-verify", outputAab], env));

  if (signError !== null) {
    await rm(outputAab, { force: true });
    throw new Error(signError);
  }
}

/** Creates Google Play Console's native debug symbols zip (`<abi>/lib<name>.so`) from the library before it was stripped. */
export async function packNativeDebugSymbols(
  abi: string,
  soPath: string,
  libName: string,
  outputZip: string,
): Promise<void> {
  const stageDir = join(dirname(outputZip), "symbols-stage");
  await rm(stageDir, { recursive: true, force: true });
  await mkdir(join(stageDir, abi), { recursive: true });
  await cp(soPath, join(stageDir, abi, `lib${libName}.so`), { force: true });
  await zipNew(outputZip, stageDir);
  await rm(stageDir, { recursive: true });
}
