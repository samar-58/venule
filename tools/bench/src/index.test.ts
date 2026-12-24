import { describe, expect, test } from "bun:test";
import {
  BenchError,
  benchmark,
  compareReports,
  evaluateBench,
  validateReport,
  validateThresholds,
  validateTrace,
} from "./index.ts";

const launch = { kind: "launch", at_us: 0 };
const resume = { kind: "resume", at_us: 10 };

function trace(events: readonly unknown[], overrides: Record<string, unknown> = {}): unknown {
  return { protocol: 1, source: "synthetic", frame_budget_us: 100, events, ...overrides };
}

function measure(events: readonly unknown[]) {
  return benchmark({ trace: validateTrace(trace(events)) }).metrics;
}

describe("benchmark harness", () => {
  test("measures every north star metric deterministically", async () => {
    const fixture = await Bun.file(`${import.meta.dir}/../fixtures/counter.trace.json`).json();
    const report = benchmark({ trace: validateTrace(fixture), artifactBytes: 4096 });

    expect(report).toEqual({
      protocol: 1,
      source: "synthetic",
      complete: true,
      metrics: {
        startup: { status: "measured", unit: "us", value: 61000 },
        frame_timing: {
          status: "measured",
          unit: "us",
          samples: 3,
          p50: 12000,
          p95: 20000,
          p99: 20000,
          max: 20000,
          budget: 16667,
          over_budget: 1,
        },
        input_latency: {
          status: "measured",
          unit: "us",
          samples: 3,
          p50: 21000,
          p95: 25000,
          p99: 25000,
          max: 25000,
          unpresented: 1,
        },
        memory: { status: "measured", unit: "bytes", samples: 3, peak: 31457280, last: 27262976 },
        binary_size: { status: "measured", unit: "bytes", value: 4096 },
      },
    });
    expect(JSON.stringify(benchmark({ trace: validateTrace(fixture), artifactBytes: 4096 }))).toBe(JSON.stringify(report));
  });

  test("uses nearest-rank percentiles", () => {
    const frames = Array.from({ length: 100 }, (_, index) => ({
      kind: "frame",
      at_us: 1000 * (index + 1),
      presented_us: 1000 * (index + 1) + 100 - index,
    }));
    expect(measure([launch, resume, ...frames]).frame_timing).toMatchObject({
      samples: 100,
      p50: 50,
      p95: 95,
      p99: 99,
      max: 100,
      over_budget: 0,
    });
  });

  test("excludes suspended time from input latency", () => {
    const metrics = measure([
      launch,
      resume,
      { kind: "input", at_us: 20 },
      { kind: "suspend", at_us: 30 },
      { kind: "resume", at_us: 9000 },
      { kind: "frame", at_us: 9010, presented_us: 9020 },
    ]);
    expect(metrics.input_latency).toEqual({ status: "unavailable", reason: "no_presented_inputs" });
  });

  test("reports missing measurements instead of inventing values", () => {
    const report = benchmark({ trace: validateTrace(trace([launch])) });
    expect(report.complete).toBe(false);
    expect(report.metrics).toEqual({
      startup: { status: "unavailable", reason: "no_frames" },
      frame_timing: { status: "unavailable", reason: "no_frames" },
      input_latency: { status: "unavailable", reason: "no_inputs" },
      memory: { status: "unavailable", reason: "no_memory_samples" },
      binary_size: { status: "unavailable", reason: "no_artifact" },
    });
  });

  test.each([
    ["non-object trace", null],
    ["unknown protocol", trace([launch], { protocol: 2 })],
    ["unknown source", trace([launch], { source: "guess" })],
    ["zero frame budget", trace([launch], { frame_budget_us: 0 })],
    ["empty events", trace([])],
    ["missing launch", trace([resume])],
    ["second launch", trace([launch, launch])],
    ["unknown event", trace([launch, { kind: "gc", at_us: 1 }])],
    ["fractional timestamp", trace([{ kind: "launch", at_us: 0.5 }])],
    ["unordered events", trace([launch, resume, { kind: "suspend", at_us: 5 }])],
    ["frame before resume", trace([launch, { kind: "frame", at_us: 1, presented_us: 2 }])],
    ["input after suspend", trace([launch, resume, { kind: "suspend", at_us: 11 }, { kind: "input", at_us: 12 }])],
    ["frame presented before start", trace([launch, resume, { kind: "frame", at_us: 20, presented_us: 19 }])],
    [
      "frames presented out of order",
      trace([launch, resume, { kind: "frame", at_us: 20, presented_us: 40 }, { kind: "frame", at_us: 21, presented_us: 39 }]),
    ],
    ["empty memory sample", trace([launch, { kind: "memory", at_us: 1, bytes: 0 }])],
    ["duplicate resume", trace([launch, resume, { kind: "resume", at_us: 15 }])],
    ["suspend before resume", trace([launch, { kind: "suspend", at_us: 5 }])],
    ["duplicate suspend", trace([launch, resume, { kind: "suspend", at_us: 15 }, { kind: "suspend", at_us: 20 }])],
    [
      "capture metadata on synthetic trace",
      trace([launch], {
        capture: {
          platform: "ios",
          device: "Synthetic",
          os_version: "18.0",
          app: "venule-counter",
          build_mode: "release",
          clock: "mach_continuous_time",
          captured_at: "2026-12-23T16:00:00Z",
        },
      }),
    ],
    [
      "invalid capture platform",
      trace([launch], {
        source: "device",
        capture: {
          platform: "web",
          device: "Test Device",
          os_version: "18.0",
          app: "venule-counter",
          build_mode: "release",
          clock: "mach_continuous_time",
          captured_at: "2026-12-23T16:00:00Z",
        },
      }),
    ],
    [
      "invalid capture timestamp rollover",
      trace([launch], {
        source: "device",
        capture: {
          platform: "ios",
          device: "Test Device",
          os_version: "18.0",
          app: "venule-counter",
          build_mode: "release",
          clock: "mach_continuous_time",
          captured_at: "2026-02-31T00:00:00Z",
        },
      }),
    ],
  ])("rejects %s", (_name, value) => {
    expect(() => validateTrace(value)).toThrow(BenchError);
  });

  test("accepts a suspend while a submitted frame is still in flight", () => {
    expect(() => validateTrace(trace([
      launch,
      resume,
      { kind: "frame", at_us: 20, presented_us: 40 },
      { kind: "suspend", at_us: 35 },
    ]))).not.toThrow();
  });

  test("validates and preserves capture metadata for non-synthetic traces", () => {
    const capture = {
      platform: "ios",
      device: "Test Hardware",
      os_version: "18.2",
      app: "venule-counter",
      build_mode: "release",
      clock: "mach_continuous_time",
      captured_at: "2026-12-23T16:00:00.125Z",
    } as const;
    const validated = validateTrace(
      trace(
        [
          launch,
          resume,
          { kind: "frame", at_us: 20, presented_us: 30 },
          { kind: "input", at_us: 40 },
          { kind: "frame", at_us: 45, presented_us: 55 },
          { kind: "memory", at_us: 60, bytes: 1024 },
        ],
        { source: "device", capture },
      ),
    );
    const report = benchmark({ trace: validated, artifactBytes: 2048 });
    expect(report.source).toBe("device");
    expect(report.complete).toBe(true);
    expect(report.capture).toEqual(capture);
    expect(validateReport(report)).toEqual(report);
  });

  test("validates baseline reports including venule bench CLI envelope and rejects malformed baselines", async () => {
    const fixture = await Bun.file(`${import.meta.dir}/../fixtures/counter.trace.json`).json();
    const report = benchmark({ trace: validateTrace(fixture), artifactBytes: 4096 });

    expect(validateReport({ ok: true, command: "bench", ...report })).toEqual(report);

    expect(() => validateReport({ ok: false, ...report })).toThrow(BenchError);
    expect(() => validateReport({ ...report, complete: false })).toThrow(BenchError);
    expect(() => validateReport({ ...report, source: null })).toThrow(BenchError);
    expect(() =>
      validateReport({
        ...report,
        metrics: {
          ...report.metrics,
          memory: { status: "measured", unit: "bytes", samples: 2, peak: 100, last: 200 },
        },
      }),
    ).toThrow(BenchError);
    expect(() =>
      validateReport({
        ...report,
        metrics: {
          ...report.metrics,
          frame_timing: {
            status: "measured",
            unit: "us",
            samples: 2,
            p50: 50,
            p95: 40,
            p99: 60,
            max: 60,
            budget: 100,
            over_budget: 0,
          },
        },
      }),
    ).toThrow(BenchError);
  });

  test("compares baseline and current reports with exact deltas and compatibility checks", async () => {
    const fixture = await Bun.file(`${import.meta.dir}/../fixtures/counter.trace.json`).json();
    const baseline = benchmark({ trace: validateTrace(fixture), artifactBytes: 1000 });
    const regressedTrace = validateTrace(
      trace(
        [
          { kind: "launch", at_us: 1000 },
          { kind: "resume", at_us: 41000 },
          { kind: "frame", at_us: 50000, presented_us: 68100 },
          { kind: "memory", at_us: 69000, bytes: 25165824 },
          { kind: "input", at_us: 70000 },
          { kind: "frame", at_us: 72000, presented_us: 79000 },
        ],
        { frame_budget_us: 16667 },
      ),
    );
    const current = benchmark({ trace: regressedTrace, artifactBytes: 1050 });
    const comparison = compareReports(baseline, current);

    expect(comparison.comparable).toBe(true);
    expect(comparison.incompatibilities).toEqual([]);
    expect(comparison.metrics["startup.value"]).toEqual({
      status: "compared",
      unit: "us",
      baseline: 61000,
      current: 67100,
      delta: 6100,
      delta_pct: 10,
      direction: "regressed",
    });
    expect(comparison.metrics["binary_size.value"]).toEqual({
      status: "compared",
      unit: "bytes",
      baseline: 1000,
      current: 1050,
      delta: 50,
      delta_pct: 5,
      direction: "regressed",
    });
    expect(comparison.metrics["input_latency.p50"]).toMatchObject({
      status: "compared",
      direction: "improved",
    });
    expect(comparison.regressed).toContain("startup.value");
    expect(comparison.regressed).toContain("binary_size.value");
    expect(comparison.improved).toContain("input_latency.p50");

    const simulatorCurrent = benchmark({
      trace: validateTrace(trace([launch, resume, { kind: "frame", at_us: 20, presented_us: 30 }], { source: "simulator", frame_budget_us: 8333 })),
    });
    const incompatible = compareReports(baseline, simulatorCurrent);
    expect(incompatible.comparable).toBe(false);
    expect(incompatible.incompatibilities).toEqual(["source_mismatch", "frame_budget_mismatch"]);
  });

  test("evaluates checked-in synthetic fixtures and rejects synthetic data under non-synthetic policy", async () => {
    const fixture = await Bun.file(`${import.meta.dir}/../fixtures/counter.trace.json`).json();
    const baselineFixture = await Bun.file(`${import.meta.dir}/../fixtures/counter.baseline.synthetic.json`).json();
    const thresholdsFixture = await Bun.file(`${import.meta.dir}/../fixtures/counter.thresholds.synthetic.json`).json();

    const report = benchmark({ trace: validateTrace(fixture) });
    const baseline = validateReport(baselineFixture);
    const thresholds = validateThresholds(thresholdsFixture);
    const comparison = compareReports(baseline, report);
    const evaluation = evaluateBench({ report, thresholds, baseline, comparison });

    expect(thresholds.synthetic).toBe(true);
    expect(comparison.comparable).toBe(true);
    expect(comparison.regressed).toEqual([]);
    expect(evaluation.passed).toBe(true);
    expect(evaluation.checks_failed).toBe(0);

    const devicePolicy = validateThresholds({
      protocol: 1,
      label: "device-release-north-star",
      synthetic: false,
      allowed_sources: ["device"],
      require_complete: true,
      require_capture_metadata: true,
      allowed_platforms: ["ios", "android"],
      required_build_mode: "release",
      metrics: {
        "startup.value": { max: 100000 },
      },
    });
    const rejected = evaluateBench({ report, thresholds: devicePolicy });
    expect(rejected.passed).toBe(false);
    expect(rejected.failures.map((failure) => failure.rule)).toEqual([
      "allowed_sources",
      "require_complete",
      "require_capture_metadata",
      "allowed_platforms",
      "required_build_mode",
    ]);
  });

  test("enforces zero-baseline regressions, missing baselines, and unavailable metrics", () => {
    const baseReport = benchmark({
      trace: validateTrace(
        trace([
          launch,
          resume,
          { kind: "frame", at_us: 20, presented_us: 30 },
          { kind: "input", at_us: 40 },
          { kind: "frame", at_us: 45, presented_us: 55 },
          { kind: "memory", at_us: 60, bytes: 1000 },
        ]),
      ),
      artifactBytes: 1000,
    });
    const regressedReport = benchmark({
      trace: validateTrace(
        trace([
          launch,
          resume,
          { kind: "frame", at_us: 20, presented_us: 150 },
          { kind: "input", at_us: 160 },
          { kind: "frame", at_us: 165, presented_us: 175 },
          { kind: "memory", at_us: 180, bytes: 1000 },
        ]),
      ),
      artifactBytes: 1051,
    });

    const policy = validateThresholds({
      protocol: 1,
      label: "synthetic-regression-bounds",
      synthetic: true,
      metrics: {
        "frame_timing.over_budget": { max_regression_pct: 5 },
        "binary_size.value": { max: 2000, max_regression_pct: 5, max_regression_delta: 50 },
      },
    });

    const evalWithBaseline = evaluateBench({ report: regressedReport, baseline: baseReport, thresholds: policy });
    expect(evalWithBaseline.passed).toBe(false);
    expect(evalWithBaseline.failures.map((failure) => [failure.metric, failure.rule])).toEqual([
      ["frame_timing.over_budget", "max_regression_pct"],
      ["binary_size.value", "max_regression_pct"],
      ["binary_size.value", "max_regression_delta"],
    ]);

    const evalWithoutBaseline = evaluateBench({ report: baseReport, thresholds: policy });
    expect(evalWithoutBaseline.passed).toBe(false);
    expect(evalWithoutBaseline.failures.every((failure) => failure.scope === "regression")).toBe(true);

    const incompleteReport = benchmark({ trace: validateTrace(trace([launch])) });
    const evalIncomplete = evaluateBench({ report: incompleteReport, thresholds: policy });
    expect(evalIncomplete.passed).toBe(false);
    expect(evalIncomplete.failures.some((failure) => failure.metric === "binary_size.value" && failure.rule === "max")).toBe(true);
  });

  test.each([
    ["non-synthetic allowing synthetic", { protocol: 1, label: "bad", synthetic: false, allowed_sources: ["synthetic"], metrics: { "startup.value": { max: 1 } } }],
    ["synthetic allowing device", { protocol: 1, label: "bad", synthetic: true, allowed_sources: ["device"], metrics: { "startup.value": { max: 1 } } }],
    ["synthetic requiring capture", { protocol: 1, label: "bad", synthetic: true, require_capture_metadata: true, metrics: { "startup.value": { max: 1 } } }],
    ["empty metrics", { protocol: 1, label: "bad", synthetic: true, metrics: {} }],
    ["unknown metric key", { protocol: 1, label: "bad", synthetic: true, metrics: { "startup.p50": { max: 1 } } }],
    ["unknown budget field", { protocol: 1, label: "bad", synthetic: true, metrics: { "startup.value": { max_us: 1 } } }],
    ["excessive decimal precision", { protocol: 1, label: "bad", synthetic: true, metrics: { "startup.value": { max_regression_pct: 1.234 } } }],
  ])("rejects invalid thresholds: %s", (_name, value) => {
    expect(() => validateThresholds(value)).toThrow(BenchError);
  });
});
