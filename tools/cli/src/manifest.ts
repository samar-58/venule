/**
 * Comment-safe structured parsers for Venule manifests:
 * `venule.toml`, `blood-toolchain.toml`, `package.blood`, and iOS host config.
 */
import { join } from "node:path";
import { readText } from "./sys.ts";

export type TomlScalar = string | number | boolean | readonly string[];
export type TomlTable = Record<string, Record<string, TomlScalar>>;

export type AppOrientation = "default" | "portrait" | "landscape";

export interface SplashManifest {
  readonly background?: string;
  readonly image?: string;
}

/** Work an app does while it isn't on screen, as named under `background` in venule.toml. */
export const BACKGROUND_WORK = ["sound", "location", "refresh", "transfers"] as const;
export type BackgroundWork = (typeof BACKGROUND_WORK)[number];

/** What signing in needs from the systems. See framework/modules/sign_in/signin.blood. */
export interface SignInManifest {
  /** The addresses providers send people back to. Android has to be told of them, and iPhones don't. */
  readonly redirects: readonly string[];
  /** Sign in with Apple, which only iPhones have. */
  readonly apple: boolean;
}

export interface MobileManifest {
  /** The version of Venule the app is written for. Apps with the framework in their folder have it in framework.lock. */
  readonly framework?: string;
  readonly app: {
    readonly name: string;
    readonly displayName?: string;
    readonly version?: string;
    readonly entry: string;
    readonly uiPackage: string;
    readonly icon?: string;
    readonly orientation?: AppOrientation;
    readonly schemes?: readonly string[];
    /** Built-in native modules to include even when source analysis cannot see their calls. */
    readonly modules?: readonly string[];
    readonly splash?: SplashManifest;
    /** The build finds this in the app's code. It only has to be here when a package does the work. */
    readonly background?: readonly BackgroundWork[];
    readonly signIn?: SignInManifest;
  };
  readonly toolchain: {
    readonly compiler: string;
    readonly version: string;
  };
  readonly targets: {
    readonly ios: {
      readonly minimumOs: string;
      readonly bundleId?: string;
      readonly buildNumber?: string;
      readonly usesNonExemptEncryption?: boolean;
      readonly privacyTracking?: boolean;
      readonly privacyTrackingDomains?: readonly string[];
      readonly permissions?: Readonly<Record<string, string>>;
    };
    readonly android: {
      readonly minimumApi: number;
      readonly targetApi?: number;
      readonly abi: readonly string[];
      readonly applicationId?: string;
      readonly versionCode?: number;
      readonly adaptiveIconForeground?: string;
      readonly adaptiveIconBackground?: string;
      readonly permissions?: readonly string[];
    };
  };
}

export interface ToolchainManifest {
  readonly blood: { readonly repository: string; readonly revision: string };
  readonly ui: { readonly package: string; readonly renderer: string };
}

export interface BloodPackageManifest {
  readonly name: string | null;
  readonly toolchain: string | null;
  readonly src: string | null;
  readonly entry: string | null;
  readonly ffiSymbols: readonly string[];
  readonly deps: readonly string[];
}

export interface IosHostConfig {
  readonly bundleIdentifier: string;
  readonly deploymentTarget: string;
  readonly sdkRoot: string;
  readonly renderer: string;
  readonly abiHeader: string;
  readonly exports: readonly string[];
}

/** Short Android permission names accepted in `[targets.android].permissions`. */
export const ANDROID_PERMISSION_ALIASES: Readonly<Record<string, readonly string[]>> = {
  internet: ["android.permission.INTERNET"],
  network_state: ["android.permission.ACCESS_NETWORK_STATE"],
  biometrics: ["android.permission.USE_BIOMETRIC"],
  camera: ["android.permission.CAMERA"],
  // Since Android 12 people can choose an approximate place, and asking for only the exact one does nothing.
  location: ["android.permission.ACCESS_FINE_LOCATION", "android.permission.ACCESS_COARSE_LOCATION"],
  coarse_location: ["android.permission.ACCESS_COARSE_LOCATION"],
  microphone: ["android.permission.RECORD_AUDIO"],
  notifications: ["android.permission.POST_NOTIFICATIONS"],
  vibrate: ["android.permission.VIBRATE"],
  boot_completed: ["android.permission.RECEIVE_BOOT_COMPLETED"],
  contacts: ["android.permission.READ_CONTACTS"],
};

