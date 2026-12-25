/**
 * What code outside the app's own Blood declares and uses: the Java, Swift and Objective-C in native/ and in Venule
 * libraries, and the Maven libraries in libraries.lock. declare.ts counts it with the rest.
 */
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { type FeatureName, type FeatureUse, withoutComments, withoutStrings } from "./features.ts";
import { loadLibraries, nativeFolders, readLock } from "./libraries.ts";
import { readText, run } from "./sys.ts";

/** Something Apple wants a reason for, by the classes that do it. */
export interface Reason {
  readonly name: string;
  /** Info.plist keys. Any one of them will do. */
  readonly keys: readonly string[];
  /** What to call the first one under [targets.ios.permissions]. */
  readonly key: string;
  readonly classes: readonly string[];
}

/** https://developer.apple.com/documentation/uikit/requesting-access-to-protected-resources */
export const REASONS: readonly Reason[] = [
  { name: "the camera", keys: ["NSCameraUsageDescription"], key: "camera", classes: ["AVCaptureDevice", "UIImagePickerController"] },
  { name: "the microphone", keys: ["NSMicrophoneUsageDescription"], key: "microphone", classes: ["AVAudioRecorder"] },
  {
    name: "location", keys: ["NSLocationWhenInUseUsageDescription", "NSLocationAlwaysAndWhenInUseUsageDescription"], key: "location",
    classes: ["CLLocationManager"],
  },
  { name: "Face ID", keys: ["NSFaceIDUsageDescription"], key: "face_id", classes: ["LAContext"] },
  { name: "the photo library", keys: ["NSPhotoLibraryAddUsageDescription", "NSPhotoLibraryUsageDescription"], key: "photos", classes: ["PHPhotoLibrary"] },
  {
    name: "the calendar", keys: ["NSCalendarsWriteOnlyAccessUsageDescription", "NSCalendarsFullAccessUsageDescription"], key: "calendars",
    classes: ["EKEventStore"],
  },
  { name: "contacts", keys: ["NSContactsUsageDescription"], key: "contacts", classes: ["CNContactStore"] },
  { name: "motion history", keys: ["NSMotionUsageDescription"], key: "motion", classes: ["CMPedometer", "CMMotionActivityManager"] },
  { name: "Bluetooth", keys: ["NSBluetoothAlwaysUsageDescription"], key: "NSBluetoothAlwaysUsageDescription", classes: ["CBCentralManager", "CBPeripheralManager"] },
  { name: "speech recognition", keys: ["NSSpeechRecognitionUsageDescription"], key: "NSSpeechRecognitionUsageDescription", classes: ["SFSpeechRecognizer"] },
  { name: "tracking", keys: ["NSUserTrackingUsageDescription"], key: "NSUserTrackingUsageDescription", classes: ["ATTrackingManager"] },
];

export interface ReasonUse {
  readonly reason: Reason;
  /** `native/ios/Scan.swift:12`, or the library it is in. */
  readonly at: string;
}

/** The reasons that are missing from an Info.plist with these keys, and what to write. */
export function missingReasons(uses: readonly ReasonUse[], declared: ReadonlySet<string>): string[] {
  const missing = new Map<Reason, string>();
  for (const { reason, at } of uses) if (!missing.has(reason) && !reason.keys.some((key) => declared.has(key))) missing.set(reason, at);
  return [...missing].map(([{ name, key }, at]) =>
    `${at} uses ${name}. Say why in venule.toml, for people to read when they are asked: ${key} = "..." under [targets.ios.permissions].`);
}

/** The Java classes that need a permission. Google's and other libraries' bring theirs in their manifests. */
const JAVA: Partial<Record<FeatureName, RegExp>> = {
  camera: /\b(CameraManager|CameraDevice)\b/,
  location: /\bLocationManager\b/,
  microphone: /\b(AudioRecord|MediaRecorder|SpeechRecognizer)\b/,
  notifications: /\bNotificationManager(Compat)?\b/,
  biometrics: /\bBiometricPrompt\b/,
  internet: /\b(HttpURLConnection|HttpsURLConnection|URLConnection|OkHttpClient|WebView|Socket|SSLSocket)\b/,
  network: /\bConnectivityManager\b/,
  haptics: /\bVibrator(Manager)?\b/,
};

const manifestTag = /<uses-permission(?:-sdk-23)?\b[^>]*>/g;

/** The permissions a manifest asks for, and those it takes away from libraries with `tools:node="remove"`. */
export function manifestPermissions(xml: string): { readonly asks: string[]; readonly removes: string[] } {
  const [asks, removes]: [string[], string[]] = [[], []];
  for (const [tag] of xml.replace(/<!--[\s\S]*?-->/g, "").matchAll(manifestTag)) {
    const name = /\bandroid:name="([^"]+)"/.exec(tag)?.[1];
    if (name !== undefined) (/\btools:node="remove(All)?"/.test(tag) ? removes : asks).push(name);
  }
  return { asks, removes };
}

