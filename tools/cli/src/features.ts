/**
 * What each phone feature has to be declared as, and which features an app uses. The builds declare from this
 * what the system gives without asking, and refuse to build when the app forgot what people are asked for.
 */
import { readdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { coreFolder } from "./framework.ts";
import { type MobileManifest, parseBloodPackage } from "./manifest.ts";
import { readText } from "./sys.ts";

const PERMISSION = "android.permission.";
const SERVICES = "dev.venule.services.";

const JOB = `android:permission="${PERMISSION}BIND_JOB_SERVICE"`;
const service = (name: string, attributes: string) =>
  `        <service android:name="${SERVICES}${name}" ${attributes} android:exported="false" />`;

/** Hears a restart and a changed clock, to set alarms again. The names must match Notifications.java. */
export const NOTIFICATION_RECEIVER = `        <receiver
            android:name="${SERVICES}Notifications$Receiver"
            android:exported="false">
            <intent-filter>
                <action android:name="android.intent.action.BOOT_COMPLETED" />
                <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />
                <action android:name="android.intent.action.TIMEZONE_CHANGED" />
                <action android:name="android.intent.action.TIME_SET" />
            </intent-filter>
        </receiver>`;

export interface Feature {
  readonly name: string;
  /** The requests in framework/core that need it. */
  readonly services: RegExp;
  /** Calls that only need it with some arguments. */
  readonly calls?: RegExp;
  /** The app has to name this too for `calls` to count, where another module has a call like it. */
  readonly type?: RegExp;
  readonly android?: {
    /** What the app asks its user for. One of them is enough. The app declares these itself. */
    readonly asks?: readonly string[];
    /** What to call it under `permissions`. */
    readonly key?: string;
    /** Given without asking, so the build declares them. */
    readonly permissions?: readonly string[];
    /** Asked for by the framework when it is needed, up to the Android version (as an API level) that no longer does. */
    readonly until?: Readonly<Record<string, number>>;
    /** Hardware a permission would otherwise make Google Play insist on. */
    readonly hardware?: readonly string[];
    readonly component?: string;
    readonly setting?: Setting;
  };
  readonly ios?: {
    /** The Info.plist key for the reason people read, and its name in venule.toml. */
    readonly reason?: string;
    readonly key?: string;
    readonly backgroundMode?: string;
    /** `VENULE_WITHOUT_<this>` keeps the code out of the app. See ios/PhoneServices.h. */
    readonly code?: string;
    readonly setting?: Setting;
  };
}

/** Something else venule.toml has to say, and how to say it. */
export interface Setting {
  readonly name: "redirects" | "apple";
  readonly write: string;
}

/**
 * `s.sign_in.start(mut s.phone, provider)`: it is SignIn that asks the phone, not the app. Languages are started in the
 * same way, with the name of one.
 */
const SIGN_IN = /\.start\s*\(\s*mut\s+[\w.]*phone(?:\.raw)?\s*,\s*(?!\s|")/;

/** `v.picture(.Web(url), ..)`: the framework fetches that picture. */
const ONLINE = new RegExp(String.raw`${SIGN_IN.source}|\.Web\s*\(`);

const asked = (name: string) => new RegExp(String.raw`permissions?[._](?:status|request)\W[^)]*(?:\.${name}\b|"${name.toLowerCase()}")`);

export const FEATURES = {
  camera: {
    name: "the camera", services: /^(camera\.take|live_camera\.open)$/, calls: asked("Camera"),
    android: { asks: ["CAMERA"], key: "camera", hardware: ["camera", "camera.autofocus"] },
    ios: { reason: "NSCameraUsageDescription", key: "camera", code: "CAMERA" },
  },
  location: {
    name: "location", services: /^location\./, calls: asked("Location"),
    android: { asks: ["ACCESS_FINE_LOCATION", "ACCESS_COARSE_LOCATION"], key: "location", hardware: ["location", "location.gps"] },
    ios: { reason: "NSLocationWhenInUseUsageDescription", key: "location", code: "LOCATION" },
  },
  // The compass comes from Core Location, and Apple wants a reason from every app with that in it.
  heading: {
    name: "the compass", services: /^$/, calls: /\bwatch_motion\s*\([^)]*\.Heading\b/,
    ios: { reason: "NSLocationWhenInUseUsageDescription", key: "location" },
  },
  microphone: {
    name: "the microphone", services: /^(sound|live_camera)\.record$/, calls: asked("Microphone"),
    android: { asks: ["RECORD_AUDIO"], key: "microphone", hardware: ["microphone"] },
    ios: { reason: "NSMicrophoneUsageDescription", key: "microphone", code: "MICROPHONE" },
  },
  notifications: {
    name: "notifications", services: /^notifications\.schedule/, calls: asked("Notifications"),
    android: { asks: ["POST_NOTIFICATIONS"], key: "notifications", permissions: ["RECEIVE_BOOT_COMPLETED"], component: NOTIFICATION_RECEIVER },
  },
  biometrics: {
    name: "Face ID", services: /^biometrics\./,
    android: { permissions: ["USE_BIOMETRIC"] },
    ios: { reason: "NSFaceIDUsageDescription", key: "face_id", code: "BIOMETRICS" },
  },
  photos: {
    name: "the photo library", services: /^files\.save_photo$/,
    android: { until: { WRITE_EXTERNAL_STORAGE: 28 } },
    ios: { reason: "NSPhotoLibraryAddUsageDescription", key: "photos", code: "PHOTOS" },
  },
  calendar: {
    name: "the calendar", services: /^calendar\./,
    ios: { reason: "NSCalendarsWriteOnlyAccessUsageDescription", key: "calendars", code: "CALENDAR" },
  },
  motion: { name: "motion", services: /^motion\./, ios: { code: "MOTION" } },
  internet: {
    name: "the internet",
    services: /^(http|socket|transfers)\.|^background\.schedule_refresh$|^embeds\.(web|video)$/, calls: ONLINE,
    android: { permissions: ["INTERNET"] },
  },
  network: { name: "the network's state", services: /^system_state\.watch_network$/, android: { permissions: ["ACCESS_NETWORK_STATE"] } },
  haptics: { name: "haptics", services: /^device\.haptic$/, android: { permissions: ["VIBRATE"] } },

  sign_in: {
    name: "sign-in", services: /^sign_in\.web$/, calls: SIGN_IN, type: /\bvenule\.SignIn\b/,
    android: { setting: { name: "redirects", write: 'redirects = ["com.yourname.app.signin:/provider"] under [app.sign_in], with the address the provider sends people back to' } },
  },
  apple_sign_in: {
    name: "Sign in with Apple", services: /^sign_in\.apple(_state)?$/, calls: /\.start_apple\s*\(/,
    ios: { setting: { name: "apple", write: "apple = true under [app.sign_in]" } },
  },

  // Background work. Both stores ask why an app has it, so it is only there in apps that use it.
  background_sound: {
    name: "background sound", services: /^sound\.play_background$/,
    android: {
      permissions: ["FOREGROUND_SERVICE", "FOREGROUND_SERVICE_MEDIA_PLAYBACK"],
      component: service("Sound$PlaybackService", 'android:foregroundServiceType="mediaPlayback"'),
    },
    ios: { backgroundMode: "audio" },
  },
  // It starts while the app is open and shows a notification, so it needs no ACCESS_BACKGROUND_LOCATION.
  background_location: {
    name: "background location", services: /^location\.watch_background$/,
    android: {
      permissions: ["FOREGROUND_SERVICE", "FOREGROUND_SERVICE_LOCATION"],
      component: service("Location$TrackingService", 'android:foregroundServiceType="location"'),
    },
    ios: { backgroundMode: "location" },
  },
  background_refresh: {
    name: "background refresh", services: /^background\.schedule_refresh$/,
    // Since Android 14 a job that waits for a network throws without ACCESS_NETWORK_STATE.
    android: { permissions: ["INTERNET", "ACCESS_NETWORK_STATE", "RECEIVE_BOOT_COMPLETED"], component: service("Background$RefreshJobService", JOB) },
    ios: { backgroundMode: "fetch" },
  },
  background_transfers: {
    name: "background transfers", services: /^transfers\.bg_(download|upload)$/,
    android: { permissions: ["INTERNET", "ACCESS_NETWORK_STATE", "RUN_USER_INITIATED_JOBS"], component: service("Transfers$TransferJobService", JOB) },
  },
} as const satisfies Record<string, Feature>;

export type FeatureName = keyof typeof FEATURES;

export const feature = (name: FeatureName): Feature => FEATURES[name];
export const FEATURE_NAMES = Object.keys(FEATURES) as readonly FeatureName[];

export interface FeatureUse {
  readonly feature: FeatureName;
  /** Where it is first used, such as `examples/shop/main.blood:12`. */
  readonly at: string;
  /** Set for native code, which only one of the phones has. */
  readonly platform?: "android" | "ios";
}

/** The Blood files in a folder, without tests. */
export async function bloodFiles(directory: string): Promise<string[]> {
  const names = await readdir(directory, { recursive: true }).catch(() => [] as string[]);
  return names.filter((name) => name.endsWith(".blood") && !name.endsWith("_tests.blood")).sort();
}

/** Blanks `//` comments, keeping every line where it was. */
export function withoutComments(source: string): string {
  return source.replace(/"(?:[^"\\\n]|\\.)*"|\/\/.*/g, (match) => (match.startsWith("//") ? "" : match));
}

/** Blanks what is inside strings, where a call is only text. */
export const withoutStrings = (source: string): string => source.replace(/"(?:[^"\\\n]|\\.)*"/g, (match) => `"${" ".repeat(match.length - 2)}"`);

function featuresOf(source: string): FeatureName[] {
  const services = [...source.matchAll(/\bsend\s*\(\s*"([a-z_]+\.[a-z_]+)"/g)].map((match) => match[1]!);
  return FEATURE_NAMES.filter((name) => {
    const { services: wanted, calls } = feature(name);
    return services.some((found) => wanted.test(found)) || (calls?.test(source) ?? false);
  });
}

/** What each `Phone` method of the framework needs, read from its code, so a new one is noticed without a list here. */
async function phoneMethods(directories: readonly string[]): Promise<Map<string, ReadonlySet<FeatureName>>> {
  const bodies = new Map<string, string>();
  const files = (await Promise.all(directories.map(async (from) => (await bloodFiles(from)).map((name) => join(from, name))))).flat();
  for (const path of files) {
    const source = withoutComments(await readText(path));
    for (const item of source.split(/^(?=(?:pub |priv )?fn )/m)) {
      const method = /^(?:pub |priv )?fn Phone\.(\w+)/.exec(item)?.[1];
      if (method !== undefined) bodies.set(method, item.slice(item.indexOf("(")));
    }
  }
  const needs = new Map([...bodies].map(([method, body]) => [method, new Set(featuresOf(body))] as const));
  // Some methods only call another one.
  for (let changed = true; changed;) {
    changed = false;
    for (const [method, body] of bodies) {
      const mine = needs.get(method)!;
      const before = mine.size;
      for (const [, called] of body.matchAll(/\.(\w+)\s*\(/g)) for (const name of needs.get(called!) ?? []) mine.add(name);
      changed ||= mine.size > before;
    }
  }
  return needs;
}

/** The folder that has the framework's Blood code and the libraries'. */
export async function sourcesFolder(root: string, manifest: MobileManifest): Promise<string> {
  const source = await readText(join(root, "package.blood")).then((text) => parseBloodPackage(text).src).catch(() => null);
  return source === null ? dirname(join(root, dirname(manifest.app.entry))) : join(root, source);
}

/** The app's own Blood code and its Venule libraries', without comments and tests. */
export async function appSources(root: string, manifest: MobileManifest): Promise<Array<{ readonly path: string; readonly source: string }>> {
  const folders = [join(root, dirname(manifest.app.entry)), join(await sourcesFolder(root, manifest), "libraries")];
  const files = (await Promise.all(folders.map(async (from) => (await bloodFiles(from)).map((name) => join(from, name))))).flat();
  return Promise.all(files.map(async (path) => ({ path: relative(root, path), source: withoutComments(await readText(path)) })));
}

/**
 * The features the app's own code asks for, and its Venule libraries', which are copied into it. Code in other Blood
 * packages isn't read: what only they use has to be declared in venule.toml.
 */
export async function usedFeatures(root: string, manifest: MobileManifest): Promise<FeatureUse[]> {
  const folder = await sourcesFolder(root, manifest);
  const methods = await phoneMethods([coreFolder(folder), join(folder, "modules")]);
  const sources = await appSources(root, manifest);
  // An app may have a function of its own by the same name. Which one is called can't be told apart here.
  const own = new Set(sources.flatMap(({ source }) => [...source.matchAll(/\bfn (?!Phone\.)\w+\.(\w+)/g)].map((match) => match[1]!)));

  const uses = new Map<FeatureName, string>();
  for (const { path, source } of sources) {
    const found = new Map<FeatureName, number>();
    const add = (name: FeatureName, index: number) => found.set(name, Math.min(index, found.get(name) ?? index));
    for (const match of withoutStrings(source).matchAll(/\.(\w+)\s*\(/g)) {
      if (own.has(match[1]!)) continue;
      for (const name of methods.get(match[1]!) ?? []) add(name, match.index);
    }
    for (const name of featuresOf(source)) {
      const { services, calls, type } = feature(name);
      for (const match of source.matchAll(/\bsend\s*\(\s*"([a-z_]+\.[a-z_]+)"/g)) if (services.test(match[1]!)) add(name, match.index);
      const call = type === undefined || sources.some((file) => type.test(file.source)) ? calls?.exec(source) : null;
      if (call) add(name, call.index);
    }
    for (const [name, index] of found) {
      if (!uses.has(name)) uses.set(name, `${path}:${source.slice(0, index).split("\n").length}`);
    }
  }
  return [...uses].map(([name, at]) => ({ feature: name, at }));
}

export interface Declared {
  /** Every Android permission the app declares itself. */
  readonly android: ReadonlySet<string>;
  /** Every reason in the app's Info.plist. */
  readonly ios: ReadonlySet<string>;
  readonly settings: ReadonlySet<Setting["name"]>;
}

/** What the app uses without declaring, and what to write where. */
export function undeclared(uses: readonly FeatureUse[], declared: Declared, platform: "android" | "ios" | "both" = "both"): string[] {
  const errors: string[] = [];
  const reasons = new Set<string>();
  for (const { feature: used, at, platform: only } of uses) {
    const { name, ...need } = feature(used);
    const android = only === "ios" ? undefined : need.android;
    const ios = only === "android" ? undefined : need.ios;
    if (platform !== "ios" && android?.asks && !android.asks.some((permission) => declared.android.has(PERMISSION + permission))) {
      errors.push(`${at} uses ${name}. Declare it in venule.toml: add "${android.key}" to permissions under [targets.android].`);
    }
    if (platform !== "android" && ios?.reason && !declared.ios.has(ios.reason) && !reasons.has(ios.reason)) {
      reasons.add(ios.reason);
      errors.push(`${at} uses ${name}. Say why in venule.toml, for people to read when they are asked: ${ios.key} = "..." under [targets.ios.permissions].`);
    }
    for (const setting of [platform === "ios" ? undefined : android?.setting, platform === "android" ? undefined : ios?.setting]) {
      if (setting && !declared.settings.has(setting.name)) errors.push(`${at} uses ${name}. Declare it in venule.toml: ${setting.write}.`);
    }
  }
  return errors;
}

/** `name` as Android spells it. */
export const androidPermission = (name: string): string => PERMISSION + name;
