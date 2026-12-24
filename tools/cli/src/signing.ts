/**
 * Store signing helpers and pre-flight store readiness checks for Google Play and App Store Connect.
 * Passwords are read exclusively from environment variables (`VENULE_ANDROID_KEYSTORE_PASSWORD` /
 * `VENULE_ANDROID_KEY_PASSWORD`) and never passed via argv.
 */
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { KEY_PASSWORD_ENV, KEYSTORE_PASSWORD_ENV, loadAndroidHostConfig } from "./android.ts";
import { declarations, declareIos } from "./declare.ts";
import { feature } from "./features.ts";
import { loadIosHostConfig, parseMobileManifest } from "./manifest.ts";
import { decodePng } from "./png.ts";
import { type Env, isFile, readText, run, which } from "./sys.ts";

export interface AndroidKeystoreInfo {
  readonly keystore: string;
  readonly alias: string;
  readonly owner: string | null;
  readonly sha256: string | null;
  readonly sha1: string | null;
  readonly validUntil: string | null;
}

export interface IosProfileInfo {
  readonly path: string;
  readonly name: string | null;
  readonly teamId: string | null;
  readonly teamName: string | null;
  readonly applicationIdentifier: string | null;
  readonly expirationDate: string | null;
  readonly expired: boolean;
  readonly distribution: boolean;
  readonly matchesBundleId: boolean | null;
}

export interface StoreCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly optional?: boolean;
  readonly detail?: string;
  readonly errors?: readonly string[];
}

async function resolveKeytool(env: Env = process.env): Promise<string> {
  const javaHome = env.JAVA_HOME;
  if (javaHome) {
    const candidate = join(javaHome, "bin/keytool");
    if (await isFile(candidate)) return candidate;
  }
  const found = which("keytool");
  if (found === null) throw new Error("JDK `keytool` is required. Install JDK 17+ or set JAVA_HOME.");
  return found;
}

function parseKeytoolOutput(text: string, keystore: string, fallbackAlias: string): AndroidKeystoreInfo {
  const alias = /^Alias name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? fallbackAlias;
  const owner = /^Owner:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? null;
  const sha256 = /^\s*SHA256:\s*([0-9A-F:]+)$/m.exec(text)?.[1]?.trim() ?? null;
  const sha1 = /^\s*SHA1:\s*([0-9A-F:]+)$/m.exec(text)?.[1]?.trim() ?? null;
  const validUntil = /until:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? null;
  return { keystore, alias, owner, sha256, sha1, validUntil };
}

/** Creates a new PKCS12 RSA-2048 Android upload keystore (10,000-day validity) without overwriting existing keys. */
export async function createAndroidKeystore(
  options: {
    readonly keystore: string;
    readonly alias: string;
    readonly dname: string;
  },
  env: Env = process.env,
): Promise<AndroidKeystoreInfo> {
  if (!env[KEYSTORE_PASSWORD_ENV]) {
    throw new Error(`Set ${KEYSTORE_PASSWORD_ENV} before creating an Android upload keystore.`);
  }
  if (await isFile(options.keystore)) {
    throw new Error(`Refusing to overwrite existing keystore: ${options.keystore}`);
  }
  const keytool = await resolveKeytool(env);
  await mkdir(dirname(options.keystore), { recursive: true });
  const { stdout, stderr, exitCode } = await run(
    [
      keytool,
      "-genkeypair",
      "-storetype",
      "PKCS12",
      "-keystore",
      options.keystore,
      "-alias",
      options.alias,
      "-storepass:env",
      KEYSTORE_PASSWORD_ENV,
      ...(env[KEY_PASSWORD_ENV] ? ["-keypass:env", KEY_PASSWORD_ENV] : []),
      "-dname",
      options.dname,
      "-keyalg",
      "RSA",
      "-keysize",
      "2048",
      "-validity",
      "10000",
    ],
    { env },
  );
  if (exitCode !== 0) {
    throw new Error(`Could not create Android upload keystore: ${stderr.trim() || stdout.trim()}`);
  }
  return inspectAndroidKeystore(options.keystore, options.alias, env);
}

/** Inspects an Android keystore and extracts its certificate owner and SHA-256 / SHA-1 fingerprints. */
export async function inspectAndroidKeystore(
  keystore: string,
  alias?: string,
  env: Env = process.env,
): Promise<AndroidKeystoreInfo> {
  if (!(await isFile(keystore))) throw new Error(`Keystore not found: ${keystore}`);
  if (!env[KEYSTORE_PASSWORD_ENV]) {
    throw new Error(`Set ${KEYSTORE_PASSWORD_ENV} to inspect ${keystore}.`);
  }
  const keytool = await resolveKeytool(env);
  const { stdout, stderr, exitCode } = await run(
    [
      keytool,
      "-list",
      "-v",
      "-keystore",
      keystore,
      ...(alias ? ["-alias", alias] : []),
      "-storepass:env",
      KEYSTORE_PASSWORD_ENV,
    ],
    { env },
  );
  if (exitCode !== 0) {
    throw new Error(`Could not inspect keystore: ${stderr.trim() || stdout.trim()}`);
  }
  return parseKeytoolOutput(stdout, keystore, alias ?? "upload");
}