/** What the manifest in an AAR asks people's phones for. Names it makes from the app's own are left out. */
export async function aarPermissions(file: string): Promise<string[]> {
  if (!file.endsWith(".aar")) return [];
  const { stdout } = await run(["unzip", "-p", file, "AndroidManifest.xml"]);
  return [...new Set(manifestPermissions(stdout).asks)].filter((name) => !name.includes("${")).sort();
}

export interface NativeDeclarations {
  /** Only for Android. */
  readonly uses: readonly FeatureUse[];
  readonly reasons: readonly ReasonUse[];
  /** What the app's own native manifests ask for, and its libraries' folders. */
  readonly permissions: ReadonlySet<string>;
  /** Usage descriptions in native Info.plist files. */
  readonly plistReasons: ReadonlySet<string>;
  readonly backgroundModes: readonly string[];
  /** What libraries need the app to be signed for. */
  readonly entitlements: Readonly<Record<string, unknown>>;
  /** Permissions that come with Maven libraries, and the first library that has each. */
  readonly brought: ReadonlyMap<string, string>;
}

async function sources(root: string, folder: string, pattern: RegExp): Promise<Array<{ readonly path: string; readonly source: string }>> {
  if (!existsSync(folder)) return [];
  const names = (await readdir(folder, { recursive: true })).filter((name) => pattern.test(name)).sort();
  return Promise.all(names.map(async (name) => {
    const text = (await readText(join(folder, name))).replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    return { path: relative(root, join(folder, name)), source: withoutStrings(withoutComments(text)) };
  }));
}

const lineOf = (source: string, index: number): number => source.slice(0, index).split("\n").length;

export async function nativeDeclarations(root: string): Promise<NativeDeclarations> {
  const uses = new Map<FeatureName, FeatureUse>();
  const reasons: ReasonUse[] = [];
  const permissions = new Set<string>();
  const plistReasons = new Set<string>();
  const backgroundModes = new Set<string>();
  const removed = new Set<string>();

  for (const { path } of await nativeFolders(root)) {
    for (const { path: at, source } of await sources(root, join(path, "android"), /\.java$/)) {
      for (const [name, pattern] of Object.entries(JAVA) as Array<[FeatureName, RegExp]>) {
        const found = pattern.exec(source);
        if (found && !uses.has(name)) uses.set(name, { feature: name, at: `${at}:${lineOf(source, found.index)}`, platform: "android" });
      }
    }
    for (const { path: at, source } of await sources(root, join(path, "ios"), /\.(swift|m|mm|h)$/)) {
      for (const reason of REASONS) {
        const found = new RegExp(`\\b(${reason.classes.join("|")})\\b`).exec(source);
        if (found) reasons.push({ reason, at: `${at}:${lineOf(source, found.index)}` });
      }
    }
    const { asks, removes } = manifestPermissions(await readText(join(path, "android/AndroidManifest.xml")).catch(() => ""));
    for (const name of asks) permissions.add(name);
    for (const name of removes) removed.add(name);
    const plist = await readText(join(path, "ios/Info.plist")).catch(() => "");
    for (const [, key] of plist.matchAll(/<key>(NS\w+UsageDescription)<\/key>/g)) plistReasons.add(key!);
    const modes = /<key>UIBackgroundModes<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? "";
    for (const [, mode] of modes.matchAll(/<string>([^<]*)<\/string>/g)) backgroundModes.add(mode!);
  }

  const brought = new Map<string, string>();
  const bring = (library: string, names: readonly string[]) => {
    for (const name of names) if (!removed.has(name) && !brought.has(name)) brought.set(name, library);
  };
  const { android } = await readLock(root);
  for (const { name, permissions: asks = [] } of android?.libraries ?? []) bring(name, asks);
  const settings = existsSync(join(root, "venule.toml")) ? await loadLibraries(root) : null;
  for (const file of settings?.android.files ?? []) bring(basename(file), await aarPermissions(file));
  return { uses: [...uses.values()], reasons, permissions, plistReasons, backgroundModes: [...backgroundModes], entitlements: settings?.ios.entitlements ?? {}, brought };
}

/** What compiled code would be asked a reason for, by the classes it refers to. Apple looks at the same. */
export async function reasonsInBinary(path: string, name: string): Promise<ReasonUse[]> {
  const { stdout } = await run(["nm", "-u", path]);
  const classes = new Set([...stdout.matchAll(/_OBJC_CLASS_\$_(\w+)$/gm)].map((match) => match[1]!));
  return REASONS.filter((reason) => reason.classes.some((type) => classes.has(type))).map((reason) => ({ reason, at: name }));
}