/** Short names for the reasons accepted in `[targets.ios.permissions]`. */
export const IOS_PERMISSION_ALIASES: Readonly<Record<string, string>> = {
  camera: "NSCameraUsageDescription",
  location: "NSLocationWhenInUseUsageDescription",
  location_always: "NSLocationAlwaysAndWhenInUseUsageDescription",
  microphone: "NSMicrophoneUsageDescription",
  face_id: "NSFaceIDUsageDescription",
  photos: "NSPhotoLibraryAddUsageDescription",
  photos_read: "NSPhotoLibraryUsageDescription",
  contacts: "NSContactsUsageDescription",
  calendars: "NSCalendarsWriteOnlyAccessUsageDescription",
  motion: "NSMotionUsageDescription",
};

const HEX_COLOR_PATTERN = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
/** Apple allows letters, digits, hyphens and periods. */
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const ANDROID_PACKAGE_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*$/;

export function resolveAndroidPermission(entry: string): readonly string[] {
  const mapped = ANDROID_PERMISSION_ALIASES[entry];
  if (mapped !== undefined) return mapped;
  if (/^[a-zA-Z][a-zA-Z0-9_.]*\.[A-Z0-9_]+$/.test(entry)) return [entry];
  throw new Error(
    `Unknown Android permission ${JSON.stringify(entry)} (use a full android.permission.* name or one of: ${Object.keys(ANDROID_PERMISSION_ALIASES).join(", ")})`,
  );
}

export function resolveIosPermissionKey(key: string): string {
  const mapped = IOS_PERMISSION_ALIASES[key];
  if (mapped !== undefined) return mapped;
  if (/^NS[A-Za-z0-9]+UsageDescription$/.test(key)) return key;
  throw new Error(
    `Unknown iOS permission key ${JSON.stringify(key)} (use an NS*UsageDescription key or one of: ${Object.keys(IOS_PERMISSION_ALIASES).join(", ")})`,
  );
}

/** Strips a `#` comment outside double-quoted strings. */
function stripTomlComment(line: string): string {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function unescapeString(raw: string): string {
  return raw.replace(/\\(.)/g, (_, escaped: string) => ({ n: "\n", t: "\t" })[escaped] ?? escaped);
}

function parseTomlStringArray(raw: string): string[] {
  const inner = raw.slice(1, -1);
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i]!)) i += 1;
    if (i >= inner.length) break;
    if (inner[i] !== '"') throw new Error(`Expected quoted string in TOML array: ${raw}`);
    i += 1;
    let buf = "";
    let closed = false;
    while (i < inner.length) {
      const ch = inner[i]!;
      i += 1;
      if (ch === "\\" && i < inner.length) {
        buf += `\\${inner[i]!}`;
        i += 1;
      } else if (ch === '"') {
        closed = true;
        break;
      } else {
        buf += ch;
      }
    }
    if (!closed) throw new Error(`Unterminated string in TOML array: ${raw}`);
    items.push(unescapeString(buf));
  }
  return items;
}

function parseTomlValue(raw: string): TomlScalar {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return unescapeString(trimmed.slice(1, -1));
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return parseTomlStringArray(trimmed);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  throw new Error(`Unsupported TOML value: ${trimmed}`);
}

/** Parses the subset of TOML used by Venule manifests (sections, strings, ints, bools, string arrays, comments). */
export function parseToml(text: string): TomlTable {
  const table: TomlTable = {};
  let section = "";
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const clean = stripTomlComment(lines[i]!).trim();
    if (clean.length === 0) continue;

    if (clean.startsWith("[") && clean.endsWith("]")) {
      section = clean.slice(1, -1).trim();
      if (!table[section]) table[section] = {};
      continue;
    }

    const eq = clean.indexOf("=");
    if (eq < 0) throw new Error(`Invalid TOML line ${i + 1}: ${clean}`);
    const key = clean.slice(0, eq).trim();
    let value = clean.slice(eq + 1).trim();

    // Support multi-line arrays cleanly.
    while (value.startsWith("[") && !value.endsWith("]") && i + 1 < lines.length) {
      i += 1;
      value = `${value} ${stripTomlComment(lines[i]!).trim()}`;
    }

    if (!table[section]) table[section] = {};
    table[section]![key] = parseTomlValue(value);
  }
  return table;
}

