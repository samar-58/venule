import { describe, expect, test } from "bun:test";
import {
  BLOOD_BENCH_EVENT_PREFIX,
  BLOOD_BENCH_LAUNCH_NS_PREFIX,
  BLOOD_BENCH_META_PREFIX,
  BenchError,
  benchmark,
  compareReports,
  evaluateBench,
  ingestHostTrace,
  parseAndroidMeminfoBytes,
  validateThresholds,
} from "./index.ts";

describe("host trace ingestion", () => {
  test("ingests iOS BloodViewController NSLog stream with explicit simulator provenance", () => {
    const rawLog = [
      "2026-12-23 16:00:00.001 Df BloodCounter[1234:5678] unrelated system noise",
      `2026-12-23 16:00:00.010 Df BloodCounter[1234:5678] ${BLOOD_BENCH_META_PREFIX} ${JSON.stringify({
        protocol: 1,
        source: "simulator",
        frame_budget_us: 16667,
        capture: {
          platform: "ios",
          device: "iPhone 17 Pro Max",
          os_version: "26.3",
          app: "dev.bloodmobile.counter",
          build_mode: "debug",
          clock: "clock_uptime_raw",
          captured_at: "2026-12-23T16:00:00Z",
        },
      })}`,
      `2026-12-23 16:00:00.011 Df BloodCounter[1234:5678] ${BLOOD_BENCH_EVENT_PREFIX} {"kind":"launch","at_us":1000000}`,
      `2026-12-23 16:00:00.015 Df BloodCounter[1234:5678] ${BLOOD_BENCH_EVENT_PREFIX} {"kind":"resume","at_us":1012000}`,
      `2026-12-23 16:00:00.025 Df BloodCounter[1234:5678] ${BLOOD_BENCH_EVENT_PREFIX} {"kind":"frame","at_us":1020000,"presented_us":1029000}`,
      `2026-12-23 16:00:00.026 Df BloodCounter[1234:5678] ${BLOOD_BENCH_EVENT_PREFIX} {"kind":"memory","at_us":1029200,"bytes":18874368}`,
      `2026-12-23 16:00:00.040 Df BloodCounter[1234:5678] ${BLOOD_BENCH_EVENT_PREFIX} {"kind":"input","at_us":1040000}`,
      `2026-12-23 16:00:00.048 Df BloodCounter[1234:5678] ${BLOOD_BENCH_EVENT_PREFIX} {"kind":"frame","at_us":1042000,"presented_us":1050000}`,
      `2026-12-23 16:00:00.049 Df BloodCounter[1234:5678] ${BLOOD_BENCH_EVENT_PREFIX} {"kind":"memory","at_us":1050100,"bytes":20971520}`,
      `2026-12-23 16:00:00.060 Df BloodCounter[1234:5678] ${BLOOD_BENCH_EVENT_PREFIX} {"kind":"suspend","at_us":1060000}`,
    ].join("\n");

    const ingested = ingestHostTrace(rawLog);
    expect(ingested.format).toBe("host-jsonl");
    expect(ingested.events_ingested).toBe(8);
    expect(ingested.warnings).toEqual([]);
    expect(ingested.trace.source).toBe("simulator");
    expect(ingested.trace.capture).toEqual({
      platform: "ios",
      device: "iPhone 17 Pro Max",
      os_version: "26.3",
      app: "dev.bloodmobile.counter",
      build_mode: "debug",
      clock: "clock_uptime_raw",
      captured_at: "2026-12-23T16:00:00Z",
    });

    const report = benchmark({ trace: ingested.trace, artifactBytes: 65536 });
    expect(report.complete).toBe(true);
    expect(report.source).toBe("simulator");
    expect(report.metrics.startup).toEqual({ status: "measured", unit: "us", value: 29000 });
    expect(report.metrics.frame_timing).toMatchObject({
      status: "measured",
      samples: 2,
      p50: 8000,
      max: 9000,
      budget: 16667,
      over_budget: 0,
    });
    expect(report.metrics.input_latency).toMatchObject({
      status: "measured",
      samples: 1,
      p50: 10000,
      unpresented: 0,
    });
    expect(report.metrics.memory).toEqual({
      status: "measured",
      unit: "bytes",
      samples: 2,
      peak: 20971520,
      last: 20971520,
    });

    const simPolicy = validateThresholds({
      protocol: 1,
      label: "ios-simulator-gate",
      synthetic: false,
      allowed_sources: ["simulator"],
      require_complete: true,
      require_capture_metadata: true,
      allowed_platforms: ["ios"],
      required_build_mode: "debug",
      metrics: {
        "startup.value": { max: 50000 },
        "frame_timing.over_budget": { max: 0 },
        "input_latency.p95": { max: 16667 },
      },
    });
    const evaluation = evaluateBench({
      report,
      baseline: report,
      comparison: compareReports(report, report),
      thresholds: simPolicy,
    });
    expect(evaluation.passed).toBe(true);
    expect(evaluation.synthetic).toBe(false);
  });

  test("ingests raw nanosecond JSONL events with explicit CLI provenance", () => {
    const rawJsonl = [
      JSON.stringify({ kind: "launch", at_ns: 500_000_000 }),
      JSON.stringify({ kind: "resume", at_ns: 510_000_000 }),
      JSON.stringify({ kind: "input", at_ns: 520_000_500 }),
      JSON.stringify({ kind: "frame", at_ns: 521_000_000, presented_ns: 528_000_100 }),
      JSON.stringify({ kind: "frame", at_us: 540_000, duration_us: 7_500 }),
    ].join("\n");

    const ingested = ingestHostTrace(rawJsonl, {
      provenance: {
        source: "device",
        platform: "android",
        device: "Pixel 9",
        os_version: "15",
        app: "dev.bloodmobile.counter",
        build_mode: "release",
        clock: "clock_monotonic",
        captured_at: "2026-12-23T16:10:00Z",
        frame_budget_us: 8333,
      },
    });

    expect(ingested.trace.source).toBe("device");
    expect(ingested.trace.events).toEqual([
      { kind: "launch", at_us: 500_000 },
      { kind: "resume", at_us: 510_000 },
      { kind: "input", at_us: 520_000 },
      { kind: "frame", at_us: 521_000, presented_us: 528_001 },
      { kind: "frame", at_us: 540_000, presented_us: 547_500 },
    ]);
  });

  test("ingests Android dumpsys gfxinfo framestats + meminfo using BigInt nanosecond parsing", () => {
    const framestats = [
      "Applications Graphics Acceleration Info:",
      "Uptime: 123456 Realtime: 123456",
      `${BLOOD_BENCH_LAUNCH_NS_PREFIX}=1000000000000`,
      "---PROFILEDATA---",
      "Flags,IntendedVsync,Vsync,OldestInputEvent,NewestInputEvent,HandleInputStart,AnimationStart,PerformTraversalsStart,DrawStart,SyncQueued,SyncStart,IssueDrawCommandsStart,SwapBuffers,FrameCompleted,",
      "0,1000040000000,1000040500000,9223372036854775807,0,1000041000000,1000041500000,1000042000000,1000043000000,1000044000000,1000044500000,1000045000000,1000047000000,1000049500000,",
      "0,1000060000000,1000060200000,1000055000000,1000056000000,1000060500000,1000061000000,1000061500000,1000062000000,1000063000000,1000063500000,1000064000000,1000066000000,1000068200500,",
      "1,0,0,9223372036854775807,0,0,0,0,0,0,0,0,0,0,",
      "---PROFILEDATA---",
    ].join("\n");

    const meminfo = [
      "Applications Memory Usage (in Kilobytes):",
      "App Summary",
      "                       Pss(KB)                        Rss(KB)",
      "TOTAL PSS:    32768            TOTAL RSS:    65536       TOTAL SWAP PSS:        0",
    ].join("\n");

    expect(parseAndroidMeminfoBytes(meminfo)).toBe(65536 * 1024);

    const ingested = ingestHostTrace(framestats, {
      meminfoText: meminfo,
      provenance: {
        source: "simulator",
        device: "sdk_gphone64_arm64",
        os_version: "15",
        app: "dev.bloodmobile.counter",
        build_mode: "debug",
        captured_at: "2026-12-23T16:15:00Z",
        frame_budget_us: 16667,
      },
    });

    expect(ingested.format).toBe("android-framestats");
    expect(ingested.warnings).toEqual(["skipped_incomplete_framestats_rows:1"]);
    expect(ingested.trace.source).toBe("simulator");
    expect(ingested.trace.capture?.platform).toBe("android");
    expect(ingested.trace.capture?.clock).toBe("clock_monotonic");
    expect(ingested.trace.events).toEqual([
      { kind: "launch", at_us: 1_000_000_000 },
      { kind: "resume", at_us: 1_000_000_000 },
      { kind: "frame", at_us: 1_000_040_000, presented_us: 1_000_049_500 },
      { kind: "input", at_us: 1_000_055_000 },
      { kind: "frame", at_us: 1_000_060_000, presented_us: 1_000_068_201 },
      { kind: "memory", at_us: 1_000_068_201, bytes: 65536 * 1024 },
    ]);

    const report = benchmark({ trace: ingested.trace });
    expect(report.metrics.startup).toEqual({ status: "measured", unit: "us", value: 49500 });
    expect(report.metrics.input_latency).toMatchObject({ status: "measured", samples: 1, p50: 13201, unpresented: 0 });
    expect(report.metrics.memory).toEqual({
      status: "measured",
      unit: "bytes",
      samples: 1,
      peak: 65536 * 1024,
      last: 65536 * 1024,
    });
  });

  test("refuses to fabricate startup when android-framestats has no observed launch timestamp", () => {
    const framestats = [
      "---PROFILEDATA---",
      "Flags,IntendedVsync,Vsync,OldestInputEvent,NewestInputEvent,HandleInputStart,AnimationStart,PerformTraversalsStart,DrawStart,SyncQueued,SyncStart,IssueDrawCommandsStart,SwapBuffers,FrameCompleted,",
      "0,1000040000000,1000040500000,9223372036854775807,0,1000041000000,1000041500000,1000042000000,1000043000000,1000044000000,1000044500000,1000045000000,1000047000000,1000049500000,",
      "---PROFILEDATA---",
    ].join("\n");

    expect(() =>
      ingestHostTrace(framestats, {
        provenance: {
          source: "simulator",
          device: "sdk_gphone64_arm64",
          os_version: "15",
          app: "dev.bloodmobile.counter",
          build_mode: "debug",
          captured_at: "2026-12-23T16:15:00Z",
          frame_budget_us: 16667,
        },
      }),
    ).toThrow(BenchError);
  });

  test("rejects synthetic provenance and provenance conflicts", () => {
    const simMeta = `${BLOOD_BENCH_META_PREFIX} ${JSON.stringify({
      protocol: 1,
      source: "simulator",
      frame_budget_us: 16667,
      capture: {
        platform: "ios",
        device: "iPhone 17 Pro Max",
        os_version: "26.3",
        app: "dev.bloodmobile.counter",
        build_mode: "debug",
        clock: "clock_uptime_raw",
        captured_at: "2026-12-23T16:00:00Z",
      },
    })}`;
    const events = [
      `${BLOOD_BENCH_EVENT_PREFIX} {"kind":"launch","at_us":100}`,
      `${BLOOD_BENCH_EVENT_PREFIX} {"kind":"resume","at_us":110}`,
      `${BLOOD_BENCH_EVENT_PREFIX} {"kind":"frame","at_us":120,"presented_us":130}`,
    ].join("\n");

    // Reject spoofing simulator trace as physical device
    expect(() =>
      ingestHostTrace(`${simMeta}\n${events}`, {
        provenance: { source: "device" },
      }),
    ).toThrow(/Provenance conflict for source/);

    // Reject target default contradicting host metadata
    expect(() =>
      ingestHostTrace(`${simMeta}\n${events}`, {
        defaults: { source: "device", platform: "ios" },
      }),
    ).toThrow(/Provenance conflict for source/);

    // Reject synthetic source in host metadata
    const syntheticMeta = simMeta.replace('"simulator"', '"synthetic"');
    expect(() => ingestHostTrace(`${syntheticMeta}\n${events}`)).toThrow(/cannot be synthetic/);

    // Reject missing capture metadata when no meta header is present
    expect(() => ingestHostTrace(events, { provenance: { source: "simulator" } })).toThrow(/Missing frame_budget_us/);
  });

  test("handles multi-session log buffers strictly by default and selects latest when requested", () => {
    const session = (base: number) =>
      [
        `${BLOOD_BENCH_META_PREFIX} ${JSON.stringify({
          protocol: 1,
          source: "simulator",
          frame_budget_us: 16667,
          capture: {
            platform: "ios",
            device: "iPhone 17 Pro Max",
            os_version: "26.3",
            app: "dev.bloodmobile.counter",
            build_mode: "debug",
            clock: "clock_uptime_raw",
            captured_at: "2026-12-23T16:00:00Z",
          },
        })}`,
        `${BLOOD_BENCH_EVENT_PREFIX} {"kind":"launch","at_us":${base}}`,
        `${BLOOD_BENCH_EVENT_PREFIX} {"kind":"resume","at_us":${base + 10}}`,
        `${BLOOD_BENCH_EVENT_PREFIX} {"kind":"frame","at_us":${base + 20},"presented_us":${base + 30}}`,
      ].join("\n");

    const combined = `${session(1000)}\n${session(5000)}`;
    expect(() => ingestHostTrace(combined)).toThrow(/multiple BLOOD_BENCH_META/);

    const latest = ingestHostTrace(combined, { selectLatestSession: true });
    expect(latest.warnings).toEqual(["multiple_sessions_detected:2:selected_latest"]);
    expect(latest.trace.events[0]).toEqual({ kind: "launch", at_us: 5000 });
  });
});
