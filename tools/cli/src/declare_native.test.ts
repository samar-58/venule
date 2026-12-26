import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAndroidBranding, prepareIosBranding } from "./branding.ts";
import { undeclaredFeatures } from "./declare.ts";
import { manifestPermissions, missingReasons, REASONS } from "./declare_native.ts";
import { writeLock } from "./libraries.ts";
import { parseMobileManifest } from "./manifest.ts";
import { storeReadinessChecks } from "./signing.ts";

const root = join(import.meta.dir, "../../..");
let app = "";

beforeEach(async () => {
  app = await mkdtemp(join(tmpdir(), "venule-native-"));
  for (const path of ["framework/core", "framework/modules", "hosts/android/AndroidManifest.xml", "hosts/android/host.json", "hosts/android/res", "ios/Info.plist", "ios/host.xcconfig", "package.blood"]) {
    await cp(join(root, path), join(app, path), { recursive: true });
  }
  await file("framework/shop/main.blood", "namespace apps.shop\n");
});
afterEach(() => rm(app, { recursive: true, force: true }));

const file = (path: string, text: string) => Bun.write(join(app, path), text);

async function manifest({ ios = "", android = "" } = {}) {
  const text = `[app]
name = "shop"
version = "1.0.0"
entry = "framework/shop/main.blood"
ui_package = "ui"
[toolchain]
compiler = "blood"
version = "pinned"
[targets.ios]
minimum_os = "17.4"
bundle_id = "org.sample.shop"
[targets.ios.permissions]
${ios}
[targets.android]
minimum_api = 28
application_id = "org.sample.shop"
abi = ["arm64-v8a"]
permissions = [${android}]
`;
  await file("venule.toml", text);
  return parseMobileManifest(text);
}

const androidXml = async (settings: Awaited<ReturnType<typeof manifest>>) =>
  Bun.file((await prepareAndroidBranding(app, settings, join(app, "build/android"))).manifestPath).text();
const aar = async (path: string, xml: string) => {
  await file("aar/AndroidManifest.xml", xml);
  await Bun.$`mkdir -p ${join(app, "native/android")} && zip -q -j ${join(app, path)} ${join(app, "aar/AndroidManifest.xml")}`.quiet();
};

describe("Venule's own libraries", () => {
  const stage = async (name: string) => (await prepareIosBranding(app, await manifest(), join(app, "build/ios")), Bun.file(join(app, "build/ios/ios-stage", name)).text());

  test("push is signed for, runs the app for silent ones, and asks to show notifications", async () => {
    await cp(join(root, "libraries/push"), join(app, "framework/libraries/push"), { recursive: true });
    expect(await undeclaredFeatures(app, await manifest())).toEqual([]);
    expect(await stage("entitlements")).toBe('aps-environment\t"development"\n');
    expect(await stage("Info.plist")).toContain("<string>remote-notification</string>");
    expect(await androidXml(await manifest())).toContain("android.permission.POST_NOTIFICATIONS");
  });

  test("an app without them has nothing of theirs", async () => {
    expect(await stage("entitlements")).toBe("");
    expect(await stage("Info.plist")).not.toContain("remote-notification");
    expect(await androidXml(await manifest())).not.toContain("POST_NOTIFICATIONS");
  });
});

describe("native code of the app's own", () => {
  test("has to declare what it uses, and says where that is", async () => {
    await file("native/ios/Scan.swift", 'import Venule\n// CLLocationManager in a comment\nlet text = "LAContext"\nlet camera = AVCaptureDevice.default(for: .video)\n');
    await file("native/android/Scan.java", "/* AudioRecord\n */\nclass Scan { CameraManager camera; }\n");
    const settings = await manifest();
    expect(await undeclaredFeatures(app, settings, "ios")).toEqual([
      'native/ios/Scan.swift:4 uses the camera. Say why in venule.toml, for people to read when they are asked: camera = "..." under [targets.ios.permissions].',
    ]);
    expect(await undeclaredFeatures(app, settings, "android")).toEqual([
      'native/android/Scan.java:3 uses the camera. Declare it in venule.toml: add "camera" to permissions under [targets.android].',
    ]);
    expect(await undeclaredFeatures(app, await manifest({ ios: 'camera = "To scan."', android: '"camera"' }))).toEqual([]);
  });

  test("may declare it beside itself, which counts for the app's Blood too", async () => {
    await file("framework/shop/main.blood", "namespace apps.shop\nfn go(mut s: App) { let _ = s.phone.take_photo(.Back, 100u32) }\n");
    const settings = await manifest();
    expect((await undeclaredFeatures(app, settings)).length).toBe(2);
    await file("native/android/AndroidManifest.xml", '<manifest xmlns:android="x"><uses-permission android:name="android.permission.CAMERA"/></manifest>');
    await file("native/ios/Info.plist", "<plist><dict><key>NSCameraUsageDescription</key><string>To scan.</string></dict></plist>");
    expect(await undeclaredFeatures(app, settings)).toEqual([]);
    // The host's own camera code is then left in, and phones without one can still get the app.
    const ios = await prepareIosBranding(app, settings, join(app, "build/ios"));
    expect(await Bun.file(join(ios.stageDir, "without")).text()).not.toContain("CAMERA");
    expect(await androidXml(settings)).toContain('<uses-feature android:name="android.hardware.camera" android:required="false" />');
  });

  test("gets what is given without asking, on the phone it is for", async () => {
    await file("native/android/Fetch.java", "class Fetch { HttpURLConnection connection; }\n");
    expect(await androidXml(await manifest())).toContain('"android.permission.INTERNET"');
    await rm(join(app, "native/android/Fetch.java"));
    await file("native/ios/Fetch.swift", "let connection = URLSession.shared // HttpURLConnection\n");
    expect(await androidXml(await manifest())).not.toContain("android.permission.INTERNET");
  });
});