function requireString(section: Record<string, TomlScalar> | undefined, key: string, label: string): string {
  const value = section?.[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`Missing or invalid string ${label}.${key}`);
  return value;
}

function optionalString(section: Record<string, TomlScalar> | undefined, key: string, label: string): string | undefined {
  const value = section?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) throw new Error(`Invalid string ${label}.${key}`);
  return value;
}

function optionalPositiveInt(section: Record<string, TomlScalar> | undefined, key: string, label: string): number | undefined {
  const value = section?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid positive integer ${label}.${key}`);
  }
  return value;
}

function optionalBoolean(section: Record<string, TomlScalar> | undefined, key: string, label: string): boolean | undefined {
  const value = section?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`Invalid boolean ${label}.${key}`);
  return value;
}

function optionalStringArray(section: Record<string, TomlScalar> | undefined, key: string, label: string): readonly string[] | undefined {
  const value = section?.[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`Invalid array ${label}.${key}`);
  return value;
}

function optionalHexColor(section: Record<string, TomlScalar> | undefined, key: string, label: string): string | undefined {
  const value = optionalString(section, key, label);
  if (value === undefined) return undefined;
  if (!HEX_COLOR_PATTERN.test(value)) {
    throw new Error(`Invalid hex color ${label}.${key} (expected #RRGGBB or #AARRGGBB, got ${JSON.stringify(value)})`);
  }
  return value;
}

function optionalOrientation(section: Record<string, TomlScalar> | undefined, key: string, label: string): AppOrientation | undefined {
  const value = optionalString(section, key, label);
  if (value === undefined) return undefined;
  if (value !== "default" && value !== "portrait" && value !== "landscape") {
    throw new Error(`Invalid ${label}.${key} (expected default, portrait, or landscape, got ${JSON.stringify(value)})`);
  }
  return value;
}

function optionalBackground(section: Record<string, TomlScalar> | undefined): readonly BackgroundWork[] | undefined {
  const value = optionalStringArray(section, "background", "app");
  for (const name of value ?? []) {
    if (!(BACKGROUND_WORK as readonly string[]).includes(name)) {
      throw new Error(`Unknown app.background ${JSON.stringify(name)} (use any of: ${BACKGROUND_WORK.join(", ")})`);
    }
  }
  return value as readonly BackgroundWork[] | undefined;
}

function parseSignIn(section: Record<string, TomlScalar> | undefined, schemes: readonly string[]): SignInManifest | undefined {
  if (section === undefined) return undefined;
  const redirects = optionalStringArray(section, "redirects", "app.sign_in") ?? [];
  for (const redirect of redirects) {
    // As framework/modules/sign_in/signin.blood wants them: a short scheme is anyone's, and Android compares capitals as written.
    if (!/^(?:https:\/\/[a-z0-9.-]+\/[^\s?#]*|(?!https?:)[a-z][a-z0-9+-]*(?:\.[a-z0-9+-]+)+:\/[^\s?#]*)$/.test(redirect)) {
      throw new Error(`Invalid app.sign_in.redirects ${JSON.stringify(redirect)} (use a domain of yours reversed, such as "com.example.app.signin:/google", or an https address)`);
    }
    if (schemes.includes(redirect.slice(0, redirect.indexOf(":")))) {
      throw new Error(`app.schemes has the scheme of ${redirect} too, and Android would ask people which one to open. Use another for signing in`);
    }
  }
  return { redirects, apple: optionalBoolean(section, "apple", "app.sign_in") ?? false };
}

function parseIosPermissions(section: Record<string, TomlScalar> | undefined): Readonly<Record<string, string>> | undefined {
  if (section === undefined) return undefined;
  const resolved: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(section)) {
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(`Invalid string targets.ios.permissions.${rawKey}`);
    }
    const key = resolveIosPermissionKey(rawKey);
    resolved[key] = value;
  }
  return resolved;
}

