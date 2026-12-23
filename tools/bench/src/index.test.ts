import { describe, expect, test } from "bun:test";
import { BenchError, benchmark, validateTrace } from "./index.ts";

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
  ])("rejects %s", (_name, value) => {
    expect(() => validateTrace(value)).toThrow(BenchError);
  });
});
