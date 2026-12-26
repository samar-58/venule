import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAndroidBranding, prepareIosBranding } from "./branding.ts";
import { undeclaredFeatures } from "./declare.ts";
import { FEATURE_NAMES, feature, NOTIFICATION_RECEIVER, usedFeatures } from "./features.ts";
import { parseMobileManifest } from "./manifest.ts";

const root = join(import.meta.dir, "../../..");
let app = "";

beforeEach(async () => {
  app = await mkdtemp(join(tmpdir(), "venule-declare-"));
  for (const path of ["framework/core", "framework/modules", "hosts/android/AndroidManifest.xml", "hosts/android/host.json", "hosts/android/res", "ios/Info.plist"]) {
    await cp(join(root, path), join(app, path), { recursive: true });
  }
});
afterEach(() => rm(app, { recursive: true, force: true }));

const venuleToml = ({ app = "", ios = "", android = "" } = {}) => `[app]
name = "shop"
entry = "framework/shop/main.blood"
ui_package = "ui"
${app}
[toolchain]
compiler = "blood"
version = "pinned"
[targets.ios]
minimum_os = "17.4"
bundle_id = "org.sample.shop"
${ios}
[targets.android]
minimum_api = 28
abi = ["arm64-v8a"]
${android}
`;
const NONE = { ios: "[targets.ios.permissions]", android: "permissions = []" };

async function manifest(parts?: Parameters<typeof venuleToml>[0]) {
  const text = venuleToml(parts);
  await Bun.write(join(app, "venule.toml"), text);
  return parseMobileManifest(text);
}
const code = (source: string, file = "main.blood") => Bun.write(join(app, "framework/shop", file), source);
const names = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}\\b[^>]*?android:name="([^"]+)"`, "g"))].map((match) => match[1]!);
const array = (plist: string, key: string) =>
  [...(new RegExp(`<key>${key}</key><array>(.*?)</array>`).exec(plist)?.[1] ?? "").matchAll(/<string>(.*?)<\/string>/g)].map((match) => match[1]!);

async function built(parts?: Parameters<typeof venuleToml>[0], everything = false) {
  const settings = await manifest(parts);
  const android = await prepareAndroidBranding(app, settings, join(app, "build/android"), everything);
  const ios = await prepareIosBranding(app, settings, join(app, "build/ios"), everything);
  return {
    xml: await Bun.file(android.manifestPath).text(),
    plist: await Bun.file(ios.infoPlistPath).text(),
    without: (await Bun.file(join(ios.stageDir, "without")).text()).trim().split("\n"),
  };
}