/** Whether an app has the framework in its folder, as all had once. Its venule.toml then says where its code is. */
export const isClassic = (text: string): boolean => parseToml(text)["app"]?.["entry"] !== undefined;

export function parseMobileManifest(text: string): MobileManifest {
  const data = parseToml(text);
  const framework = optionalString(data["venule"], "version", "venule");
  const appSection = data["app"];
  const splashSection = data["app.splash"];
  const iosSection = data["targets.ios"];
  const androidSection = data["targets.android"];

  const displayName = optionalString(appSection, "display_name", "app");
  const version = optionalString(appSection, "version", "app");
  const icon = optionalString(appSection, "icon", "app");
  const orientation = optionalOrientation(appSection, "orientation", "app");
  const schemes = optionalStringArray(appSection, "schemes", "app");
  if (schemes !== undefined) {
    for (const scheme of schemes) {
      if (!URL_SCHEME_PATTERN.test(scheme)) {
        throw new Error(`Invalid URL scheme in app.schemes: ${JSON.stringify(scheme)}`);
      }
    }
  }
  const modules = optionalStringArray(appSection, "modules", "app");
  if (modules !== undefined && !modules.every((name) => typeof name === "string" && /^[a-z][a-z0-9_]*$/.test(name))) {
    throw new Error("Invalid app.modules (use names of lowercase letters, digits and underscores)");
  }

  const background = optionalBackground(appSection);
  const signIn = parseSignIn(data["app.sign_in"], schemes ?? []);
  const splashBackground = optionalHexColor(splashSection, "background", "app.splash");
  const splashImage = optionalString(splashSection, "image", "app.splash");
  const splash: SplashManifest | undefined =
    splashBackground !== undefined || splashImage !== undefined
      ? {
          ...(splashBackground === undefined ? {} : { background: splashBackground }),
          ...(splashImage === undefined ? {} : { image: splashImage }),
        }
      : undefined;

  const bundleId = optionalString(iosSection, "bundle_id", "targets.ios");
  if (bundleId !== undefined && !BUNDLE_ID_PATTERN.test(bundleId)) {
    throw new Error(`Invalid targets.ios.bundle_id: ${JSON.stringify(bundleId)}`);
  }
  const rawBuildNumber = iosSection?.["build_number"];
  let buildNumber: string | undefined;
  if (rawBuildNumber !== undefined) {
    if (typeof rawBuildNumber === "number" && Number.isInteger(rawBuildNumber) && rawBuildNumber >= 1) {
      buildNumber = String(rawBuildNumber);
    } else if (typeof rawBuildNumber === "string" && /^\d+(?:\.\d+)*$/.test(rawBuildNumber)) {
      buildNumber = rawBuildNumber;
    } else {
      throw new Error(`Invalid targets.ios.build_number: ${JSON.stringify(rawBuildNumber)}`);
    }
  }
  const usesNonExemptEncryption = optionalBoolean(iosSection, "uses_non_exempt_encryption", "targets.ios");
  const privacyTracking = optionalBoolean(iosSection, "privacy_tracking", "targets.ios");
  const privacyTrackingDomains = optionalStringArray(iosSection, "privacy_tracking_domains", "targets.ios");
  const iosPermissions = parseIosPermissions(data["targets.ios.permissions"]);

  const applicationId = optionalString(androidSection, "application_id", "targets.android") ??
    optionalString(androidSection, "package", "targets.android");
  if (applicationId !== undefined && !ANDROID_PACKAGE_PATTERN.test(applicationId)) {
    throw new Error(`Invalid targets.android.application_id: ${JSON.stringify(applicationId)}`);
  }
  const targetApi = optionalPositiveInt(androidSection, "target_api", "targets.android");
  const versionCode = optionalPositiveInt(androidSection, "version_code", "targets.android");
  if (versionCode !== undefined && versionCode > 2_100_000_000) {
    throw new Error("targets.android.version_code can be at most 2100000000 on Google Play");
  }
  const adaptiveIconForeground = optionalString(androidSection, "adaptive_icon_foreground", "targets.android");
  const adaptiveIconBackground = optionalHexColor(androidSection, "adaptive_icon_background", "targets.android");
  const rawAndroidPermissions = optionalStringArray(androidSection, "permissions", "targets.android");
  const androidPermissions = rawAndroidPermissions === undefined ? undefined : [...new Set(rawAndroidPermissions.flatMap(resolveAndroidPermission))];

  return {
    ...(framework === undefined ? {} : { framework }),
    app: {
      name: requireString(appSection, "name", "app"),
      ...(displayName === undefined ? {} : { displayName }),
      ...(version === undefined ? {} : { version }),
      entry: optionalString(appSection, "entry", "app") ?? "src/main.blood",
      uiPackage: optionalString(appSection, "ui_package", "app") ?? "ui",
      ...(icon === undefined ? {} : { icon }),
      ...(orientation === undefined ? {} : { orientation }),
      ...(schemes === undefined ? {} : { schemes }),
      ...(modules === undefined ? {} : { modules }),
      ...(splash === undefined ? {} : { splash }),
      ...(background === undefined ? {} : { background }),
      ...(signIn === undefined ? {} : { signIn }),
    },
    toolchain: {
      compiler: optionalString(data["toolchain"], "compiler", "toolchain") ?? "blood",
      version: optionalString(data["toolchain"], "version", "toolchain") ?? "pinned-by-project",
    },
    targets: {
      ios: {
        minimumOs: optionalString(iosSection, "minimum_os", "targets.ios") ?? "17.4",
        ...(bundleId === undefined ? {} : { bundleId }),
        ...(buildNumber === undefined ? {} : { buildNumber }),
        ...(usesNonExemptEncryption === undefined ? {} : { usesNonExemptEncryption }),
        ...(privacyTracking === undefined ? {} : { privacyTracking }),
        ...(privacyTrackingDomains === undefined ? {} : { privacyTrackingDomains }),
        ...(iosPermissions === undefined ? {} : { permissions: iosPermissions }),
      },
      android: {
        minimumApi: optionalPositiveInt(androidSection, "minimum_api", "targets.android") ?? 28,
        ...(targetApi === undefined ? {} : { targetApi }),
        abi: optionalStringArray(androidSection, "abi", "targets.android") ?? ["arm64-v8a"],
        ...(applicationId === undefined ? {} : { applicationId }),
        ...(versionCode === undefined ? {} : { versionCode }),
        ...(adaptiveIconForeground === undefined ? {} : { adaptiveIconForeground }),
        ...(adaptiveIconBackground === undefined ? {} : { adaptiveIconBackground }),
        ...(androidPermissions === undefined ? {} : { permissions: androidPermissions }),
      },
    },
  };
}