test("a Venule library's Blood, native code and declarations count like the app's", async () => {
  await file("framework/libraries/places/library.toml", '[library]\nname = "places"\nversion = "1.0.0"\n');
  await file("framework/libraries/places/places.blood", 'namespace places\npub fn here(mut phone: venule.Phone) -> u32 { phone.send("location.current", ["0"], []) }\n');
  await file("framework/libraries/places/ios/Places.swift", "let contacts = CNContactStore()\n");
  await file("framework/libraries/places/ios/Info.plist", "<plist><dict><key>UIBackgroundModes</key><array><string>location</string></array></dict></plist>");
  const errors = await undeclaredFeatures(app, await manifest(), "ios");
  expect(errors.map((error) => error.split(".")[0])).toEqual(["framework/libraries/places/places", "framework/libraries/places/ios/Places"]);
  await manifest({ ios: 'location = "To find shops."\ncontacts = "To invite people."', android: '"location"' });
  const declares = (await storeReadinessChecks(app)).find(({ name }) => name === "store_declares");
  expect(declares?.detail).toContain("App Review looks for in the app: location");
});

describe("what Maven libraries ask for", () => {
  const library = (name: string, permissions: string[]) => ({ name, version: "1", url: "https://x.org/a.aar", sha256: "0", licenses: [], permissions });

  test("is listed before an upload, with the library it is from", async () => {
    await manifest({ android: '"camera"' });
    await writeLock(app, { android: { asked: [], libraries: [library("com.push:push", ["android.permission.INTERNET", "com.push.RECEIVE"])] } });
    const detail = (await storeReadinessChecks(app)).find(({ name }) => name === "store_declares")?.detail;
    expect(detail).toContain("Android asks people for: CAMERA;");
    expect(detail).toContain("Android libraries add: INTERNET (com.push:push), com.push.RECEIVE (com.push:push)");
  });

  test("makes no hardware a must, and is enough for Java that works with it, but not for the phone's own features", async () => {
    await writeLock(app, { android: { asked: [], libraries: [library("com.scan:scan", ["android.permission.CAMERA"])] } });
    await file("native/android/Scan.java", "class Scan { CameraManager camera; }\n");
    const settings = await manifest();
    expect(await undeclaredFeatures(app, settings, "android")).toEqual([]);
    const xml = await androidXml(settings);
    expect(xml).toContain('<uses-feature android:name="android.hardware.camera" android:required="false" />');
    expect(xml).not.toContain("android.permission.CAMERA"); // The library's own manifest brings that.
    await file("framework/shop/main.blood", "namespace apps.shop\nfn go(mut s: App) { let _ = s.phone.take_photo(.Back, 100u32) }\n");
    expect((await undeclaredFeatures(app, settings, "android")).length).toBe(1);
  });

  test("is read from a file in the project too, and can be turned away", async () => {
    await aar("native/android/scan.aar", '<manifest package="com.scan"><uses-permission android:name="android.permission.CAMERA"/><uses-permission android:name="${applicationId}.X"/></manifest>');
    await manifest();
    await file("venule.toml", `${await Bun.file(join(app, "venule.toml")).text()}[libraries.android]\nfiles = ["native/android/scan.aar"]\n`);
    const detail = async () => (await storeReadinessChecks(app)).find(({ name }) => name === "store_declares")?.detail ?? "";
    expect(await detail()).toContain("Android libraries add: CAMERA (scan.aar)");
    await file("native/android/AndroidManifest.xml", '<manifest xmlns:tools="t"><uses-permission android:name="android.permission.CAMERA" tools:node="remove"/></manifest>');
    expect(await detail()).not.toContain("CAMERA");
  });
});

test("reads permissions, not comments about them", () => {
  expect(manifestPermissions('<!-- <uses-permission android:name="a"/> --><uses-permission android:name="b" tools:node="remove"/><uses-permission\n android:maxSdkVersion="30" android:name="c"/>'))
    .toEqual({ asks: ["c"], removes: ["b"] });
});

test("any of a class's reasons will do, and each is asked for once", () => {
  const photos = REASONS.find(({ key }) => key === "photos")!;
  const uses = [{ reason: photos, at: "Vendor" }, { reason: photos, at: "Other" }];
  expect(missingReasons(uses, new Set(["NSPhotoLibraryUsageDescription"]))).toEqual([]);
  expect(missingReasons(uses, new Set())).toEqual([
    'Vendor uses the photo library. Say why in venule.toml, for people to read when they are asked: photos = "..." under [targets.ios.permissions].',
  ]);
});
