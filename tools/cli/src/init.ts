import { chmod, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseBloodPackage } from "./manifest.ts";
import { RECORD, recordOf } from "./record.ts";
import { isFile, readText } from "./sys.ts";

export const PROJECT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;

export class InitError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "InitError";
  }
}

export interface InitOptions {
  readonly root: string;
  readonly output: string;
  readonly name?: string;
  /** The CLI's own version, noted in the app for `upgrade`. */
  readonly version: string;
}

export interface InitResult {
  readonly ok: true;
  readonly command: "init";
  readonly project: string;
  readonly path: string;
  readonly files: readonly string[];
}

export interface TemplateFile {
  readonly path: string;
  readonly content: string;
}

function projectNameFromPath(path: string): string {
  const name = basename(path);
  // `basename("/")` is empty on POSIX. This also gives a useful validation
  // error instead of ever trying to create a project at the filesystem root.
  return name.length > 0 ? name : "";
}

function titleCaseName(name: string): string {
  return name
    .split("-")
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function packageIdentifier(name: string): string {
  return name.replaceAll("-", "_");
}

function validateProjectName(name: string): void {
  if (!PROJECT_NAME_PATTERN.test(name)) {
    throw new InitError(
      "E_INIT_NAME",
      `Project name must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens (got ${JSON.stringify(name)})`,
    );
  }
}

async function listFiles(root: string, directory: string, pattern: RegExp): Promise<string[]> {
  const names = await readdir(join(root, directory));
  return names.filter((name) => pattern.test(name)).map((name) => `${directory}/${name}`);
}

async function template(root: string, path: string): Promise<string> {
  const file = join(root, path);
  if (!(await isFile(file))) throw new InitError("E_INIT_TEMPLATE", `Missing scaffold template: ${path}`);
  return readText(file);
}

const GITIGNORE = `.DS_Store
.env
.env.*
build/
.blood/
.idea/
.vscode/
node_modules/
`;

/** The Blood version every new app is written for, as this checkout's own package names it. */
async function pinnedBlood(root: string): Promise<string> {
  return parseBloodPackage(await template(root, "package.blood")).toolchain ?? "";
}

/** Every file of a new app called `name`. `upgrade` compares an older app with these. */
export async function renderTemplates(root: string, name: string): Promise<TemplateFile[]> {
  const identifier = packageIdentifier(name);
  const applicationId = `dev.venule.${identifier}`;
  const libName = `venule_${identifier}`;
  const displayName = titleCaseName(name);
  const [attributes, toolchain, lock, blood, license, main, android, ios, tests] = await Promise.all([
    template(root, ".gitattributes"),
    template(root, "blood-toolchain.toml"),
    template(root, "package.lock"),
    pinnedBlood(root),
    template(root, "LICENSE"),
    template(root, "examples/counter/main.blood"),
    template(root, "examples/counter/android.blood"),
    template(root, "examples/counter/ios.blood"),
    template(root, "examples/counter/counter_tests.blood"),
  ]);

  const packageBlood = `Package {
    name: "${name}"
    toolchain: "${blood}"
    src: "examples"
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

  const mobileManifest = `[app]
name = "${name}"
entry = "examples/${identifier}/main.blood"
ui_package = "ui"

[toolchain]
compiler = "blood"
version = "pinned-by-project"

[targets.ios]
minimum_os = "17.0"

[targets.android]
minimum_api = 28
abi = ["arm64-v8a"]
`;

  const hostConfig = `{
  "applicationId": "${applicationId}",
  "libName": "${libName}",
  "minSdk": 28,
  "targetSdk": 35,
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
        android:targetSdkVersion="35" />

    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
    <uses-permission android:name="android.permission.USE_BIOMETRIC" />
    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
    <uses-permission android:name="android.permission.VIBRATE" />
    <uses-permission android:name="android.permission.RECEIVE_BOOT_COMPLETED" />
    <!-- Uncomment what the app uses. Without these, requests for the camera, location or microphone are denied.
    <uses-permission android:name="android.permission.CAMERA" />
    <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />
    <uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />
    <uses-permission android:name="android.permission.RECORD_AUDIO" />
    -->

    <uses-feature
        android:name="android.hardware.vulkan.version"
        android:version="0x401000"
        android:required="true" />
    <uses-feature
        android:name="android.hardware.vulkan.level"
        android:version="0"
        android:required="false" />
    <uses-feature
        android:name="android.hardware.camera"
        android:required="false" />
    <uses-feature
        android:name="android.hardware.location.gps"
        android:required="false" />

    <queries>
        <intent>
            <action android:name="android.media.action.IMAGE_CAPTURE" />
        </intent>
    </queries>

    <application
        android:label="@string/app_name"
        android:hasCode="true"
        android:enableOnBackInvokedCallback="false">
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
        <receiver
            android:name="dev.venule.services.Notifications$Receiver"
            android:exported="false">
            <intent-filter>
                <action android:name="android.intent.action.BOOT_COMPLETED" />
                <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />
                <action android:name="android.intent.action.TIMEZONE_CHANGED" />
            </intent-filter>
        </receiver>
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

  const rename = (source: string): string =>
    source.replaceAll("apps.counter", `apps.${identifier}`).replaceAll("Counter", "App");
  const mainSource = rename(main)
    .replace('v.text("title", "Venule"', `v.text("title", "${displayName}"`);
  const infoPlist = (await template(root, "ios/Info.plist"))
    .replace("dev.venule.counter", `dev.venule.${name}`)
    .replace("<string>Venule</string>", `<string>${displayName}</string>`);

  // Host files are the same in every app, so new ones ship without being listed here.
  const hostFiles = await Promise.all(
    [
      ...(await listFiles(root, "examples/host", /(?<!_tests)\.blood$/)),
      ...(await listFiles(root, "hosts/android", /\.(c|h|sh|vert|frag|patch)$/)),
      ...(await listFiles(root, "hosts/android/dev", /\.c$/)),
      ...(await listFiles(root, "hosts/android/java/dev/venule", /\.java$/)),
      ...(await listFiles(root, "hosts/android/java/dev/venule/services", /\.java$/)),
      ...(await listFiles(root, "ios", /\.(m|h|sh|xcconfig)$/)),
    ].map(async (path) => ({ path, content: await template(root, path) })),
  );

  return [
    { path: ".gitattributes", content: attributes },
    { path: ".gitignore", content: GITIGNORE },
    { path: "LICENSE", content: license },
    { path: "blood-toolchain.toml", content: toolchain },
    { path: "venule.toml", content: mobileManifest },
    { path: "package.blood", content: packageBlood },
    { path: "package.lock", content: lock },
    { path: `examples/${identifier}/main.blood`, content: mainSource },
    { path: `examples/${identifier}/android.blood`, content: rename(android) },
    { path: `examples/${identifier}/ios.blood`, content: rename(ios) },
    { path: `examples/${identifier}/${identifier}_tests.blood`, content: rename(tests) },
    { path: "hosts/android/host.json", content: hostConfig },
    { path: "hosts/android/AndroidManifest.xml", content: androidManifest },
    { path: "hosts/android/res/values/strings.xml", content: strings },
    { path: "ios/Info.plist", content: infoPlist },
    ...hostFiles,
  ].sort((a, b) => a.path.localeCompare(b.path));
}

async function ensureTarget(target: string): Promise<boolean> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) throw new InitError("E_INIT_TARGET", `Refusing to initialize through a symlink: ${target}`);
    if (!info.isDirectory()) throw new InitError("E_INIT_TARGET", `Output path is not a directory: ${target}`);
    const entries = await readdir(target);
    if (entries.length > 0) throw new InitError("E_INIT_EXISTS", `Output directory is not empty: ${target}`);
    return false;
  } catch (error) {
    if (error instanceof InitError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(dirname(target), { recursive: true });
    await mkdir(target);
    return true;
  }
}

export async function scaffoldProject(options: InitOptions): Promise<InitResult> {
  const target = isAbsolute(options.output) ? resolve(options.output) : resolve(options.root, options.output);
  const name = options.name ?? projectNameFromPath(target);
  validateProjectName(name);
  if (target === "/") throw new InitError("E_INIT_TARGET", "Refusing to initialize the filesystem root");

  const rendered = await renderTemplates(options.root, name);
  const files = [...rendered, { path: RECORD, content: recordOf(options.version, rendered) }];
  const createdTarget = await ensureTarget(target);
  const written: string[] = [];
  try {
    for (const file of files) {
      const path = join(target, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content, { encoding: "utf8", flag: "wx" });
      if (file.path === "ios/build.sh") await chmod(path, 0o755);
      written.push(file.path);
    }
  } catch (error) {
    await Promise.all(written.map((path) => rm(join(target, path), { force: true })));
    if (createdTarget) await rm(target, { recursive: true, force: true });
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new InitError("E_INIT_EXISTS", `A scaffold file already exists in ${target}`);
    }
    throw error;
  }

  return { ok: true, command: "init", project: name, path: target, files: files.map((file) => file.path) };
}