function plistString(plist: string, key: string): string | null {
  return new RegExp(`<key>${key}<\\/key>\\s*<string>([^<]+)<\\/string>`).exec(plist)?.[1]?.trim() ?? null;
}

function plistDate(plist: string, key: string): string | null {
  return new RegExp(`<key>${key}<\\/key>\\s*<date>([^<]+)<\\/date>`).exec(plist)?.[1]?.trim() ?? null;
}

function plistFirstArrayString(plist: string, key: string): string | null {
  const block = new RegExp(`<key>${key}<\\/key>\\s*<array>([\\s\\S]*?)<\\/array>`).exec(plist)?.[1];
  if (!block) return null;
  return /<string>([^<]+)<\/string>/.exec(block)?.[1]?.trim() ?? null;
}

export function profileMatchesBundleId(applicationIdentifier: string, teamId: string, bundleId: string): boolean {
  const expected = `${teamId}.${bundleId}`;
  if (applicationIdentifier === expected) return true;
  if (applicationIdentifier.endsWith("*")) {
    return expected.startsWith(applicationIdentifier.slice(0, -1));
  }
  return false;
}

/** Parses decoded provisioning profile XML plist (also exported for cross-platform unit tests). */
export function parseIosProfilePlist(path: string, plist: string, bundleId?: string): IosProfileInfo {
  const name = plistString(plist, "Name");
  const teamName = plistString(plist, "TeamName");
  const teamId = plistFirstArrayString(plist, "TeamIdentifier");
  const applicationIdentifier = plistString(plist, "application-identifier");
  const expirationDate = plistDate(plist, "ExpirationDate");
  const expired = expirationDate !== null ? Date.parse(expirationDate) <= Date.now() : false;
  // App Store distribution profiles omit ProvisionedDevices; development and ad-hoc profiles list UDIDs.
  const distribution = !plist.includes("<key>ProvisionedDevices</key>");
  const matchesBundleId =
    bundleId !== undefined && applicationIdentifier !== null && teamId !== null
      ? profileMatchesBundleId(applicationIdentifier, teamId, bundleId)
      : null;

  return {
    path,
    name,
    teamId,
    teamName,
    applicationIdentifier,
    expirationDate,
    expired,
    distribution,
    matchesBundleId,
  };
}

/** Decodes an Apple `.mobileprovision` file on macOS via `security cms -D`. */
export async function inspectIosProfile(profilePath: string, bundleId?: string): Promise<IosProfileInfo> {
  if (!(await isFile(profilePath))) throw new Error(`Provisioning profile not found: ${profilePath}`);
  if (process.platform !== "darwin") {
    throw new Error("Inspecting iOS .mobileprovision files requires macOS (`security cms`).");
  }
  const { stdout, stderr, exitCode } = await run(["security", "cms", "-D", "-i", profilePath]);
  if (exitCode !== 0) {
    throw new Error(`Could not decode provisioning profile: ${stderr.trim() || stdout.trim()}`);
  }
  return parseIosProfilePlist(profilePath, stdout, bundleId);
}

/** New apps and updates have to target this. https://developer.android.com/google/play/requirements/target-sdk */
const PLAY_TARGET_API = 36;

/** Names `init` and examples use. The stores never let go of a name, so it has to be the developer's own. */
const isPlaceholder = (id: string) => /^(dev\.venule|com\.example)\./.test(id);

