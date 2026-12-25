/**
 * Puts together what an app declares to each system: what venule.toml says, what its own AndroidManifest.xml and
 * Info.plist say, and what the features it uses need.
 */
import { join } from "node:path";
import { manifestPermissions, missingReasons, type NativeDeclarations, nativeDeclarations } from "./declare_native.ts";
import { androidPermission, type Declared, feature, FEATURE_NAMES, type FeatureName, type FeatureUse, NOTIFICATION_RECEIVER, undeclared, usedFeatures } from "./features.ts";
import { ANDROID_PERMISSION_ALIASES, IOS_PERMISSION_ALIASES, type MobileManifest, type SignInManifest } from "./manifest.ts";
import { readText } from "./sys.ts";

/** Text of an XML file without its comments, which may hold things that look declared. */
export const withoutXmlComments = (xml: string): string => xml.replace(/<!--[\s\S]*?-->[ \t]*\n?/g, "");

const namesIn = (xml: string, tag: string): string[] =>
  [...xml.matchAll(new RegExp(`<${tag}\\b[^>]*?android:name="([^"]+)"`, "g"))].map((match) => match[1]!);

const SIGN_IN_ACTIVITY = "dev.venule.services.SignInActivity";

/** Takes people back from the browser. A page that isn't ours can't be sure of a scheme, so https is verified. */
function signInActivity(redirects: readonly string[]): string {
  const data = new Set(redirects.map((redirect) => {
    const { protocol, host, pathname } = new URL(redirect);
    return protocol === "https:"
      ? `<data android:scheme="https" android:host="${host}" android:path="${pathname}" />`
      : `<data android:scheme="${protocol.slice(0, -1)}" />`; // Android ignores a path without a host.
  }));
  const filters = [...data].map((line) => `            <intent-filter${line.includes("android:host") ? ' android:autoVerify="true"' : ""}>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                ${line}
            </intent-filter>`);
  return `        <activity android:name="${SIGN_IN_ACTIVITY}" android:exported="true"
            android:theme="@android:style/Theme.NoDisplay">
${filters.join("\n")}
        </activity>`;
}

/** The usage descriptions in an Info.plist, by key. */
export const reasonsIn = (plist: string): string[] =>
  [...withoutXmlComments(plist).matchAll(/<key>(NS\w+UsageDescription)<\/key>/g)].map((match) => match[1]!);

/** What venule.toml decides about when it has a `permissions` list. Others in the app's own manifest stay. */
const MANAGED_ANDROID = new Set(Object.values(ANDROID_PERMISSION_ALIASES).flat());
export const MANAGED_IOS: ReadonlySet<string> = new Set(Object.values(IOS_PERMISSION_ALIASES));

function declaredAndroid(manifest: MobileManifest, xml: string): Set<string> {
  const own = manifestPermissions(xml).asks;
  const listed = manifest.targets.android.permissions;
  const all = new Set(listed === undefined ? own : [...own.filter((name) => !MANAGED_ANDROID.has(name)), ...listed]);
  if (all.has("android.permission.ACCESS_FINE_LOCATION")) all.add("android.permission.ACCESS_COARSE_LOCATION");
  return all;
}

function declaredIos(manifest: MobileManifest, plist: string): Set<string> {
  const own = reasonsIn(plist);
  const listed = manifest.targets.ios.permissions;
  return new Set(listed === undefined ? own : [...own.filter((key) => !MANAGED_IOS.has(key)), ...Object.keys(listed)]);
}

export interface Declarations {
  readonly uses: readonly FeatureUse[];
  readonly declared: Declared;
  /** Used, or named under `background`. */
  readonly active: ReadonlySet<FeatureName>;
  readonly signIn: SignInManifest;
  /** Already counted in `declared`, except what Maven libraries bring. */
  readonly native: NativeDeclarations;
}

export async function declarations(root: string, manifest: MobileManifest): Promise<Declarations> {
  const [uses, xml, plist] = await Promise.all([
    usedFeatures(root, manifest),
    readText(join(root, "hosts/android/AndroidManifest.xml")).catch(() => ""),
    readText(join(root, "ios/Info.plist")).catch(() => ""),
  ]);
  const native = await nativeDeclarations(root);
  const signIn = manifest.app.signIn ?? { redirects: [], apple: false };
  const redirected = signIn.redirects.length > 0 || withoutXmlComments(xml).includes(`"${SIGN_IN_ACTIVITY}"`);
  return {
    uses,
    signIn,
    native,
    declared: {
      // The build merges the native ones in whatever venule.toml lists.
      android: new Set([...declaredAndroid(manifest, xml), ...native.permissions]),
      ios: new Set([...declaredIos(manifest, plist), ...native.plistReasons]),
      settings: new Set([...(redirected ? ["redirects" as const] : []), ...(signIn.apple ? ["apple" as const] : [])]),
    },
    active: new Set([
      ...uses.map((use) => use.feature),
      ...(manifest.app.background ?? []).map((name) => `background_${name}` as const),
    ]),
  };
}

