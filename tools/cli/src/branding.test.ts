import { describe, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAndroidBranding, prepareIosBranding } from "./branding.ts";
import { parseMobileManifest } from "./manifest.ts";
import { decodePng, encodePng, solidImage } from "./png.ts";

const repoRoot = join(import.meta.dir, "../../..");

async function makeTempProject(manifestToml: string) {
  const temp = await mkdtemp(join(tmpdir(), "venule-branding-"));
  await cp(join(repoRoot, "hosts/android/AndroidManifest.xml"), join(temp, "hosts/android/AndroidManifest.xml"));
  await cp(join(repoRoot, "hosts/android/host.json"), join(temp, "hosts/android/host.json"));
  await cp(join(repoRoot, "hosts/android/res"), join(temp, "hosts/android/res"), { recursive: true });
  await cp(join(repoRoot, "ios/Info.plist"), join(temp, "ios/Info.plist"));
  await Bun.write(join(temp, "venule.toml"), manifestToml);
  await Bun.write(join(temp, "assets/icon.png"), encodePng(solidImage(1024, 1024, [0xdc, 0x26, 0x38, 0xc0])));
  await Bun.write(join(temp, "assets/splash.png"), encodePng(solidImage(256, 256, [0xff, 0xff, 0xff, 0xff])));
  return temp;
}

const FULL_MANIFEST = `
[app]
name = "todo"
display_name = "Todo Pro"
version = "2.1.0"
entry = "examples/todo/main.blood"
ui_package = "ui"
icon = "assets/icon.png"
orientation = "portrait"
schemes = ["todopro"]

[app.splash]
background = "#0c0c0e"
image = "assets/splash.png"

[toolchain]
compiler = "blood"
version = "pinned-by-project"

[targets.ios]
minimum_os = "17.0"
bundle_id = "com.example.todopro"
build_number = "14"
uses_non_exempt_encryption = false

[targets.ios.permissions]
camera = "Take photos of paper lists."

[targets.android]
minimum_api = 28
target_api = 36
abi = ["arm64-v8a"]
application_id = "com.example.todopro"
version_code = 14
adaptive_icon_background = "#161619"
permissions = ["internet", "vibrate"]
`;

