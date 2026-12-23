import { describe, expect, test } from "bun:test";
import { nodeId, requestId, validateModuleSchema } from "./index.ts";

describe("bridge protocol", () => {
  test("accepts stable identifiers", () => {
    expect(String(requestId("haptics.1"))).toBe("haptics.1");
    expect(Number(nodeId(7))).toBe(7);
  });

  test("rejects unsafe identifiers", () => {
    expect(() => requestId("haptics/1")).toThrow();
    expect(() => nodeId(-1)).toThrow();
  });

  test("validates a module schema", () => {
    const schema = validateModuleSchema({
      name: "Haptics",
      version: 1,
      operations: [{ name: "impact", request: "ImpactRequest", response: "Unit", errors: ["Unavailable"] }],
      platforms: { ios: "UIImpactFeedbackGenerator", android: "VibrationEffect" },
    });

    expect(schema.name).toBe("Haptics");
  });
});