/** What the app uses and doesn't declare, for a build, `dev` or `doctor` to stop at. */
export async function undeclaredFeatures(root: string, manifest: MobileManifest, platform?: "android" | "ios"): Promise<string[]> {
  const { uses, declared, native } = await declarations(root, manifest);
  // Java that works with a library's class may count on what that library asks for. The phone's own features don't:
  // they also need what the build adds for a permission the app itself lists.
  const withLibraries = { ...declared, android: new Set([...declared.android, ...native.brought.keys()]) };
  return [
    ...undeclared(uses, declared, platform),
    ...undeclared(native.uses, withLibraries, platform),
    ...(platform === "android" ? [] : missingReasons(native.reasons, declared.ios)),
  ];
}

const escapeName = (name: string) => name.replace(/[.$]/g, "\\$&");

/**
 * The features' share of an AndroidManifest.xml. `everything` also declares all that is given without asking, for
 * `venule dev`: the app installed first has to run code that is written later.
 */
export function declareAndroid(xml: string, { active, declared, signIn, native }: Declarations, everything = false): string {
  const wanted = FEATURE_NAMES.filter((name) => {
    const asks = feature(name).android?.asks;
    if (asks) return asks.some((permission) => declared.android.has(androidPermission(permission)));
    return everything || active.has(name) || native.uses.some((use) => use.feature === name);
  }).map((name) => feature(name).android ?? {});
  const until = new Map(wanted.flatMap((need) => Object.entries(need.until ?? {}).map(([name, version]) => [androidPermission(name), version] as const)));
  for (const name of declared.android) until.delete(name); // Declared by the app, for whatever it does with it.
  const permissions = new Set([...declared.android, ...until.keys(), ...wanted.flatMap((need) => (need.permissions ?? []).map(androidPermission))]);

  let out = xml.replace(/[ \t]*<uses-permission\b[^>]*?android:name="([^"]+)"[^>]*\/>[ \t]*\r?\n?/g, (line, name: string) =>
    permissions.delete(name) ? line : "");
  const brings = FEATURE_NAMES.map((name) => feature(name).android ?? {})
    .filter(({ asks = [] }) => asks.some((permission) => native.brought.has(androidPermission(permission))));
  const hardware = new Set([...wanted, ...brings].flatMap((need) => need.hardware ?? []).map((name) => `android.hardware.${name}`));
  for (const name of namesIn(out, "uses-feature")) hardware.delete(name);
  const lines = [
    ...[...permissions].sort().map((name) => `    <uses-permission android:name="${name}"${until.has(name) ? ` android:maxSdkVersion="${until.get(name)}"` : ""} />\n`),
    ...[...hardware].sort().map((name) => `    <uses-feature android:name="${name}" android:required="false" />\n`),
  ];
  if (lines.length > 0) out = out.replace(/<uses-sdk\b[^>]*\/>[ \t]*\r?\n/, (sdk) => `${sdk}\n${lines.join("")}`);

  // Apps from before the build wrote this one have it in their manifest, and it missed changes of the clock.
  const receiver = new RegExp(`[ \\t]*<receiver\\b[^>]*?android:name="dev\\.venule\\.services\\.Notifications\\$Receiver"[^>]*?(?:/>|>[\\s\\S]*?</receiver>)[ \\t]*\\n?`);
  const hadReceiver = receiver.test(out);
  out = out.replace(receiver, "");
  const components = new Set(wanted.flatMap((need) => (need.component === undefined ? [] : [need.component])));
  if (hadReceiver) components.add(NOTIFICATION_RECEIVER);
  if (signIn.redirects.length > 0) components.add(signInActivity(signIn.redirects));
  const missing = [...components].filter((component) => {
    const name = /android:name="([^"]+)"/.exec(component)![1]!;
    return !new RegExp(`android:name="${escapeName(name)}"`).test(out);
  });
  return missing.length === 0 ? out : out.replace(/[ \t]*<\/application>/, (end) => `${missing.join("\n")}\n${end}`);
}

export interface IosDeclarations {
  readonly backgroundModes: readonly string[];
  /** Code to leave out, as in `VENULE_WITHOUT_CAMERA`. */
  readonly without: readonly string[];
  readonly refresh: boolean;
  /** What the app has to be signed for, as JSON values. The provisioning profile has to allow it. */
  readonly entitlements: Readonly<Record<string, unknown>>;
}

export function declareIos({ active, declared, signIn, native }: Declarations, everything = false): IosDeclarations {
  const on = (name: FeatureName) => everything || active.has(name);
  return {
    backgroundModes: [...new Set([...FEATURE_NAMES.flatMap((name) => (on(name) ? (feature(name).ios?.backgroundMode ?? []) : [])), ...native.backgroundModes])],
    without: FEATURE_NAMES.flatMap((name) => {
      const ios = feature(name).ios;
      if (ios?.code === undefined) return [];
      const kept = ios.reason === undefined
        ? on(name) || declared.ios.has("NSMotionUsageDescription")
        : declared.ios.has(ios.reason);
      return kept ? [] : [ios.code];
    }),
    refresh: on("background_refresh"),
    entitlements: { ...(signIn.apple ? { "com.apple.developer.applesignin": ["Default"] } : {}), ...native.entitlements },
  };
}
