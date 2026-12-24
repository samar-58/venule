import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  loadIosHostConfig,
  parseBloodPackage,
  parseMobileManifest,
  parseToolchainManifest,
  parseToml,
  parseXcconfig,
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
});
