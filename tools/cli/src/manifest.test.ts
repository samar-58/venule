import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  loadIosHostConfig,
  parseBloodPackage,
  parseMobileManifest,
  parseToolchainManifest,
  parseToml,
  parseXcconfig,
  resolveAndroidPermission,
  resolveIosPermissionKey,
} from "./manifest.ts";

const root = join(import.meta.dir, "../../..");

describe("structured manifest parsers", () => {
  test("parses TOML sections, comments, inline comments, and multi-line arrays", () => {
    const parsed = parseToml(`
      # Top comment
      [app]
      name = "my-app" # inline comment
      entry = "examples/my_app/main.blood"
      ui_package = "ui" # hash inside "quotes" is kept below

      [toolchain]
      compiler = "blood"
      version = "pinned#1"

      [targets.ios]
      minimum_os = "17.0"

      [targets.android]
      minimum_api = 28 # API level
      abi = [
        "arm64-v8a",
        "x86_64"
      ]
    `);

    expect(parsed["app"]?.["name"]).toBe("my-app");
    expect(parsed["toolchain"]?.["version"]).toBe("pinned#1");
    expect(parsed["targets.android"]?.["minimum_api"]).toBe(28);
    expect(parsed["targets.android"]?.["abi"]).toEqual(["arm64-v8a", "x86_64"]);
  });

  test("parses checked-in venule.toml and blood-toolchain.toml", async () => {
    const mobile = parseMobileManifest(await Bun.file(join(root, "venule.toml")).text());
    expect(mobile.app.name).toBe("venule-counter");
    expect(mobile.targets.ios.minimumOs).toBe("17.0");
    expect(mobile.targets.android.minimumApi).toBe(28);
    expect(mobile.targets.android.abi).toContain("arm64-v8a");

    const toolchain = parseToolchainManifest(await Bun.file(join(root, "blood-toolchain.toml")).text());
    expect(toolchain.blood.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(toolchain.ui.renderer).toBe("owned-native-gpu");
  });

  test("parses package.blood ignoring comments and distinguishing top-level fields from deps", () => {
    const pkg = parseBloodPackage(`
      // Commented out: entry: "apps.wrong.main"
      Package {
          name: "demo" // trailing comment
          toolchain: "0.0.20"
          src: "examples"
          entry: "apps.demo.main"
          ffi: .Some {
              value: Ffi {
                  symbols: [
                      // "ignored_symbol",
                      "blood_ios_open",
                      "venule_request",
                  ]
              }
          }
          deps: [
              Dep { name: "ui", source: .Blood }
              Dep { name: "ui.android", source: .Blood }
          ]
      }
    `);

    expect(pkg.name).toBe("demo");
    expect(pkg.toolchain).toBe("0.0.20");
    expect(pkg.src).toBe("examples");
    expect(pkg.entry).toBe("apps.demo.main");
    expect(pkg.ffiSymbols).toEqual(["blood_ios_open", "venule_request"]);
    expect(pkg.deps).toEqual(["ui", "ui.android"]);
  });

  test("loads symmetric iOS host configuration from xcconfig, Info.plist, and package.blood", async () => {
    const ios = await loadIosHostConfig(root);
    expect(ios.bundleIdentifier).toBe("dev.venule.counter");
    expect(ios.deploymentTarget).toBe("17.0");
    expect(ios.sdkRoot).toBe("iphonesimulator");
    expect(ios.renderer).toBe("blood.pkg.ui.ios.metal");
    expect(ios.exports).toContain("blood_ios_open");
    expect(ios.exports).toContain("venule_request");
  });

  test("parses xcconfig ignoring // comments", () => {
    const cfg = parseXcconfig(`
      // Deployment floor
      SDKROOT = iphonesimulator
      IPHONEOS_DEPLOYMENT_TARGET = 17.0 // comment
    `);
    expect(cfg["SDKROOT"]).toBe("iphonesimulator");
    expect(cfg["IPHONEOS_DEPLOYMENT_TARGET"]).toBe("17.0");
  });

  test("parses optional app branding, versioning, splash, schemes, and permissions in venule.toml", () => {
    const mobile = parseMobileManifest(`
      [app]
      name = "todo"
      display_name = "Todo"
      version = "1.2.3"
      entry = "examples/todo/main.blood"
      ui_package = "ui"
      icon = "assets/icon.png"
      orientation = "portrait"
      schemes = ["todo", "venule-todo"]

      [app.splash]
      background = "#0c0c0e"
      image = "assets/splash.png"

      [toolchain]
      compiler = "blood"
      version = "pinned-by-project"

      [targets.ios]
      minimum_os = "17.0"
      bundle_id = "com.example.todo"
      build_number = 42
      uses_non_exempt_encryption = false
      privacy_tracking = false

      [targets.ios.permissions]
      camera = "Scan task barcodes."
      NSLocationWhenInUseUsageDescription = "Attach places to tasks."

      [targets.android]
      minimum_api = 28
      target_api = 36
      abi = ["arm64-v8a"]
      application_id = "com.example.todo"
      version_code = 42
      adaptive_icon_foreground = "assets/icon-fg.png"
      adaptive_icon_background = "#161619"
      permissions = ["internet", "vibrate", "android.permission.CAMERA"]
    `);

    expect(mobile.app.displayName).toBe("Todo");
    expect(mobile.app.version).toBe("1.2.3");
    expect(mobile.app.icon).toBe("assets/icon.png");
    expect(mobile.app.orientation).toBe("portrait");
    expect(mobile.app.schemes).toEqual(["todo", "venule-todo"]);
    expect(mobile.app.splash).toEqual({ background: "#0c0c0e", image: "assets/splash.png" });
    expect(mobile.targets.ios).toEqual({
      minimumOs: "17.0",
      bundleId: "com.example.todo",
      buildNumber: "42",
      usesNonExemptEncryption: false,
      privacyTracking: false,
      permissions: {
        NSCameraUsageDescription: "Scan task barcodes.",
        NSLocationWhenInUseUsageDescription: "Attach places to tasks.",
      },
    });
    expect(mobile.targets.android).toEqual({
      minimumApi: 28,
      targetApi: 36,
      abi: ["arm64-v8a"],
      applicationId: "com.example.todo",
      versionCode: 42,
      adaptiveIconForeground: "assets/icon-fg.png",
      adaptiveIconBackground: "#161619",
      permissions: [
        "android.permission.INTERNET",
        "android.permission.VIBRATE",
        "android.permission.CAMERA",
      ],
    });
  });

  test("validates branding colors, orientations, identifiers, and permission names", () => {
    const base = (extra: string) => `
      [app]
      name = "demo"
      entry = "examples/demo/main.blood"
      ui_package = "ui"
      ${extra}
      [toolchain]
      compiler = "blood"
      version = "pinned"
      [targets.ios]
      minimum_os = "17.0"
      [targets.android]
      minimum_api = 28
      abi = ["arm64-v8a"]
    `;

    expect(() => parseMobileManifest(base('orientation = "diagonal"'))).toThrow("orientation");
    expect(() => parseMobileManifest(base('schemes = ["123bad"]'))).toThrow("URL scheme");
    expect(() => parseMobileManifest(base('[app.splash]\nbackground = "black"'))).toThrow("hex color");
    expect(() => parseMobileManifest(base('background = ["everything"]'))).toThrow("app.background");
    expect(() => resolveAndroidPermission("not-a-perm")).toThrow("Unknown Android permission");
    expect(() => resolveIosPermissionKey("invalid_key")).toThrow("Unknown iOS permission key");
  });
});
