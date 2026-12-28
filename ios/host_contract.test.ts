import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";

const root = `${import.meta.dir}`;

async function read(path: string): Promise<string> {
  return Bun.file(`${root}/${path}`).text();
}

describe("iOS host integration", () => {
  test("keeps optional services out of the host files", async () => {
    const hostFiles = ["main.m", "VenuleViewController.m", "PhoneServices.m", "PhoneServices.h"];
    // The header has one function for libraries, such as those people added to their apps with an older version.
    const sources = (await Promise.all(hostFiles.map(read))).map((source) => source.replace(/^\/\/\/ For a library that hears of notifications[\s\S]*?;\n/m, ""));
    const optional = [
      "live_camera", "sound", "transfers", "background", "location", "sign_in", "socket",
      "motion", "contacts", "biometrics", "notifications", "database", "embeds",
    ];
    const symbols = [
      "PhoneLiveCamera", "PhoneSound", "PhoneTransfers", "PhoneBackground", "PhoneLocation", "PhoneSignIn", "PhoneSocket",
      "PhoneMotion", "PhoneContacts", "PhoneBiometrics", "PhoneNotifications", "PhoneDatabase", "PhoneEmbeds",
      "PhoneBackgroundPrepare", "PhoneTransfersPrepare", "PhoneTransfersHandleBackgroundSession", "PhoneLocationPrepare",
      "PhoneLocationEnd", "PhoneNotificationsPrepare", "PhoneDatabaseCloseAll", "PhoneShowEmbed",
    ];
    for (const source of sources) {
      for (const symbol of symbols) expect(source).not.toContain(symbol);
      for (const feature of optional) expect(source).not.toMatch(new RegExp(`@["']${feature}\\.`));
    }
  });

  test("has every function that Venule's libraries call", async () => {
    const libraries = `${root}/../libraries`;
    const native = (await readdir(libraries, { recursive: true })).filter((name) => /\.(m|swift)$/.test(name));
    const headers = (await Promise.all((await readdir(root)).filter((name) => name.endsWith(".h")).map(read))).join("\n");
    const called = new Set<string>();
    for (const name of native) for (const [, one] of (await Bun.file(`${libraries}/${name}`).text()).matchAll(/\b(Phone[A-Z]\w+)\(/g)) called.add(one!);
    expect(called.size).toBeGreaterThan(3);
    expect([...called].filter((name) => !headers.includes(`${name}(`))).toEqual([]);
  });

  test("keeps the UIKit adapter on the pinned ui.ios and Metal ABI", async () => {
    const source = await read("VenuleViewController.m");
    const build = await read("build.sh");
    const config = await read("host.xcconfig");

    expect(source).toContain('#import "ui_abi.h"');
    expect(source).toContain("ui_metal_create");
    expect(source).toContain("ui_metal_render_frame");
    expect(source).toContain("blood_ui_present_frame");
    expect(build).toContain("ios/surface.blood");
    expect(build).toContain("mac/metal_mac.m");
    expect(build).toContain("archive");
    expect(build).toContain("app");
    expect(config).toContain("$(VENULE_UI_PACKAGE)/mac");
  });

  test("uses Apple's glass where there is any, and a second layer only for it", async () => {
    const source = await read("VenuleViewController.m");
    expect(source).toContain("[UIGlassEffect effectWithStyle:UIGlassEffectStyleRegular]");
    expect(source).toContain("__IPHONE_OS_VERSION_MAX_ALLOWED >= 260000");
    expect(source).toContain("@available(iOS 26.0");
    // The second layer costs every frame, and one above text fields would hide them.
    expect(source.match(/\[\[VenuleOverlayView alloc\]/g)).toHaveLength(1);
    expect(source.match(/showOverlay:YES/g)).toHaveLength(1);
    expect(source).toContain("insertSubview:_overlayView atIndex:0");
  });

  test("keeps the Blood iOS entrypoints retained and free of same-symbol FFI recursion", async () => {
    const app = await Bun.file(`${root}/../framework/classic/ios.blood`).text();
    expect(app).toContain('@export("blood_ios_open")');
    expect(app).toContain("venule.step_app<Counter, Msg>");
    const shared = await Bun.file(`${root}/../framework/core/app.blood`).text();
    expect(shared).toContain("ui.ios.route(mut r.surface.window, mut r.root, ev)");
    expect(app).not.toContain("extern service IosNativeHost");
    expect(app).not.toContain('= "blood_ios_open"');
  });

  test("lets the app draw on the whole screen, and tells it how far its content stays from the edges", async () => {
    const source = await read("VenuleViewController.m");
    for (const edge of ["top", "left", "right", "bottom"]) {
      expect(source).toContain(`[surface.${edge}Anchor constraintEqualToAnchor:self.view.${edge}Anchor]`);
    }
    expect(source).toContain("[clear.bottomAnchor constraintEqualToAnchor:self.view.keyboardLayoutGuide.topAnchor]");
    const app = await Bun.file(`${root}/../framework/core/app.blood`).text();
    const number = Number(/pub const EV_EDGES: u32 = (\d+)u32/.exec(app)?.[1]);
    expect(source).toContain(`PhoneEdges = ${number}, PhoneAgain }`);
    expect(app).toContain(`pub const EV_AGAIN: u32 = ${number + 1}u32`);
  });

  test("uses the iOS deployment floor declared by the mobile manifest", async () => {
    const manifest = await Bun.file(`${root}/../venule.toml`).text();
    const config = await read("host.xcconfig");
    expect(manifest).toContain('minimum_os = "17.4"');
    expect(config).toContain("IPHONEOS_DEPLOYMENT_TARGET = 17.4");
  });

  // On a phone, a second image takes the place of the next frame. The simulator doesn't show that.
  test("puts one image on the screen for each event, however often the app was drawn for it", async () => {
    const app = await read("../framework/core/app.blood");
    const step = app.slice(app.indexOf("pub fn step_app<"), app.indexOf("priv fn look_unseen<"));
    expect(app.match(/\.show_single_line\(/g)).toHaveLength(1);
    expect(step.indexOf(".show_single_line(")).toBeGreaterThan(step.lastIndexOf("show(mut r, handle)"));
    // A screen that is turned around is shown there too, and only there.
    expect(step).toContain("if is_turned(r.root.app) { show_turned(mut r.surface, handle, mut r.turned) } else { r.surface.show_single_line(");
    expect(app.match(/show_turned\(/g)).toHaveLength(1);
    const mirror = await read("../framework/core/mirror.blood");
    expect(mirror.match(/present_frame\(/g)).toHaveLength(1);
  });

  // A symbol takes iOS up to 8 ms the first time, which is half a frame.
  test("draws again when a symbol is ready that wasn't in time, and has all of them in the first frames", async () => {
    const source = await read("VenuleViewController.m");
    const patch = await read("metal_mac.patch");
    for (const name of ["load_font", "load_symbol", "moving"]) {
      expect(source).toContain(`venule_metal_${name}(`);
      expect(patch).toContain(`+void venule_metal_${name}(`);
    }
    const make = source.slice(source.indexOf("- (BOOL)createRenderer:"), source.indexOf("- (void)drawAgain:"));
    expect(source.match(/ui_metal_set_icon_ready_cb\(/g)).toHaveLength(1);
    expect(make.indexOf("ui_metal_set_icon_ready_cb(")).toBeGreaterThan(make.indexOf("dispatch_after("));
    expect(source).toContain("[self send:PhoneAgain mods:StepLater");
  });

  test("instruments the single UIKit/Metal host with explicit simulator/device trace provenance", async () => {
    const source = await read("VenuleViewController.m");
    expect(source).toContain("VENULE_BENCH_TRACE_PATH");
    expect(source).toContain("VENULE_BENCH_META");
    expect(source).toContain("VENULE_BENCH_EVENT");
    expect(source).toContain("CLOCK_UPTIME_RAW");
    expect(source).toContain("TARGET_OS_SIMULATOR");
    expect(source).toContain("TASK_VM_INFO");
    expect(source).not.toContain('@"synthetic"');
  });

  test("supports staged xcassets compilation, PrivacyInfo.xcprivacy, dSYM generation, and IPA packaging", async () => {
    const build = await read("build.sh");
    expect(build).toContain("xcrun actool");
    expect(build).toContain("PrivacyInfo.xcprivacy");
    expect(build).toContain("dsymutil");
    expect(build).toContain("Payload/Venule.app");
    expect(build).toContain("VENULE_IOS_FORMAT");
    expect(build).toContain("Provisioning profile");
  });
});
