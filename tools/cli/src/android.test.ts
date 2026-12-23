import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadAndroidHostConfig,
  parseLockedBloodDeps,
  probeAndroidToolchain,
  stageAndroidCdylibPackage,
  validateAndroidHost,
} from "./android.ts";

const root = join(import.meta.dir, "../../..");

describe("Android host integration", () => {
  test("validates Android host manifest against blood.mobile.toml, package.blood, and package.lock", async () => {
    const validation = await validateAndroidHost(root);
    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
    expect(validation.config.applicationId).toBe("dev.bloodmobile.counter");
    expect(validation.config.libName).toBe("blood_counter");
    expect(validation.config.minSdk).toBe(28);
    expect(validation.config.hasCode).toBe(false);
    expect(validation.config.activityClass).toBe("android.app.NativeActivity");
    expect(validation.config.renderer).toBe("blood.pkg.ui.android.vulkan");
    expect(validation.config.nativeHostSources).toEqual([
      "android/host/native_activity.c",
      "android/host/vulkan_android.c",
      "android/host/vulkan_text_android.c",
      "android/host/text_android.c",
      "android/host/text_atlas_android.c",
      "android/host/bootstrap_android.c",
    ]);
  });

  test("locks both ui and ui.android at the same Blood commit", async () => {
    const lockText = await Bun.file(join(root, "package.lock")).text();
    const deps = parseLockedBloodDeps(lockText);
    const ui = deps.find((dep) => dep.name === "ui");
    const uiAndroid = deps.find((dep) => dep.name === "ui.android");

    expect(ui).toBeDefined();
    expect(uiAndroid).toBeDefined();
    expect(uiAndroid?.commit).toBe(ui?.commit);
    expect(uiAndroid?.path).toBe("pkg/ui/android");
  });

  test("detects Android SDK and distinguishes missing vs complete Android NDK", async () => {
    const temp = await mkdtemp(join(tmpdir(), "blood-android-probe-"));
    try {
      const missingProbe = await probeAndroidToolchain(28, {
        HOME: temp,
        ANDROID_HOME: join(temp, "missing-sdk"),
      });
      expect(missingProbe.sdk.available).toBe(false);
      expect(missingProbe.ndk.available).toBe(false);
      expect(missingProbe.ndk.missing).toContain("aarch64-linux-android28-clang");
      expect(missingProbe.ndk.missing).toContain("API 28 crtbegin_so.o");

      // Create synthetic SDK with platform 35 + build-tools 35.0.0, without NDK.
      const sdkRoot = join(temp, "sdk");
      await mkdir(join(sdkRoot, "platforms/android-35"), { recursive: true });
      await mkdir(join(sdkRoot, "build-tools/35.0.0"), { recursive: true });
      await Bun.write(join(sdkRoot, "platforms/android-35/android.jar"), "");
      await Bun.write(join(sdkRoot, "build-tools/35.0.0/aapt2"), "");

      const sdkOnlyProbe = await probeAndroidToolchain(28, {
        HOME: temp,
        ANDROID_HOME: sdkRoot,
      });
      expect(sdkOnlyProbe.sdk.available).toBe(true);
      expect(sdkOnlyProbe.sdk.platformApi).toBe(35);
      expect(sdkOnlyProbe.sdk.buildToolsVersion).toBe("35.0.0");
      expect(sdkOnlyProbe.ndk.available).toBe(false);

      // Add a complete synthetic NDK under $ANDROID_HOME/ndk/27.2.12479018.
      const llvmRoot = join(sdkRoot, "ndk/27.2.12479018/toolchains/llvm/prebuilt/darwin-x86_64");
      await mkdir(join(llvmRoot, "bin"), { recursive: true });
      await mkdir(join(llvmRoot, "sysroot/usr/include"), { recursive: true });
      await mkdir(join(llvmRoot, "sysroot/usr/lib/aarch64-linux-android/28"), { recursive: true });
      await Bun.write(join(llvmRoot, "bin/aarch64-linux-android28-clang"), "");
      await Bun.write(join(llvmRoot, "bin/ld.lld"), "");
      await Bun.write(join(llvmRoot, "sysroot/usr/lib/aarch64-linux-android/28/crtbegin_so.o"), "");

      const fullProbe = await probeAndroidToolchain(28, {
        HOME: temp,
        ANDROID_HOME: sdkRoot,
      });
      expect(fullProbe.sdk.available).toBe(true);
      expect(fullProbe.ndk.available).toBe(true);
      expect(fullProbe.ndk.source).toBe("ANDROID_HOME");
      expect(fullProbe.ndk.missing).toEqual([]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("stages a self-contained Blood Android cdylib package from locked pkg/ui", async () => {
    const temp = await mkdtemp(join(tmpdir(), "blood-android-stage-"));
    try {
      const config = await loadAndroidHostConfig(root);
      const lockText = await Bun.file(join(root, "package.lock")).text();
      const uiHash = parseLockedBloodDeps(lockText).find((dep) => dep.name === "ui")!.hash;

      // Populate a synthetic BLOOD_CACHE matching the locked hash so this test runs anywhere (including CI).
      const fakeUi = join(temp, "cache/pkgs", uiHash);
      await mkdir(join(fakeUi, "mac"), { recursive: true });
      await mkdir(join(fakeUi, "android/host"), { recursive: true });
      for (const rel of [
        "ui_host_abi.h",
        "ui_host_abi_gen.h",
        "ui_clips.h",
        "mac/ui_types.h",
        "android/AndroidApp.h",
        "android/host/android_renderer.h",
        "android/host/shaders_spv.h",
        "android/host/shaders_text_spv.h",
        "android/host/text_android.h",
        "android/host/text_atlas_android.h",
        "android/host/vulkan_android.h",
        "android/host/vulkan_text_android.h",
        ...config.nativeHostSources,
      ]) {
        await Bun.write(join(fakeUi, rel), `// stub ${rel}\n`);
      }

      const stageDir = join(temp, "stage");
      const staged = await stageAndroidCdylibPackage(root, stageDir, config, {
        HOME: temp,
        BLOOD_CACHE: join(temp, "cache"),
      });

      expect(staged.uiHash).toBe(uiHash);
      expect(staged.stagedSources).toEqual(config.nativeHostSources);

      const stagedManifest = await Bun.file(staged.manifestPath).text();
      expect(stagedManifest).toContain('name: "blood-mobile-android"');
      expect(stagedManifest).toContain('"blood_android_open"');
      expect(stagedManifest).toContain('"android/host/native_activity.c"');
      expect(stagedManifest).toContain('"android/host/vulkan_android.c"');
      expect(stagedManifest).toContain('"android/host/bootstrap_android.c"');
      expect(stagedManifest).toContain('libs: ["android", "log", "m", "dl"]');
      expect(await Bun.file(join(stageDir, "src/counter/android.blood")).exists()).toBe(true);
      expect(await Bun.file(join(stageDir, "package.lock")).exists()).toBe(true);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("CLI inspect reports Android NativeActivity Vulkan host metadata", async () => {
    const result = await Bun.$`bun ${import.meta.dir}/index.ts inspect --json`.text();
    const payload = JSON.parse(result) as {
      hosts: { android: { applicationId: string; libName: string; renderer: string; activityClass: string } };
    };
    expect(payload.hosts.android.applicationId).toBe("dev.bloodmobile.counter");
    expect(payload.hosts.android.libName).toBe("blood_counter");
    expect(payload.hosts.android.renderer).toBe("blood.pkg.ui.android.vulkan");
    expect(payload.hosts.android.activityClass).toBe("android.app.NativeActivity");
  });
});
