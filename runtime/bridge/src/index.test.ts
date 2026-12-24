import { describe, expect, test } from "bun:test";
import {
  HOST_EVENT,
  HostBridge,
  PHONE_STATE,
  REQUEST_BITS,
  nodeId,
  packReply,
  packStrings,
  requestId,
  unpackReply,
  unpackStrings,
  validateModuleSchema,
} from "./index.ts";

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

  test("round-trips the Blood Mobile binary wire format and rejects truncated frames", () => {
    expect(HOST_EVENT.REPLY).toBe(100);
    expect(REQUEST_BITS.HANDLES_BACK).toBe(8);

    const packed = packStrings(["", "नमस्ते", "device.haptic"]);
    const unpacked = unpackStrings(packed);
    expect(unpacked).toEqual({ items: ["", "नमस्ते", "device.haptic"], nextOffset: packed.byteLength });

    for (let cut = 0; cut < packed.byteLength; cut += 1) {
      expect(unpackStrings(packed.subarray(0, cut))).toBeNull();
    }

    const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const wire = packReply(["200", "content-type", "application/json"], payload);
    const done = unpackReply(7, PHONE_STATE.DONE, wire);
    expect(done.id).toBe(7);
    expect(done.ok).toBe(true);
    expect(done.more).toBe(false);
    expect(done.values).toEqual(["200", "content-type", "application/json"]);
    expect([...done.body]).toEqual([0xde, 0xad, 0xbe, 0xef]);

    const stream = unpackReply(8, PHONE_STATE.MORE, packReply(["update"]));
    expect(stream.ok).toBe(true);
    expect(stream.more).toBe(true);

    const failed = unpackReply(9, PHONE_STATE.FAILED, packReply(["denied"]));
    expect(failed.ok).toBe(false);
    expect(failed.more).toBe(false);
    expect(failed.values).toEqual(["denied"]);
  });

  test("validates rich module schemas with service prefix and typed RPC metadata", () => {
    const schema = validateModuleSchema({
      name: "Haptics",
      version: 1,
      service: "device",
      operations: [
        {
          name: "haptic",
          args: ["kind"],
          returns: [],
          request: "Haptic",
          response: "Unit",
          errors: ["unknown haptic kind"],
        },
      ],
      platforms: { ios: "UIImpactFeedbackGenerator", android: "VibrationEffect" },
    });
    expect(schema.service).toBe("device");
    expect(schema.operations[0]?.args).toEqual(["kind"]);
    expect(() =>
      validateModuleSchema({
        name: "Bad",
        version: 1,
        service: "Bad-Service",
        operations: [{ name: "op", request: "A", response: "B", errors: [] }],
        platforms: { ios: "A", android: "B" },
      }),
    ).toThrow("lowercase snake_case");
  });
});