export function parseToolchainManifest(text: string): ToolchainManifest {
  const data = parseToml(text);
  return {
    blood: {
      repository: requireString(data["blood"], "repository", "blood"),
      revision: requireString(data["blood"], "revision", "blood"),
    },
    ui: {
      package: requireString(data["ui"], "package", "ui"),
      renderer: requireString(data["ui"], "renderer", "ui"),
    },
  };
}

/** Strips `//` line comments outside double-quoted strings in Blood manifest syntax. */
export function stripBloodComments(text: string): string {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    let inString = false;
    let escaped = false;
    let cut = line.length;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "/" && line[i + 1] === "/") {
        cut = i;
        break;
      }
    }
    out.push(line.slice(0, cut));
  }
  return out.join("\n");
}

function extractBalancedBlock(text: string, startIndex: number, open: string, close: string): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let begin = -1;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      if (depth === 0) begin = i + 1;
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) return text.slice(begin, i);
    }
  }
  return null;
}

/** What is inside one of the lists of a `package.blood`, such as `deps`, as it is written there. Null when it has none. */
export function bloodPackageList(text: string, name: string): string | null {
  const clean = stripBloodComments(text);
  const at = clean.search(new RegExp(`\\b${name}\\s*:\\s*\\[`));
  return at < 0 ? null : extractBalancedBlock(clean, at, "[", "]");
}