describe("build-time branding and privacy manifest generation", () => {
  test("stages Android mipmaps, adaptive icons, splash themes, and merged manifest without touching sources", async () => {
    const temp = await makeTempProject(FULL_MANIFEST);
    try {
      const manifest = parseMobileManifest(FULL_MANIFEST);
      const outDir = join(temp, "build/android");
      const prepared = await prepareAndroidBranding(temp, manifest, outDir);

      expect(prepared.applicationId).toBe("com.example.todopro");
      expect(prepared.hasIcon).toBe(true);
      expect(prepared.hasSplash).toBe(true);
      expect(prepared.iconDimensions).toEqual({ width: 1024, height: 1024 });

      const xhdpi = decodePng(new Uint8Array(await readFile(join(prepared.resDir, "mipmap-xhdpi/ic_launcher.png"))));
      expect([xhdpi.width, xhdpi.height]).toEqual([96, 96]);

      const fg = decodePng(new Uint8Array(await readFile(join(prepared.resDir, "drawable-nodpi/ic_launcher_foreground.png"))));
      expect([fg.width, fg.height]).toEqual([432, 432]);
      expect(fg.data[3]).toBe(0); // safe-zone margin around foreground

      expect(await Bun.file(join(prepared.resDir, "mipmap-anydpi-v26/ic_launcher.xml")).text()).toContain("ic_launcher_foreground");
      expect(await Bun.file(join(prepared.resDir, "values/ic_launcher_background.xml")).text()).toContain("#161619");
      expect(await Bun.file(join(prepared.resDir, "values/strings.xml")).text()).toContain(">Todo Pro<");
      expect(await Bun.file(join(prepared.resDir, "values-v31/venule_theme.xml")).text()).toContain("windowSplashScreenBackground");

      const xml = await Bun.file(prepared.manifestPath).text();
      expect(xml).toContain('package="com.example.todopro"');
      expect(xml).toContain('android:authorities="com.example.todopro.files"');
      expect(xml).toContain('android:versionCode="14"');
      expect(xml).toContain('android:versionName="2.1.0"');
      expect(xml).toContain('android:icon="@mipmap/ic_launcher"');
      expect(xml).toContain('android:roundIcon="@mipmap/ic_launcher_round"');
      expect(xml).toContain('android:theme="@style/VenuleLaunchTheme"');
      expect(xml).toContain('android:screenOrientation="portrait"');
      expect(xml).toContain('<data android:scheme="todopro" />');
      expect(xml).toContain('android.permission.INTERNET');
      expect(xml).toContain('android.permission.VIBRATE');
      expect(xml).not.toContain('android.permission.CAMERA');

      // Checked-in host manifest was not mutated.
      expect(await Bun.file(join(temp, "hosts/android/AndroidManifest.xml")).text()).toContain('package="dev.venule.counter"');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("stages iOS opaque AppIcon asset catalog, splash colorset, Info.plist overrides, and PrivacyInfo.xcprivacy", async () => {
    const temp = await makeTempProject(FULL_MANIFEST);
    try {
      const manifest = parseMobileManifest(FULL_MANIFEST);
      const outDir = join(temp, "build/ios");
      const prepared = await prepareIosBranding(temp, manifest, outDir);

      expect(prepared.bundleId).toBe("com.example.todopro");
      expect(prepared.hasIcon).toBe(true);
      expect(prepared.hasSplash).toBe(true);
      expect(prepared.xcassetsDir).not.toBeNull();

      // iOS App Icon must be opaque RGB (no alpha channel).
      const iconBytes = new Uint8Array(await readFile(join(prepared.xcassetsDir!, "AppIcon.appiconset/AppIcon.png")));
      expect(iconBytes[25]).toBe(2); // PNG color type 2 = RGB
      const icon = decodePng(iconBytes);
      expect([icon.width, icon.height]).toEqual([1024, 1024]);

      const plist = await Bun.file(prepared.infoPlistPath).text();
      expect(plist).toContain("<key>CFBundleIdentifier</key><string>com.example.todopro</string>");
      expect(plist).toContain("<key>CFBundleDisplayName</key><string>Todo Pro</string>");
      expect(plist).toContain("<key>CFBundleShortVersionString</key><string>2.1.0</string>");
      expect(plist).toContain("<key>CFBundleVersion</key><string>14</string>");
      expect(plist).toContain("<key>ITSAppUsesNonExemptEncryption</key><false/>");
      expect(plist).toContain("UIInterfaceOrientationPortrait");
      expect(plist).toContain("<string>todopro</string>");
      expect(plist).toContain("<key>UIColorName</key><string>VenuleSplashBackground</string>");
      expect(plist).toContain("<key>UIImageName</key><string>VenuleSplashImage</string>");
      expect(plist).toContain("<key>NSCameraUsageDescription</key><string>Take photos of paper lists.</string>");
      expect(plist).not.toContain("NSLocationWhenInUseUsageDescription");
      expect(plist).not.toContain("NSMicrophoneUsageDescription");

      // Whether an app is exempt is for its developer to say, so nothing is said for them.
      const unsaid = parseMobileManifest(FULL_MANIFEST.replace("uses_non_exempt_encryption = false\n", ""));
      expect(await Bun.file((await prepareIosBranding(temp, unsaid, join(temp, "build/unsaid"))).infoPlistPath).text()).not.toContain("ITSAppUsesNonExemptEncryption");

      const privacy = await Bun.file(prepared.privacyManifestPath).text();
      expect(privacy).toContain("<key>NSPrivacyTracking</key><false/>");
      expect(privacy).toContain("NSPrivacyAccessedAPICategoryFileTimestamp");
      expect(privacy).toContain("C617.1");
      expect(privacy).toContain("NSPrivacyAccessedAPICategorySystemBootTime");
      expect(privacy).toContain("35F9.1");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
