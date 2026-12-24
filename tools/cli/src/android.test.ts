import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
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
const ndk = (await probeAndroidToolchain((await loadAndroidHostConfig(root)).minSdk)).ndk;

// Blood 0.0.19 output shape: rotate calls with only some of their declarations.
const rotateIr = [
  "define i64 @rotate(i64 %a, i32 %b) {",
  "  %r = call i64 @llvm.fshl.i64(i64 %a, i64 %a, i64 13)",
  "  %s = call i64 @llvm.fshl.i64(i64 %r, i64 %r, i64 17)",
  "  %t = call i32 @llvm.fshr.i32(i32 %b, i32 %b, i32 7)",
  "  %u = zext i32 %t to i64",
  "  %v = add i64 %s, %u",
  "  ret i64 %v",
  "}",
  "declare i32 @llvm.fshr.i32(i32, i32, i32) nounwind readnone",
  "",
].join("\n");
const fshlDeclaration = "declare i64 @llvm.fshl.i64(i64, i64, i64) nounwind readnone";

async function runShim(cc: string, args: readonly string[]) {
  const env = androidBuildEnv(root, cc);
  const child = Bun.spawn([env.BLOOD_CC!, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("Android NDK compiler shim", () => {
  test("declares only undeclared scalar rotates and leaves Blood's IR untouched", async () => {
    const temp = await mkdtemp(join(tmpdir(), "blood ndk cc "));
    try {
      const input = join(temp, "shard.ll");
      await Bun.write(input, rotateIr);

      const patched = await runShim("/bin/cat", [input]);
      expect(patched.exitCode).toBe(0);
      expect(patched.stdout).toBe(`${rotateIr}\n${fshlDeclaration}\n`);
      expect(await Bun.file(input).text()).toBe(rotateIr);

      // IR from a compiler that declares its rotates reaches clang by its own path.
      await Bun.write(input, `${rotateIr}${fshlDeclaration}\n`);
      const args = ["-c", "-o", join(temp, "out dir/a.o"), "--", input];
      expect((await runShim("/bin/echo", args)).stdout).toBe(`${args.join(" ")}\n`);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("propagates compiler failure for patched IR", async () => {
    const temp = await mkdtemp(join(tmpdir(), "blood-ndk-cc-"));
    try {
      const input = join(temp, "shard.ll");
      const cc = join(temp, "cc");
      await Bun.write(input, rotateIr);
      await Bun.write(cc, "#!/bin/sh\necho refused >&2\nexit 3\n");
      await chmod(cc, 0o755);
      const result = await runShim(cc, ["-c", input]);
      expect([result.exitCode, result.stderr]).toEqual([3, "refused\n"]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test.skipIf(!ndk.available)("compiles undeclared scalar rotates with the installed NDK clang", async () => {
    const temp = await mkdtemp(join(tmpdir(), "blood-ndk-cc-"));
    try {
      const input = join(temp, "shard.ll");
      const object = join(temp, "shard.o");
      await Bun.write(input, rotateIr);
      const result = await runShim(ndk.cc!, ["-c", "-O3", "-Wno-override-module", "-o", object, "--", input]);
      expect([result.exitCode, result.stderr]).toEqual([0, ""]);
      expect(await Bun.file(object).exists()).toBe(true);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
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
  test("validates Android host manifest against blood.mobile.toml, package.blood, and package.lock", async () => {
    const validation = await validateAndroidHost(root);
    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
    expect(validation.config.applicationId).toBe("dev.bloodmobile.counter");
    expect(validation.config.libName).toBe("blood_counter");
    expect(validation.config.minSdk).toBe(28);
    expect(validation.config.hasCode).toBe(true);
    expect(validation.config.activityClass).toBe("dev.bloodmobile.BloodActivity");
    expect(validation.config.renderer).toBe("blood.pkg.ui.android.vulkan");
    expect(validation.config.exports).toEqual([
      "blood_android_open",
      "blood_android_close",
      "blood_android_event",
      "blood_android_snapshot",
      "blood_android_set_insets",
      "ANativeActivity_onCreate",
      "blood_android_native_activity_on_create",
      "blood_mobile_request",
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
      for (const name of ["vulkan_android", "text_android", "text_atlas_android"]) {
        const patch = await Bun.file(join(root, `hosts/android/${name}.patch`)).text();
        await Bun.write(join(fakeUi, `android/host/${name}.c`), patchTarget(patch));
      }

      const stageDir = join(temp, "stage");
      const staged = await stageAndroidCdylibPackage(root, stageDir, config, {
        HOME: temp,
        BLOOD_CACHE: join(temp, "cache"),
      });

      expect(staged.uiHash).toBe(uiHash);
      expect(staged.stagedSources.slice(0, config.nativeHostSources.length)).toEqual([...config.nativeHostSources]);
      expect(staged.stagedSources).toContain("android/host/app_host.c");
      expect(staged.stagedSources).toContain("android/host/phone.c");
      expect(staged.stagedSources).toContain("android/host/shapes.c");
      expect(staged.stagedSources).not.toContain("android/host/abi_check.c");

      const stagedManifest = await Bun.file(staged.manifestPath).text();
      expect(stagedManifest).toContain('name: "blood-mobile-android"');
      expect(stagedManifest).toContain('"blood_android_open"');
      expect(stagedManifest).toContain('"android/host/native_activity.c"');
      expect(stagedManifest).toContain('"android/host/vulkan_android.c"');
      expect(stagedManifest).toContain('"android/host/bootstrap_android.c"');
      expect(stagedManifest).toContain(
        'c_flags: ["-std=c23", "-DANativeActivity_onCreate=blood_mobile_ui_android_on_create", "-Dblood_android_event=blood_mobile_android_event", "-DAKeyEvent_getKeyCode=blood_mobile_key_code", "-DAInputQueue_preDispatchEvent=blood_mobile_pre_dispatch", "-DANativeActivity_showSoftInput=blood_mobile_show_keyboard", "-DANativeActivity_hideSoftInput=blood_mobile_hide_keyboard", "-Dblood_ui_a11y_update=blood_mobile_ui_a11y_update", "-Dblood_ui_a11y_announce=blood_mobile_ui_a11y_announce"]',
      );
      expect(stagedManifest).toContain('libs: ["android", "log", "m", "dl"]');
      expect(await Bun.file(join(stageDir, "src/counter/android.blood")).exists()).toBe(true);
      expect(await Bun.file(join(stageDir, "package.lock")).exists()).toBe(true);
      expect(await Bun.file(join(stageDir, "android/host/vulkan_android.c")).text()).toContain("shapes_draw(");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("NativeActivity entrypoint accepts the NULL saved state of a fresh launch", async () => {
    // Blood traps on a NULL `MutPtr` before the host starts, which leaves a blank window.
    const source = await Bun.file(join(import.meta.dir, "../../../examples/counter/android.blood")).text();
    const savedStateTypes = [...source.matchAll(/saved_state: (.+),/g)].map((match) => match[1]);
    expect(savedStateTypes).toEqual(["Option<std.ffi.MutPtr<u8>>", "Option<std.ffi.MutPtr<u8>>"]);
  });

  test("staging takes every app source, but no tests or iOS entrypoints", async () => {
    const temp = await mkdtemp(join(tmpdir(), "blood-sources-"));
    try {
      const app = join(temp, "examples/shop");
      await Bun.write(join(temp, "package.blood"), 'Package {\n    toolchain: "0.0.19"\n    src: "examples"\n    entry: "blood_mobile.shop.main"\n}\n');
      for (const name of ["main.blood", "android.blood", "ios.blood", "cart.blood", "cart_tests.blood", "views/list.blood"]) {
        await Bun.write(join(app, name), name);
      }
      await Bun.write(join(temp, "examples/host/app.blood"), "host");
      const stage = join(temp, "stage");
      await Bun.write(join(stage, "src/shop/removed.blood"), "left over from an earlier build");

      expect(await copyAndroidAppSources(temp, stage)).toEqual({ entry: "blood_mobile.shop.main", toolchain: "0.0.19" });
      const staged = (await readdir(join(stage, "src"), { recursive: true })).filter((name) => name.endsWith(".blood"));
      expect(staged.sort()).toEqual(["host/app.blood", "shop/android.blood", "shop/cart.blood", "shop/main.blood", "shop/views/list.blood"]);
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
    expect(payload.hosts.android.activityClass).toBe("dev.bloodmobile.BloodActivity");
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
});