/** The items of such a list, each as it is written. */
export function bloodItems(list: string): string[] {
  const items: string[] = [];
  for (let from = 0; ;) {
    const at = list.slice(from).search(/\b[A-Z]\w*\s*\{/);
    if (at < 0) return items;
    const body = extractBalancedBlock(list, from + at, "{", "}");
    if (body === null) return items;
    const end = list.indexOf(body, from + at) + body.length + 1;
    items.push(list.slice(from + at, end).replace(/\s*\n\s*/g, " "));
    from = end;
  }
}

/** Parses `package.blood` ignoring comments and nested dep fields. */
export function parseBloodPackage(text: string): BloodPackageManifest {
  const clean = stripBloodComments(text);
  const pkgIndex = clean.search(/\bPackage\s*\{/);
  const body = pkgIndex >= 0 ? extractBalancedBlock(clean, pkgIndex, "{", "}") : clean;
  if (body === null) throw new Error("Unterminated Package { ... } block in package.blood");

  // Read top-level string fields by masking nested `{ ... }` and `[ ... ]` blocks.
  let topLevel = "";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (inString) {
      if (depth === 0) topLevel += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      if (depth === 0) topLevel += ch;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
    } else if (depth === 0) {
      topLevel += ch;
    }
  }

  const field = (name: string): string | null => {
    const match = new RegExp(`\\b${name}\\s*:\\s*"([^"]*)"`).exec(topLevel);
    return match?.[1] ?? null;
  };

  const symbolsPos = body.search(/\bsymbols\s*:\s*\[/);
  const symbolsBlock = symbolsPos >= 0 ? extractBalancedBlock(body, symbolsPos, "[", "]") : null;
  const ffiSymbols = symbolsBlock
    ? [...symbolsBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]!)
    : [];

  const depsPos = body.search(/\bdeps\s*:\s*\[/);
  const depsBlock = depsPos >= 0 ? extractBalancedBlock(body, depsPos, "[", "]") : null;
  const deps = depsBlock
    ? [...depsBlock.matchAll(/\bDep\s*\{[\s\S]*?\bname\s*:\s*"([^"]+)"/g)].map((m) => m[1]!)
    : [];

  return {
    name: field("name"),
    toolchain: field("toolchain"),
    src: field("src"),
    entry: field("entry"),
    ffiSymbols,
    deps,
  };
}

export function parseXcconfig(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.replace(/\/\/.*$/, "").trim();
    if (trimmed.length === 0) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    result[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return result;
}

export async function loadIosHostConfig(root: string): Promise<IosHostConfig> {
  const [xcconfigText, plistText, pkgText, mobileText] = await Promise.all([
    readText(join(root, "ios/host.xcconfig")),
    readText(join(root, "ios/Info.plist")),
    readText(join(root, "package.blood")),
    readText(join(root, "venule.toml")).catch(() => null),
  ]);
  const xcconfig = parseXcconfig(xcconfigText);
  const pkg = parseBloodPackage(pkgText);
  const mobile = mobileText !== null ? parseMobileManifest(mobileText) : null;
  const plistBundleId =
    /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plistText)?.[1] ?? "dev.venule.app";
  const bundleId = mobile?.targets.ios.bundleId ?? plistBundleId;
  const deploymentTarget = xcconfig["IPHONEOS_DEPLOYMENT_TARGET"] ?? "17.4";
  const sdkRoot = xcconfig["SDKROOT"] ?? "iphonesimulator";
  const exports = pkg.ffiSymbols.filter((sym) => sym.startsWith("blood_ios_") || sym === "venule_request");

  return {
    bundleIdentifier: bundleId,
    deploymentTarget,
    sdkRoot,
    renderer: "blood.pkg.ui.ios.metal",
    abiHeader: "mac/ui_abi.h",
    exports,
  };
}
