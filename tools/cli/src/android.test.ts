import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  androidBuildEnv,
  copyAndroidAppSources,
  loadAndroidHostConfig,
  parseLockedBloodDeps,
  probeAndroidToolchain,
  stageAndroidCdylibPackage,
  validateAndroidHost,
} from "./android.ts";

const root = join(import.meta.dir, "../../..");

describe("Android NDK compiler env", () => {
  test("passes the NDK clang binary directly via BLOOD_CC without a wrapper shim", () => {
    const ndkCc = "/opt/android-ndk/bin/aarch64-linux-android28-clang";
    const env = androidBuildEnv(ndkCc, { PATH: "/usr/bin" });
    expect(env.BLOOD_CC).toBe(ndkCc);
    expect(env.PATH).toBe("/usr/bin");
  });
});

/** The smallest file a unified diff applies to: its context and removed lines, at their line numbers. */
function patchTarget(patch: string): string {
  const lines: string[] = [];
  let at = 0;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)/.exec(line);
    if (hunk) at = Number(hunk[1]) - 1;
    else if (at > 0 && /^[ -]/.test(line)) lines[at++] = line.slice(1);
  }
  return `${Array.from(lines, (line) => line ?? "").join("\n")}\n`;
}

describe("Android host integration", () => {
  test("validates Android host manifest against venule.toml, package.blood, and package.lock", async () => {
    const validation = await validateAndroidHost(root);
    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
    expect(validation.config.applicationId).toBe("dev.venule.counter");
    expect(validation.config.libName).toBe("venule_counter");
    expect(validation.config.minSdk).toBe(28);
    expect(validation.config.hasCode).toBe(true);
    expect(validation.config.activityClass).toBe("dev.venule.VenuleActivity");
    expect(validation.config.renderer).toBe("blood.pkg.ui.android.vulkan");
    expect(validation.config.exports).toEqual([
      "blood_android_open",
      "blood_android_close",
      "blood_android_event",
      "blood_android_snapshot",
      "blood_android_set_insets",
      "ANativeActivity_onCreate",
      "blood_android_native_activity_on_create",
      "venule_request",
    ]);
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
    const temp = await mkdtemp(join(tmpdir(), "venule-android-probe-"));
    try {
      const missingProbe = await probeAndroidToolchain(28, {
        HOME: temp,
        ANDROID_HOME: join(temp, "missing-sdk"),
      });
      expect(missingProbe.sdk.available).toBe(false);
      expect(missingProbe.ndk.available).toBe(false);
      expect(missingProbe.ndk.missing).toContain("aarch64-linux-android28-clang");
      expect(missingProbe.ndk.missing).toContain("API 28 crtbegin_so.o");

      // Create synthetic SDK with platform 36 + build-tools 36.0.0, without NDK.
      const sdkRoot = join(temp, "sdk");
      await mkdir(join(sdkRoot, "platforms/android-36"), { recursive: true });
      await mkdir(join(sdkRoot, "build-tools/36.0.0"), { recursive: true });
      await Bun.write(join(sdkRoot, "platforms/android-36/android.jar"), "");
      await Bun.write(join(sdkRoot, "build-tools/36.0.0/aapt2"), "");

      const sdkOnlyProbe = await probeAndroidToolchain(28, {
        HOME: temp,
        ANDROID_HOME: sdkRoot,
      });
      expect(sdkOnlyProbe.sdk.available).toBe(true);
      expect(sdkOnlyProbe.sdk.platformApi).toBe(36);
      expect(sdkOnlyProbe.sdk.buildToolsVersion).toBe("36.0.0");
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
    const temp = await mkdtemp(join(tmpdir(), "venule-android-stage-"));
    try {
      const config = await loadAndroidHostConfig(root);
      const lockText = await Bun.file(join(root, "package.lock")).text();
      const locked = parseLockedBloodDeps(lockText);
      const uiHash = locked.find((dep) => dep.name === "ui")!.hash;

      // Populate a synthetic BLOOD_CACHE_DIR matching the locked hash so this test runs anywhere (including CI).
      const fakeUi = join(temp, "cache/v1/pkgs", uiHash);
      const fakeAndroid = join(temp, "cache/v1/pkgs", locked.find((dep) => dep.name === "ui.android")!.hash);
      const fake = (rel: string) => (rel.startsWith("android/") ? join(fakeAndroid, rel.slice("android/".length)) : join(fakeUi, rel));
      for (const rel of [
        "ui_host_abi.h",
        "ui_host_abi_gen.h",
        "ui_clips.h",
        "ui_icons.h",
        "mac/ui_types.h",
        "android/AndroidApp.h",
        "android/host/android_renderer.h",
        "android/host/font_assets.h",
        "android/host/image_store.h",
        "android/host/shaders_card_spv.h",
        "android/host/shaders_spv.h",
        "android/host/shaders_text_spv.h",
        "android/host/text_android.h",
        "android/host/text_atlas_android.h",
        "android/host/view_jni.inc",
        "android/host/vulkan_android.h",
        "android/host/vulkan_text_android.h",
        ...config.nativeHostSources,
      ]) {
        await Bun.write(fake(rel), `// stub ${rel}\n`);
      }
      for (const name of ["vulkan_android", "text_android", "native_activity"]) {
        const patch = await Bun.file(join(root, `hosts/android/${name}.patch`)).text();
        await Bun.write(fake(`android/host/${name}.c`), patchTarget(patch));
      }

      const stageDir = join(temp, "stage");
      const staged = await stageAndroidCdylibPackage(root, stageDir, config, {
        HOME: temp,
        BLOOD_CACHE_DIR: join(temp, "cache"),
      });

      expect(staged.uiHash).toBe(uiHash);
      expect(staged.stagedSources.slice(0, config.nativeHostSources.length)).toEqual([...config.nativeHostSources]);
      expect(staged.stagedSources).toContain("android/host/app_host.c");
      expect(staged.stagedSources).toContain("android/host/phone.c");
      expect(staged.stagedSources).toContain("android/host/shapes.c");
      expect(staged.stagedSources).not.toContain("android/host/abi_check.c");
      // Without the call, an app's own fonts turn into a thin Roboto.
      expect(await Bun.file(join(stageDir, "android/host/text_android.c")).text()).toContain("? venule_font(env, i) : NULL;");

      const stagedManifest = await Bun.file(staged.manifestPath).text();
      expect(stagedManifest).toContain('name: "venule-android"');
      expect(stagedManifest).toContain('"blood_android_open"');
      expect(stagedManifest).toContain('"android/host/native_activity.c"');
      expect(stagedManifest).toContain('"android/host/vulkan_android.c"');
      expect(stagedManifest).toContain('"android/host/bootstrap_android.c"');
      expect(stagedManifest).toContain(
        'c_flags: ["-std=c23", "-DANativeActivity_onCreate=venule_ui_android_on_create", "-Dblood_android_event=venule_android_event", "-DAKeyEvent_getKeyCode=venule_key_code", "-DAInputQueue_preDispatchEvent=venule_pre_dispatch", "-DANativeActivity_showSoftInput=venule_show_keyboard", "-DANativeActivity_hideSoftInput=venule_hide_keyboard", "-Dblood_ui_a11y_update=venule_ui_a11y_update", "-Dblood_ui_a11y_announce=venule_ui_a11y_announce"]',
      );
      expect(stagedManifest).toContain('libs: ["android", "log", "m", "dl"]');
      expect(await Bun.file(join(stageDir, "src/classic/android.blood")).exists()).toBe(true);
      expect(await Bun.file(join(stageDir, "package.lock")).exists()).toBe(true);
      expect(await Bun.file(join(stageDir, "android/host/vulkan_android.c")).text()).toContain("shapes_draw(");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("NativeActivity entrypoint accepts the NULL saved state of a fresh launch", async () => {
    // Blood traps on a NULL `MutPtr` before the host starts, which leaves a blank window.
    const source = await Bun.file(join(import.meta.dir, "../../../framework/classic/android.blood")).text();
    const savedStateTypes = [...source.matchAll(/saved_state: (.+),/g)].map((match) => match[1]);
    expect(savedStateTypes).toEqual(["Option<std.ffi.MutPtr<u8>>", "Option<std.ffi.MutPtr<u8>>"]);
  });

  test("staging takes every app source, but no tests or iOS entrypoints", async () => {
    const temp = await mkdtemp(join(tmpdir(), "venule-sources-"));
    try {
      const app = join(temp, "examples/shop");
      await Bun.write(join(temp, "package.blood"), 'Package {\n    toolchain: "0.0.23"\n    src: "examples"\n    entry: "apps.shop.main"\n}\n');
      for (const name of ["main.blood", "android.blood", "ios.blood", "cart.blood", "cart_tests.blood", "views/list.blood"]) {
        await Bun.write(join(app, name), name);
      }
      await Bun.write(join(temp, "examples/host/app.blood"), "host");
      const stage = join(temp, "stage");
      await Bun.write(join(stage, "src/shop/removed.blood"), "left over from an earlier build");

      expect(await copyAndroidAppSources(temp, stage)).toEqual({ entry: "apps.shop.main", toolchain: "0.0.23" });
      const staged = (await readdir(join(stage, "src"), { recursive: true })).filter((name) => name.endsWith(".blood"));
      expect(staged.sort()).toEqual(["host/app.blood", "shop/android.blood", "shop/cart.blood", "shop/main.blood", "shop/views/list.blood"]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("CLI inspect reports Android NativeActivity Vulkan host metadata", async () => {
    const result = await Bun.$`node ${import.meta.dir}/index.ts inspect --json`.text();
    const payload = JSON.parse(result) as {
      hosts: { android: { applicationId: string; libName: string; renderer: string; activityClass: string } };
    };
    expect(payload.hosts.android.applicationId).toBe("dev.venule.counter");
    expect(payload.hosts.android.libName).toBe("venule_counter");
    expect(payload.hosts.android.renderer).toBe("blood.pkg.ui.android.vulkan");
    expect(payload.hosts.android.activityClass).toBe("dev.venule.VenuleActivity");
  });

  test("hardens the Android native/JNI boundary with opaque call handles and a bounded worker pool", async () => {
    const [phoneC, phoneJavaC] = await Promise.all([
      Bun.file(join(root, "hosts/android/phone.c")).text(),
      Bun.file(join(root, "hosts/android/phone_java.c")).text(),
    ]);
    // Never cast raw native pointers across JNI.
    expect(phoneJavaC).not.toContain("(PhoneCall *)(intptr_t)");
    expect(phoneJavaC).not.toContain("(jlong)(intptr_t)call");
    expect(phoneJavaC).toContain("phone_call_id(call)");
    expect(phoneJavaC).toContain("phone_reply_by_id(");
    expect(phoneJavaC).toContain("phone_abandon_java_calls()");

    // Use a bounded reusable worker pool instead of spawning an unbounded thread per request.
    expect(phoneC).toContain("PHONE_WORKER_COUNT");
    expect(phoneC).toContain("pthread_cond_wait");
    expect(phoneC).toContain("phone_reply_by_id(");
  });

  test("draws every icon that the samples and the framework use", async () => {
    // iPhones have thousands. An icon that Android doesn't know leaves an empty place.
    const known = new Set([...(await Bun.file(join(root, "hosts/android/symbols.c")).text()).matchAll(/^    \{ "([^"]+)", "/gm)].map((found) => found[1]));
    const missing: string[] = [];
    for (const path of new Bun.Glob("{examples,framework}/**/*.blood").scanSync(root)) {
      if (path.endsWith("_tests.blood")) continue;
      const code = (await Bun.file(join(root, path)).text()).replaceAll(/^\s*\/\/.*$/gm, "");
      for (const [, name] of code.matchAll(/(?:v\.(?:icon|icon_button|empty)\(|icon: )(?:if [^{]*\{ )?"([a-z0-9.]+)"/g)) {
        if (name !== undefined && !known.has(name)) missing.push(`${path}: ${name}`);
      }
    }
    expect(known.size).toBeGreaterThan(70);
    expect(missing).toEqual([]);
  });
});