describe("which features an app uses", () => {
  test("follows Phone's methods to the request they send, wherever the app calls them", async () => {
    await code('fn a(mut s: App) {\n    s.phone.take_photo(1600u32)\n}\n');
    await code("fn b(mut s: App) { s.phone.schedule_daily_notification(1) }", "views/list.blood");
    await code("fn c(mut s: App) { s.phone.record_sound(5u32) }", "shop_tests.blood");
    await code("// s.phone.current_location(1u64)\nfn d(mut s: App) { s.phone.clipboard_set(\"see // s.phone.authenticate(\") }", "other.blood");
    const uses = await usedFeatures(app, await manifest());
    expect(uses).toContainEqual({ feature: "camera", at: "framework/shop/main.blood:2" });
    expect(uses.map((use) => use.feature).sort()).toEqual(["camera", "notifications"]);
  });

  test.each([
    ["s.phone.permission_request(.Microphone)", ["microphone"]],
    ["s.phone.permission_status(venule.Permission.Location)", ["location"]],
    ["s.phone.request_notification_permission()", ["notifications"]],
    ['s.phone.send("camera.take", ["0"], [])', ["camera"]],
    ['s.phone.send("live_camera.open", ["1", "back"], [])', ["camera"]],
    ['s.phone.send("live_camera.record", ["a", "0"], [])', ["microphone"]],
    ["s.phone.watch_motion(.Heading, 100u32)", ["heading", "motion"]],
    ["s.phone.watch_motion(.Gyroscope, 100u32)", ["motion"]],
    ["s.phone.http_get(url)", ["internet"]],
    ["v.load_json(SONGS, Msg.Loaded)", ["internet"]],
    ['v.picture(.Web(song.cover), "", 64.0, 64.0)', ["internet"]],
    ['v.picture(.Asset("logo.png"), "", 64.0, 64.0)', []],
    ["phone.current_location(9000, .Found)", ["location"]],
    ["s.phone.haptic(.Success)", ["haptics"]],
    ["s.phone.pick_photo(0u32)", []],
    ["s.phone.play_background_sound_file(name)", ["background_sound"]],
    ["s.phone.watch_location_in_background(0u32)", ["background_location", "location"]],
    ["s.phone.schedule_refresh(r)", ["background_refresh", "internet"]],
    ["s.phone.start_background_upload(u)", ["background_transfers", "internet"]],
  ])("%s", async (call, expected) => {
    await code(`fn a(mut s: App) { ${call} }`);
    expect((await usedFeatures(app, await manifest())).map((use) => use.feature).sort()).toEqual(expected as never);
  });

  test("leaves a function of the app's own alone, whatever it is called", async () => {
    await code("fn Till.authenticate(t: Till) {}\nfn a(t: Till) { t.authenticate() }");
    expect(await usedFeatures(app, await manifest())).toEqual([]);
  });

  test("every request of the framework that needs something is noticed", async () => {
    const sent = new Set<string>();
    for (const name of new Bun.Glob("framework/**/*.blood").scanSync(root)) {
      if (name.endsWith("_tests.blood")) continue;
      for (const [, service] of (await readFile(join(root, name), "utf8")).matchAll(/\bsend\(\s*"([a-z_]+\.[a-z_]+)"/g)) sent.add(service!);
    }
    // A service that was renamed would otherwise go undeclared without a word.
    for (const name of FEATURE_NAMES) {
      const { services, calls } = feature(name);
      expect([name, [...sent].some((service) => services.test(service)) || (calls !== undefined && name === "heading")]).toEqual([name, true]);
    }
  });
});

test("the iPhone's code can leave out everything a build may ask it to", async () => {
  const paths = ["ios/Phone*.m", "framework/modules/*/ios/*.m"].flatMap((folder) => [...new Bun.Glob(folder).scanSync(root)]);
  const sources = await Promise.all(paths.map((path) => readFile(join(root, path), "utf8")));
  const known = new Set(sources.flatMap((source) => [...source.matchAll(/VENULE_WITHOUT_([A-Z]+)/g)].map((match) => match[1]!)));
  expect([...known].sort()).toEqual(FEATURE_NAMES.flatMap((name) => feature(name).ios?.code ?? []).sort());
});

describe("what an app has to declare", () => {
  test("says what is used where, and what to write", async () => {
    await code("fn a(mut s: App) {\n    s.phone.take_photo(0u32)\n    s.phone.authenticate(\"Pay\")\n}");
    const settings = await manifest(NONE);
    expect(await undeclaredFeatures(app, settings, "android")).toEqual([
      'framework/shop/main.blood:2 uses the camera. Declare it in venule.toml: add "camera" to permissions under [targets.android].',
    ]);
    expect(await undeclaredFeatures(app, settings, "ios")).toEqual([
      'framework/shop/main.blood:2 uses the camera. Say why in venule.toml, for people to read when they are asked: camera = "..." under [targets.ios.permissions].',
      'framework/shop/main.blood:3 uses Face ID. Say why in venule.toml, for people to read when they are asked: face_id = "..." under [targets.ios.permissions].',
    ]);
    expect(await undeclaredFeatures(app, await manifest({ ios: '[targets.ios.permissions]\ncamera = "Scan."\nface_id = "Pay."', android: 'permissions = ["camera"]' }))).toEqual([]);
  });

  test("an app that uses nothing asks for nothing", async () => {
    await code("fn a() {}");
    const { xml, plist, without } = await built(NONE);
    expect(names(xml, "uses-permission")).toEqual([]);
    expect(names(xml, "service")).toEqual([]);
    expect(names(xml, "receiver")).toEqual([]);
    expect(names(xml, "uses-feature")).toEqual(["android.hardware.vulkan.version", "android.hardware.vulkan.level"]);
    expect(xml).toContain('android:targetSdkVersion="36"');
    expect(plist).not.toMatch(/UsageDescription|UIBackgroundModes|BGTaskScheduler/);
    expect(without).toEqual(["CAMERA", "LOCATION", "MICROPHONE", "BIOMETRICS", "PHOTOS", "CALENDAR", "MOTION"]);
  });

  test("a build declares what is given without asking, for what the app uses", async () => {
    await code("fn a(mut s: App) { s.phone.http_get(u) s.phone.haptic(.Success) s.phone.watch_motion(.Gyroscope, 9u32) }");
    const { xml, without } = await built(NONE);
    expect(names(xml, "uses-permission")).toEqual(["android.permission.INTERNET", "android.permission.VIBRATE"]);
    expect(without).not.toContain("MOTION");
  });

  test("location covers the approximate one, and no permission makes hardware a must", async () => {
    await code("fn a() {}");
    const { xml } = await built({ android: 'permissions = ["android.permission.ACCESS_FINE_LOCATION", "microphone", "camera"]' });
    expect(names(xml, "uses-permission")).toContain("android.permission.ACCESS_COARSE_LOCATION");
    for (const name of ["location", "microphone", "camera", "camera.autofocus"]) {
      expect(xml).toContain(`<uses-feature android:name="android.hardware.${name}" android:required="false" />`);
    }
  });

  test("notifications come with the receiver that sets them again", async () => {
    await code("fn a() {}");
    const { xml } = await built({ android: 'permissions = ["notifications"]' });
    expect(xml).toContain(NOTIFICATION_RECEIVER);
    expect(names(xml, "uses-permission")).toEqual(["android.permission.POST_NOTIFICATIONS", "android.permission.RECEIVE_BOOT_COMPLETED"]);
  });
});

describe("work in the background", () => {
  const SERVICES = {
    sound: ["Sound$PlaybackService", 'android:foregroundServiceType="mediaPlayback"', "FOREGROUND_SERVICE_MEDIA_PLAYBACK", "audio"],
    location: ["Location$TrackingService", 'android:foregroundServiceType="location"', "FOREGROUND_SERVICE_LOCATION", "location"],
    refresh: ["Background$RefreshJobService", "BIND_JOB_SERVICE", "RECEIVE_BOOT_COMPLETED", "fetch"],
    transfers: ["Transfers$TransferJobService", "BIND_JOB_SERVICE", "RUN_USER_INITIATED_JOBS", undefined],
  } as const;

  test.each(Object.entries(SERVICES))("%s is declared on both phones, and nothing else is", async (name, [service, attribute, permission, mode]) => {
    await code("fn a() {}");
    const { xml, plist } = await built({ ...NONE, app: `background = ["${name}"]` });
    expect(names(xml, "service")).toEqual([`dev.venule.services.${service}`]);
    expect(xml).toContain(attribute);
    expect(names(xml, "uses-permission")).toContain(`android.permission.${permission}`);
    expect(array(plist, "UIBackgroundModes")).toEqual(mode === undefined ? [] : [mode]);
    expect(array(plist, "BGTaskSchedulerPermittedIdentifiers")).toEqual(name === "refresh" ? ["org.sample.shop.venule.refresh"] : []);
    // The class and the task it names have to be there.
    const [file, inner] = service.split("$") as [string, string];
    expect(await Bun.file(join(root, `framework/modules/${file.toLowerCase()}/android/${file}.java`)).text()).toContain(`public static final class ${inner} extends`);
  });

  test("the refresh task has the name of the app that is built", async () => {
    await code("fn a(mut s: App) { s.phone.schedule_refresh(r) }");
    process.env.VENULE_IOS_BUNDLE_ID = "org.team.shop";
    try {
      const { plist } = await built(NONE);
      expect(array(plist, "BGTaskSchedulerPermittedIdentifiers")).toEqual(["org.team.shop.venule.refresh"]);
      expect(plist).toContain("<key>CFBundleIdentifier</key><string>org.team.shop</string>");
    } finally {
      delete process.env.VENULE_IOS_BUNDLE_ID;
    }
  });

  test("dev declares all of it, for code that is written while the app runs", async () => {
    await code("fn a() {}");
    const { xml, plist, without } = await built(NONE, true);
    expect(names(xml, "service")).toHaveLength(4);
    expect(names(xml, "uses-permission")).not.toContain("android.permission.CAMERA");
    expect(array(plist, "UIBackgroundModes").sort()).toEqual(["audio", "fetch", "location"]);
    expect(without).toContain("CAMERA");
    expect(without).not.toContain("MOTION");
  });
});

describe("an app with declarations in its own files", () => {
  const edit = async (path: string, change: (text: string) => string) => Bun.write(join(app, path), change(await Bun.file(join(app, path)).text()));
  const own = (lines: string) => edit("hosts/android/AndroidManifest.xml", (xml) =>
    xml.replace('android:targetSdkVersion="36" />', `android:targetSdkVersion="35" />\n${lines}`));

  test("keeps them, and still gets the newest target and services", async () => {
    await own(`    <uses-permission android:name="android.permission.CAMERA" />
    <!-- Uncomment what the app uses.
    <uses-permission android:name="android.permission.RECORD_AUDIO" />
    -->`);
    await edit("hosts/android/AndroidManifest.xml", (xml) => xml.replace("        <provider", `        <receiver
            android:name="dev.venule.services.Notifications$Receiver"
            android:exported="false">
            <intent-filter>
                <action android:name="android.intent.action.BOOT_COMPLETED" />
            </intent-filter>
        </receiver>
        <provider`));
    await edit("ios/Info.plist", (plist) => plist.replace("</dict>\n</plist>", "    <key>NSCameraUsageDescription</key><string>Photos.</string>\n</dict>\n</plist>"));
    await code("fn a(mut s: App) { s.phone.take_photo(0u32) s.phone.play_background_sound_file(n) }");
    expect(await undeclaredFeatures(app, await manifest())).toEqual([]);

    const { xml, plist, without } = await built();
    expect(names(xml, "uses-permission")).toContain("android.permission.CAMERA");
    expect(names(xml, "uses-permission")).not.toContain("android.permission.RECORD_AUDIO");
    expect(xml).toContain('android:targetSdkVersion="36"');
    expect(names(xml, "receiver")).toEqual(["dev.venule.services.Notifications$Receiver"]);
    expect(xml).toContain("android.intent.action.TIMEZONE_CHANGED");
    expect(names(xml, "service")).toEqual(["dev.venule.services.Sound$PlaybackService"]);
    expect(plist).toContain("<string>Photos.</string>");
    expect(without).not.toContain("CAMERA");
  });

  test("a list in venule.toml replaces the ones it knows and leaves others", async () => {
    await own(`    <uses-permission android:name="android.permission.CAMERA" />
    <uses-permission android:name="android.permission.NFC" />
    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />`);
    await code("fn a() {}");
    const { xml } = await built({ android: 'permissions = ["microphone"]' });
    expect(names(xml, "uses-permission").sort()).toEqual([
      "android.permission.NFC", "android.permission.RECORD_AUDIO", "android.permission.WRITE_EXTERNAL_STORAGE",
    ]);
    expect(xml).toContain('android:maxSdkVersion="28"');
  });

  test("adding to the photo library is only a permission up to Android 9, and only in apps that do it", async () => {
    await code("fn a(mut s: App) { s.phone.save_photo(jpeg) }");
    expect((await built({ ios: NONE.ios + '\nphotos = "To keep your receipts."' })).xml)
      .toContain('<uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />');
    await code("fn a(mut s: App) { s.phone.take_photo(0u32) }");
    expect((await built({ android: 'permissions = ["camera"]' })).xml).not.toContain("WRITE_EXTERNAL_STORAGE");
    await own('    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" />');
    await code("fn a(mut s: App) { s.phone.save_photo(jpeg) }");
    expect((await built()).xml.match(/.*WRITE_EXTERNAL_STORAGE.*/g)).toEqual(['    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" />']);
  });

  test("a service it declares itself isn't declared twice", async () => {
    await edit("hosts/android/AndroidManifest.xml", (xml) => xml.replace("    </application>",
      '        <service android:name="dev.venule.services.Sound$PlaybackService" android:foregroundServiceType="mediaPlayback" android:exported="false" />\n    </application>'));
    await code("fn a() {}");
    const { xml } = await built({ app: 'background = ["sound"]' });
    expect(names(xml, "service")).toEqual(["dev.venule.services.Sound$PlaybackService"]);
  });
});

test("names and reasons keep their quotes, dollars and ampersands", async () => {
  await code("fn a() {}");
  const { xml, plist } = await built({
    app: `display_name = "Bob's $1 & \\"Co\\""`,
    ios: '[targets.ios.permissions]\ncamera = "For $& and <that>."',
  });
  expect(plist).toContain("<string>For $&amp; and &lt;that&gt;.</string>");
  expect(plist).toContain("<string>Bob&apos;s $1 &amp; &quot;Co&quot;</string>");
  const strings = await Bun.file(join(app, "build/android/res-stage/values/strings.xml")).text();
  expect(strings).toContain(`<string name="app_name">Bob\\&apos;s $1 &amp; \\&quot;Co\\&quot;</string>`);
  expect(xml).toContain("@string/app_name");
});

describe("signing in", () => {
  test("sees a sign-in that is written the short way", async () => {
    await code("fn a(mut s: State, mut phone: venule.Cmds<Msg>) { let _ = s.sign_in.start(mut phone.raw, provider()) }\npub struct State { sign_in: venule.SignIn = venule.SignIn.new() }");
    const settings = await manifest(NONE);
    expect((await usedFeatures(app, settings)).map((use) => use.feature).sort()).toEqual(["internet", "sign_in"]);
  });

  const SIGN_IN = '\n[app.sign_in]\nredirects = ["com.sample.shop.signin:/google", "com.sample.shop.signin:/okta", "https://sample.org/signin"]\napple = true';

  test("is noticed by how an app starts it", async () => {
    await code("fn a(mut s: App) {\n    let _ = s.sign_in.start(mut s.phone, provider())\n    let _ = s.sign_in.start_apple(mut s.phone, true)\n    s.phone.http_get(url)\n    s.game.start(mut s.board)\n}\npub struct App { sign_in: venule.SignIn = venule.SignIn.new() }");
    const settings = await manifest(NONE);
    expect((await usedFeatures(app, settings)).map((use) => use.feature).sort()).toEqual(["apple_sign_in", "internet", "sign_in"]);
    expect(await usedFeatures(app, settings)).toContainEqual({ feature: "internet", at: "framework/shop/main.blood:2" });
    expect(await undeclaredFeatures(app, settings, "android")).toEqual([expect.stringContaining('main.blood:2 uses sign-in. Declare it in venule.toml: redirects = ["')]);
    expect(await undeclaredFeatures(app, settings, "ios")).toEqual(["framework/shop/main.blood:3 uses Sign in with Apple. Declare it in venule.toml: apple = true under [app.sign_in]."]);
    expect(await undeclaredFeatures(app, await manifest({ ...NONE, app: SIGN_IN }))).toEqual([]);
  });

  test("isn't mistaken for starting something else in the same way", async () => {
    const settings = await manifest(NONE);
    await code('fn a(mut s: App) { s.languages.start(mut s.phone, "en"); s.languages.start(mut s.phone, MAIN) }');
    expect(await undeclaredFeatures(app, settings)).toEqual([]);
    await code('pub struct App { sign_in: venule.SignIn }\nfn a(mut s: App) { s.languages.start(mut s.phone,\n        "en") }');
    expect(await undeclaredFeatures(app, settings)).toEqual([]);
  });

  test("gives Android one activity for every address, and the iPhone its entitlement", async () => {
    await code("fn a() {}");
    const { xml } = await built({ ...NONE, app: SIGN_IN });
    const activity = /<activity android:name="dev\.venule\.services\.SignInActivity" android:exported="true"[\s\S]*?<\/activity>/.exec(xml)![0];
    expect(activity.match(/<data .*\/>/g)).toEqual([
      '<data android:scheme="com.sample.shop.signin" />',
      '<data android:scheme="https" android:host="sample.org" android:path="/signin" />',
    ]);
    expect(activity.match(/autoVerify/g)).toHaveLength(1);
    expect(await Bun.file(join(app, "build/ios/ios-stage/entitlements")).text()).toBe('com.apple.developer.applesignin\t["Default"]\n');
  });

  test("is in no app that doesn't declare it", async () => {
    await code("fn a() {}");
    expect((await built(NONE, true)).xml).not.toContain("SignInActivity");
    expect(await Bun.file(join(app, "build/ios/ios-stage/entitlements")).text()).toBe("");
  });

  test.each(["shop:/x", "com.Sample.shop:/x", "http://sample.org/x", "com.sample.shop", "https://sample.org"])("refuses the address %s", async (address) => {
    expect(() => parseMobileManifest(venuleToml({ app: `[app.sign_in]\nredirects = ["${address}"]` }))).toThrow("app.sign_in.redirects");
  });

  test("refuses a scheme that also opens links", () => {
    expect(() => parseMobileManifest(venuleToml({ app: 'schemes = ["com.sample.shop"]\n[app.sign_in]\nredirects = ["com.sample.shop:/x"]' }))).toThrow("Use another");
  });
});
