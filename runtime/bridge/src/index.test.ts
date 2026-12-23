import { describe, expect, test } from "bun:test";
import { HostBridge, nodeId, requestId, validateModuleSchema } from "./index.ts";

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

  test("keeps host lifecycle and frame state deterministic", () => {
    const messages: unknown[] = [];
    const bridge = new HostBridge((message) => messages.push(message));

    bridge.resume();
    expect(bridge.frame()).toBe(1);
    bridge.input({ kind: "press", node: nodeId(4) });
    bridge.suspend();
    bridge.resume();

    expect(bridge.snapshot.lifecycle).toBe("resumed");
    expect(bridge.snapshot.frame).toBe(1);
    expect(messages).toEqual([
      { kind: "event", event: { kind: "app_resume" } },
      { kind: "event", event: { kind: "press", node: 4 } },
      { kind: "event", event: { kind: "app_suspend" } },
      { kind: "event", event: { kind: "app_resume" } },
    ]);
  });

  test("tracks module requests and rejects invalid completion", () => {
    const messages: unknown[] = [];
    const bridge = new HostBridge((message) => messages.push(message));
    const request = requestId("haptics.1");

    bridge.begin(request);
    bridge.complete(request, { accepted: true });
    expect(bridge.snapshot.pendingRequests).toEqual([]);
    expect(messages).toEqual([{ kind: "module_result", request: "haptics.1", payload: { accepted: true } }]);
    expect(() => bridge.complete(request, null)).toThrow("Request is not pending");
    expect(() => bridge.fail(request, "", "missing code")).toThrow("Module errors require a code and message");
  });
});
