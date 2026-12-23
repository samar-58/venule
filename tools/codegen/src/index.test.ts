import { describe, expect, test } from "bun:test";
import { generateArtifacts } from "./index.ts";

describe("module codegen", () => {
  test("generates deterministic host artifacts", () => {
    const schema = {
      name: "Haptics",
      version: 1,
      operations: [{ name: "impact", request: "ImpactRequest", response: "Unit", errors: ["Unavailable"] }],
      platforms: { ios: "UIImpactFeedbackGenerator", android: "VibrationEffect" },
    } as const;

    const first = generateArtifacts(schema);
    const second = generateArtifacts(schema);

    expect(first).toEqual(second);
    expect(first.blood).toContain("service Haptics");
    expect(first.header).toContain("BLOOD_MOBILE_HAPTICS_H");
    expect(first.swift).toContain("@_silgen_name");
    expect(first.kotlin).toContain("external fun");
    expect(first.fake).toContain("HapticsFake");
  });
});
