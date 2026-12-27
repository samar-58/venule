/** The framework's side of an app: what a build needs that isn't the app's own. */
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseBloodPackage } from "./manifest.ts";
import { isFile, readText } from "./sys.ts";

/** Where a project's Blood code is: the framework's in `core`, and an app's own and its libraries' beside that. */
export const SOURCES = "framework";
/** The framework's Blood code in the folder `sources`. Apps of the older kind have it in examples/host. */
export const coreFolder = (sources: string): string => join(sources, basename(sources) === SOURCES ? "core" : "host");

/** Finds where a file of the framework is now, for one an app has by a path of an older version. */
export function nowAt(paths: Iterable<string>): (path: string) => string {
  const [all, byName] = [new Set(paths), new Map<string, string>()];
  for (const path of all) byName.set(basename(path), path);
  return (path) => (all.has(path) || !/^(examples\/host|ios|hosts)\//.test(path) ? path : (byName.get(basename(path)) ?? path));
}

export interface TemplateFile {
  readonly path: string;
  readonly content: string;
}

export function titleCaseName(name: string): string {
  return name
    .split("-")
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

/** The app's name where only letters, digits and underscores may be. */
export function packageIdentifier(name: string): string {
  return name.replaceAll("-", "_");
}

async function listFiles(root: string, directory: string, pattern: RegExp): Promise<string[]> {
  const names = await readdir(join(root, directory));
  return names.filter((name) => pattern.test(name)).map((name) => `${directory}/${name}`);
}

export async function template(root: string, path: string): Promise<string> {
  const file = join(root, path);
  if (!(await isFile(file))) throw new Error(`Venule was installed without ${path}. Install it again.`);
  return readText(file);
}

/** The code of a new app, which `venule guide` shows too. */
export async function firstApp(root: string): Promise<string> {
  return (await template(root, "examples/counter/src/main.blood")).replace(/^namespace counter$/m, "namespace app");
}

/** The Blood version every new app is written for, as this checkout's own package names it. */
async function pinnedBlood(root: string): Promise<string> {
  return parseBloodPackage(await template(root, "package.blood")).toolchain ?? "";
}

/**
 * Everything a build needs besides the app's own files, for an app called `name`: the framework's files, and those that
 * differ from app to app only by its name. An app of the older kind has all of them in its folder.
 */
export async function frameworkFiles(root: string, name: string): Promise<TemplateFile[]> {
  const identifier = packageIdentifier(name);
  const applicationId = `dev.venule.${identifier}`;
  const libName = `venule_${identifier}`;
  const displayName = titleCaseName(name);
  const [toolchain, lock, blood] = await Promise.all([template(root, "blood-toolchain.toml"), template(root, "package.lock"), pinnedBlood(root)]);

  const packageBlood = `Package {
    name: "${name}"
    toolchain: "${blood}"
    src: "${SOURCES}"
    entry: "apps.${identifier}.main"
    ffi: .Some {
        value: Ffi {
            symbols: [
                "blood_android_open",
                "blood_android_close",
                "blood_android_event",
                "blood_android_snapshot",
                "blood_android_set_insets",
                "ANativeActivity_onCreate",
                "blood_android_native_activity_on_create",
                "blood_ios_open",
                "blood_ios_close",
                "blood_ios_event",
                "blood_ios_snapshot",
                "venule_request",
            ]
            // Only for tests: an iPhone app is no Mac program to Blood.
            macos: Link { c_sources: ["framework/core/without_phone.c"], c_flags: ["-std=c23"] }
        }
    }
    deps: [
        Dep {
            name: "ui"
            source: .Blood
            allow_ffi: true
            allow_callbacks: ["blood_ui_live_relayout_cb"]
        }
        Dep { name: "ui.android", source: .Blood, allow_ffi: true }
    ]
}
`;

  const hostConfig = `{
  "applicationId": "${applicationId}",
  "libName": "${libName}",
  "minSdk": 28,
  "targetSdk": 36,
  "abis": ["arm64-v8a"],
  "bloodTarget": "android-arm64",
  "hasCode": true,
  "activityClass": "dev.venule.VenuleActivity",
  "renderer": "blood.pkg.ui.android.vulkan",
  "abiHeader": "android/AndroidApp.h",
  "exports": [
    "blood_android_open",
    "blood_android_close",
    "blood_android_event",
    "blood_android_snapshot",
    "blood_android_set_insets",
    "ANativeActivity_onCreate",
    "blood_android_native_activity_on_create",
    "venule_request"
  ],
  "nativeHostSources": [
    "android/host/native_activity.c",
    "android/host/vulkan_android.c",
    "android/host/vulkan_text_android.c",
    "android/host/text_android.c",
    "android/host/text_atlas_android.c",
    "android/host/bootstrap_android.c"
  ],
  "nativeHostLibs": ["android", "log", "m", "dl"]
}
`;

  const androidManifest = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${applicationId}"
    android:versionCode="1"
    android:versionName="0.0.1">

    <uses-sdk
        android:minSdkVersion="28"
        android:targetSdkVersion="36" />

    <!-- Permissions belong in venule.toml. The build adds them here, with the services the app's features need. -->

    <uses-feature
        android:name="android.hardware.vulkan.version"
        android:version="0x401000"
        android:required="true" />
    <uses-feature
        android:name="android.hardware.vulkan.level"
        android:version="0"
        android:required="false" />

    <application
        android:label="@string/app_name"
        android:hasCode="true"
        android:enableOnBackInvokedCallback="true">
        <activity
            android:name="dev.venule.VenuleActivity"
            android:launchMode="singleTask"
            android:hardwareAccelerated="false"
            android:label="@string/app_name"
            android:configChanges="orientation|keyboardHidden|screenSize|screenLayout|smallestScreenSize|density|uiMode|fontScale|keyboard|navigation|layoutDirection|locale"
            android:exported="true">
            <meta-data
                android:name="android.app.lib_name"
                android:value="${libName}" />
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
        <provider
            android:name="dev.venule.FileShareProvider"
            android:authorities="${applicationId}.files"
            android:exported="false"
            android:grantUriPermissions="true" />
    </application>
</manifest>
`;

  const strings = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">${displayName}</string>
</resources>
`;

  const infoPlist = (await template(root, "ios/Info.plist"))
    .replace("dev.venule.counter", `dev.venule.${name}`)
    .replace("<string>Venule</string>", `<string>${displayName}</string>`);

  // Host files are the same in every app, so new ones ship without being listed here.
  const hostFiles = await Promise.all(
    [
      ...(await listFiles(root, "framework/core", /(?<!_tests)\.blood$|\.c$/)),
      ...(await readdir(join(root, SOURCES, "modules"), { recursive: true })).filter((path) => /(?<!_tests)\.(blood|toml|m|h|java)$/.test(path)).map((path) => `${SOURCES}/modules/${path}`),
      ...(await listFiles(root, "hosts/android", /\.(c|h|sh|vert|frag|patch)$/)),
      ...(await listFiles(root, "hosts/android/dev", /\.c$/)),
      ...(await listFiles(root, "hosts/android/java/dev/venule", /\.java$/)),
      ...(await listFiles(root, "hosts/android/java/dev/venule/services", /\.java$/)),
      ...(await listFiles(root, "ios", /\.(m|h|sh|xcconfig|patch|base64)$/)),
      ...(await listFiles(root, "ios/swift", /\.(m|h|swift)$/)),
    ].map(async (path) => ({ path, content: await template(root, path) })),
  );

  return [
    { path: "blood-toolchain.toml", content: toolchain },
    { path: "package.blood", content: packageBlood },
    { path: "package.lock", content: lock },
    { path: "hosts/android/host.json", content: hostConfig },
    { path: "hosts/android/AndroidManifest.xml", content: androidManifest },
    { path: "hosts/android/res/values/strings.xml", content: strings },
    { path: "ios/Info.plist", content: infoPlist },
    ...hostFiles,
  ].sort((a, b) => a.path.localeCompare(b.path));
}

