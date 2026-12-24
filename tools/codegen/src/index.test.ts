import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateArtifacts, javaClassName, objcFileName, serviceRpcName } from "./index.ts";

const root = join(import.meta.dir, "../../..");

describe("module codegen", () => {
  test("generates deterministic Blood, C header, Objective-C, Java, and TestPhone artifacts aligned with the RPC bus", () => {
    const schema = {
      name: "Haptics",
      version: 1,
      service: "device",
      operations: [{ name: "haptic", args: ["kind"], request: "Haptic", response: "Unit", errors: ["unknown haptic kind"] }],
      platforms: { ios: "UIImpactFeedbackGenerator", android: "VibrationEffect" },
    } as const;

    const first = generateArtifacts(schema);
    const second = generateArtifacts(schema);

    expect(first).toEqual(second);
    expect(serviceRpcName(schema, schema.operations[0])).toBe("device.haptic");
    expect(javaClassName(schema)).toBe("Device");
    expect(objcFileName(schema)).toBe("PhoneHaptics.m");

    expect(first.blood).toContain("namespace blood_mobile_host");
    expect(first.blood).toContain('p.send("device.haptic", [kind.clone()], [])');
    expect(first.blood).toContain("pub fn haptic_reply(reply: Reply) -> Result<(), str>");

    expect(first.header).toContain("BLOOD_MOBILE_HAPTICS_H");
    expect(first.header).toContain('BLOOD_MOBILE_HAPTICS_HAPTIC_SERVICE "device.haptic"');
    expect(first.header).toContain("void blood_mobile_request(");

    expect(first.objc).toContain('#import "PhoneServices.h"');
    expect(first.objc).toContain('PhoneRegister(@"device.haptic"');

    expect(first.java).toContain("package dev.bloodmobile.services;");
    expect(first.java).toContain("public final class Device");
    expect(first.java).toContain("public static void haptic(Call call)");

    expect(first.fake).toContain("pub fn answer_haptic");
    expect(first.fake).toContain('req.service != "device.haptic"');
  });

  test("supports streaming and binary body operations", () => {
    const schema = {
      name: "Sensors",
      version: 1,
      operations: [
        {
          name: "watch_accel",
          args: ["interval_ms"],
          returns: ["x", "y", "z"],
          streaming: true,
          request: "Interval",
          response: "Sample",
          errors: ["unavailable"],
        },
        {
          name: "sign_blob",
          args: ["key_id"],
          binaryRequest: true,
          binaryResponse: true,
          request: "Bytes",
          response: "Bytes",
          errors: ["key_missing"],
        },
      ],
      platforms: { ios: "CoreMotion", android: "SensorManager" },
    } as const;

    const out = generateArtifacts(schema);
    expect(out.blood).toContain('p.send("sensors.watch_accel", [interval_ms.clone()], [])');
    expect(out.blood).toContain("pub fn Phone.sign_blob(mut p: Phone, key_id: str, move body: Vec<u8>) -> u32");
    expect(out.blood).toContain("pub fn sign_blob_reply(reply: Reply) -> Result<Vec<u8>, str>");
    expect(out.objc).toContain("[call sendValues:@[] body:nil];");
    expect(out.java).toContain("public static void watchAccel(Call call)");
    expect(out.java).toContain("call.send();");
  });

  test.skipIf(process.platform !== "darwin")("generated Objective-C compiles cleanly with -Wall -Wextra -Werror", async () => {
    const schema = {
      name: "Haptics",
      version: 1,
      service: "device",
      operations: [{ name: "haptic", args: ["kind"], request: "Haptic", response: "Unit", errors: ["unknown haptic kind"] }],
      platforms: { ios: "UIImpactFeedbackGenerator", android: "VibrationEffect" },
    } as const;
    const out = generateArtifacts(schema);
    const temp = await mkdtemp(join(tmpdir(), "blood-codegen-objc-"));
    try {
      const file = join(temp, objcFileName(schema));
      await Bun.write(file, out.objc);
      const proc = Bun.spawn(
        [
          "xcrun", "--sdk", "iphonesimulator", "clang",
          "-std=c23", "-fobjc-arc", "-fmodules", "-Wall", "-Wextra", "-Werror",
          "-target", "arm64-apple-ios17.0-simulator",
          "-I", join(root, "ios"),
          "-fsyntax-only", file,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