/** Pre-flight store readiness checks executed by `venule doctor --store`. */
export async function storeReadinessChecks(root: string): Promise<StoreCheck[]> {
  const checks: StoreCheck[] = [];
  const manifest = parseMobileManifest(await readText(join(root, "venule.toml")));
  const [androidHost, iosHost] = await Promise.all([
    loadAndroidHostConfig(root).catch(() => null),
    loadIosHostConfig(root).catch(() => null),
  ]);

  // 1. App icon (1024x1024 square PNG required for App Store & recommended for Play Store)
  if (manifest.app.icon === undefined) {
    checks.push({
      name: "store_icon",
      ok: false,
      detail: 'missing `app.icon` in venule.toml (set a 1024x1024 PNG, e.g. icon = "assets/icon.png")',
    });
  } else {
    const iconPath = resolve(root, manifest.app.icon);
    if (!(await isFile(iconPath))) {
      checks.push({ name: "store_icon", ok: false, detail: `icon file not found: ${manifest.app.icon}` });
    } else {
      try {
        const raw = await readFile(iconPath);
        const png = decodePng(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
        const square = png.width === png.height;
        const largeEnough = png.width >= 1024 && png.height >= 1024;
        checks.push({
          name: "store_icon",
          ok: square && largeEnough,
          detail: square && largeEnough
            ? `${png.width}x${png.height} PNG at ${manifest.app.icon}`
            : `${png.width}x${png.height} PNG (App Store requires a square >= 1024x1024 PNG)`,
        });
      } catch (error) {
        checks.push({
          name: "store_icon",
          ok: false,
          detail: `invalid PNG ${manifest.app.icon}: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }

  // 2. Semantic app version
  const versionOk = manifest.app.version !== undefined && /^\d+\.\d+(?:\.\d+)?$/.test(manifest.app.version);
  checks.push({
    name: "store_version",
    ok: versionOk,
    detail: versionOk
      ? `${manifest.app.version}`
      : 'set `[app].version = "1.0.0"` in venule.toml for store releases',
  });

  // 3. Google Play requirements (target API, version_code, a name of the app's own)
  const androidTargetApi = manifest.targets.android.targetApi ?? androidHost?.targetSdk ?? 0;
  const androidAppId = manifest.targets.android.applicationId ?? androidHost?.applicationId ?? "";
  const androidErrors: string[] = [];
  if (androidTargetApi < PLAY_TARGET_API) {
    androidErrors.push(`target API ${androidTargetApi} is below the ${PLAY_TARGET_API} Google Play asks for: run venule upgrade`);
  }
  if (androidAppId.length === 0) androidErrors.push("missing Android applicationId");
  if (isPlaceholder(androidAppId)) androidErrors.push(`set a name of your own under [targets.android], such as application_id = "com.yourname.app" (now ${androidAppId})`);
  if (manifest.targets.android.versionCode === undefined) {
    androidErrors.push("set `[targets.android].version_code = 1` in venule.toml so Play Store builds increment cleanly");
  }
  checks.push({
    name: "store_android",
    ok: androidErrors.length === 0,
    ...(androidErrors.length === 0
      ? { detail: `${androidAppId}, target API ${androidTargetApi}, versionCode ${manifest.targets.android.versionCode}` }
      : { errors: androidErrors }),
  });

  // 4. iOS App Store requirements (bundleId, build_number, PrivacyInfo.xcprivacy auto-embedded)
  const iosBundleId = manifest.targets.ios.bundleId ?? iosHost?.bundleIdentifier ?? "";
  const iosErrors: string[] = [];
  if (iosBundleId.length === 0) iosErrors.push("missing iOS bundle_id");
  if (isPlaceholder(iosBundleId)) iosErrors.push(`set a name of your own under [targets.ios], such as bundle_id = "com.yourname.app" (now ${iosBundleId})`);
  if (manifest.targets.ios.buildNumber === undefined) {
    iosErrors.push('set `[targets.ios].build_number = "1"` in venule.toml for App Store Connect uploads');
  }
  checks.push({
    name: "store_ios",
    ok: iosErrors.length === 0,
    ...(iosErrors.length === 0
      ? { detail: `${iosBundleId}, build ${manifest.targets.ios.buildNumber}, PrivacyInfo.xcprivacy enabled` }
      : { errors: iosErrors }),
  });

  if (manifest.targets.ios.usesNonExemptEncryption === undefined) {
    checks.push({
      name: "store_encryption",
      ok: false,
      optional: true,
      detail: "App Store Connect asks about encryption after every upload. Answer it once: uses_non_exempt_encryption = false " +
        "under [targets.ios], if HTTPS is all the app does",
    });
  }

  // 5. What the stores will show and ask about
  const all = await declarations(root, manifest);
  const { backgroundModes } = declareIos(all);
  const services = [...all.active].filter((name) => feature(name).android?.component?.includes("foregroundServiceType"));
  checks.push({
    name: "store_declares",
    ok: true,
    detail: [
      `Android asks people for: ${[...all.declared.android].map((name) => name.replace("android.permission.", "")).join(", ") || "nothing"}`,
      `iPhone gives reasons for: ${[...all.declared.ios].join(", ") || "nothing"}`,
      ...(all.native.brought.size > 0
        ? [`Android libraries add: ${[...all.native.brought].map(([name, library]) => `${name.replace("android.permission.", "")} (${library})`).join(", ")}`]
        : []),
      ...(backgroundModes.length > 0 ? [`iPhone background modes, which App Review looks for in the app: ${backgroundModes.join(", ")}`] : []),
      ...(services.length > 0 ? [`Google Play asks for a video of ${services.map((name) => feature(name).name).join(" and ")} under App content`] : []),
    ].join("; "),
  });

  // 6. Signing & packaging CLI tools
  const hasJarsigner = which("jarsigner") !== null && which("keytool") !== null;
  const hasAppleTools = process.platform === "darwin" && which("xcrun") !== null && which("codesign") !== null;
  checks.push({
    name: "store_signing_tools",
    ok: hasJarsigner || hasAppleTools,
    optional: true,
    detail: [
      `android AAB signing: ${hasJarsigner ? "keytool + jarsigner ready" : "missing JDK keytool/jarsigner"}`,
      `iOS IPA signing: ${hasAppleTools ? "xcrun + codesign ready" : "macOS + Xcode required"}`,
    ].join("; "),
  });

  return checks;
}
