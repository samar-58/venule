export const BENCH_PROTOCOL = 1;

export type TraceSource = "synthetic" | "simulator" | "device";
export type TracePlatform = "ios" | "android";
export type TraceBuildMode = "debug" | "release";

export interface TraceCapture {
  readonly platform: TracePlatform;
  readonly device: string;
  readonly os_version: string;
  readonly app: string;
  readonly build_mode: TraceBuildMode;
  readonly clock: string;
  readonly captured_at: string;
}

/* Timestamps are integer microseconds from one monotonic host clock */
export type TraceEvent =
  | { readonly kind: "launch" | "resume" | "suspend" | "input"; readonly at_us: number }
  | { readonly kind: "frame"; readonly at_us: number; readonly presented_us: number }
  | { readonly kind: "memory"; readonly at_us: number; readonly bytes: number };

export interface BenchTrace {
  readonly protocol: typeof BENCH_PROTOCOL;
  readonly source: TraceSource;
  readonly frame_budget_us: number;
  readonly capture?: TraceCapture;
  readonly events: readonly TraceEvent[];
}

export interface BenchInput {
  readonly trace?: BenchTrace | undefined;
  readonly artifactBytes?: number | undefined;
}

export interface Distribution {
  readonly samples: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

export interface Unavailable {
  readonly status: "unavailable";
  readonly reason: string;
}

type Measured<Unit extends string, Values> = { readonly status: "measured"; readonly unit: Unit } & Readonly<Values>;

export interface BenchMetrics {
  readonly startup: Measured<"us", { value: number }> | Unavailable;
  readonly frame_timing: Measured<"us", Distribution & { budget: number; over_budget: number }> | Unavailable;
  readonly input_latency: Measured<"us", Distribution & { unpresented: number }> | Unavailable;
  readonly memory: Measured<"bytes", { samples: number; peak: number; last: number }> | Unavailable;
  readonly binary_size: Measured<"bytes", { value: number }> | Unavailable;
}

export interface BenchReport {
  readonly protocol: typeof BENCH_PROTOCOL;
  readonly source: TraceSource | null;
  readonly complete: boolean;
  readonly capture?: TraceCapture;
  readonly metrics: BenchMetrics;
}

export const BENCH_METRIC_KEYS = [
  "startup.value",
  "frame_timing.p50",
  "frame_timing.p95",
  "frame_timing.p99",
  "frame_timing.max",
  "frame_timing.over_budget",
  "input_latency.p50",
  "input_latency.p95",
  "input_latency.p99",
  "input_latency.max",
  "input_latency.unpresented",
  "memory.peak",
  "memory.last",
  "binary_size.value",
] as const;

export type BenchMetricKey = (typeof BENCH_METRIC_KEYS)[number];
export type MetricUnit = "us" | "bytes" | "frames" | "inputs";

export type MetricComparison =
  | {
      readonly status: "compared";
      readonly unit: MetricUnit;
      readonly baseline: number;
      readonly current: number;
      readonly delta: number;
      readonly delta_pct: number | null;
      readonly direction: "improved" | "unchanged" | "regressed";
    }
  | {
      readonly status: "unavailable";
      readonly unit: MetricUnit;
      readonly baseline: number | null;
      readonly current: number | null;
      readonly reason: "baseline_unavailable" | "current_unavailable" | "both_unavailable";
    };

export interface BenchComparison {
  readonly protocol: typeof BENCH_PROTOCOL;
  readonly baseline_source: TraceSource | null;
  readonly current_source: TraceSource | null;
  readonly source_match: boolean;
  readonly frame_budget_match: boolean | null;
  readonly comparable: boolean;
  readonly incompatibilities: readonly string[];
  readonly metrics: Readonly<Record<BenchMetricKey, MetricComparison>>;
  readonly regressed: readonly BenchMetricKey[];
  readonly improved: readonly BenchMetricKey[];
}

export interface MetricBudget {
  readonly max?: number;
  readonly max_regression_pct?: number;
  readonly max_regression_delta?: number;
}

export interface BenchThresholds {
  readonly protocol: typeof BENCH_PROTOCOL;
  readonly label: string;
  readonly synthetic: boolean;
  readonly allowed_sources: readonly TraceSource[];
  readonly require_complete: boolean;
  readonly require_capture_metadata: boolean;
  readonly allowed_platforms?: readonly TracePlatform[];
  readonly required_build_mode?: TraceBuildMode;
  readonly require_comparable_baseline: boolean;
  readonly metrics: Readonly<Partial<Record<BenchMetricKey, MetricBudget>>>;
}

export interface BenchCheckFailure {
  readonly scope: "policy" | "threshold" | "regression";
  readonly rule: string;
  readonly metric?: BenchMetricKey;
  readonly message: string;
  readonly actual?: number | string | null;
  readonly limit?: number | string;
  readonly baseline?: number | null;
  readonly delta?: number | null;
  readonly delta_pct?: number | null;
}

export interface BenchEvaluation {
  readonly protocol: typeof BENCH_PROTOCOL;
  readonly label: string;
  readonly synthetic: boolean;
  readonly passed: boolean;
  readonly checks_total: number;
  readonly checks_passed: number;
  readonly checks_failed: number;
  readonly failures: readonly BenchCheckFailure[];
}

export interface EvaluateBenchInput {
  readonly report: BenchReport;
  readonly thresholds: BenchThresholds;
  readonly baseline?: BenchReport | undefined;
  readonly comparison?: BenchComparison | undefined;
}

export class BenchError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BenchError";
    this.code = code;
  }
}

const TRACE_SOURCES = new Set<TraceSource>(["synthetic", "simulator", "device"]);
const TRACE_PLATFORMS = new Set<TracePlatform>(["ios", "android"]);
const TRACE_BUILD_MODES = new Set<TraceBuildMode>(["debug", "release"]);
const METRIC_KEY_SET = new Set<string>(BENCH_METRIC_KEYS);
const BUDGET_FIELD_SET = new Set<string>(["max", "max_regression_pct", "max_regression_delta"]);
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const THRESHOLD_FIELD_SET = new Set([
  "protocol", "label", "synthetic", "allowed_sources", "require_complete",
  "require_capture_metadata", "allowed_platforms", "required_build_mode",
  "require_comparable_baseline", "metrics",
]);

const METRIC_UNITS: Readonly<Record<BenchMetricKey, MetricUnit>> = {
  "startup.value": "us",
  "frame_timing.p50": "us",
  "frame_timing.p95": "us",
  "frame_timing.p99": "us",
  "frame_timing.max": "us",
  "frame_timing.over_budget": "frames",
  "input_latency.p50": "us",
  "input_latency.p95": "us",
  "input_latency.p99": "us",
  "input_latency.max": "us",
  "input_latency.unpresented": "inputs",
  "memory.peak": "bytes",
  "memory.last": "bytes",
  "binary_size.value": "bytes",
};

function fail(code: string, message: string): never {
  throw new BenchError(code, message);
}

function invalidTrace(message: string): never {
  return fail("E_BENCH_TRACE", message);
}

function record(value: unknown, label: string, code = "E_BENCH_TRACE"): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail(code, `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, label: string, minimum = 0, code = "E_BENCH_TRACE"): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    return fail(code, `${label} must be an integer of at least ${minimum}`);
  }
  return value;
}

function nonEmptyString(value: unknown, label: string, code: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return fail(code, `${label} must be a non-empty string`);
  }
  return value.trim();
}

function booleanField(value: unknown, label: string, code: string): boolean {
  if (typeof value !== "boolean") {
    return fail(code, `${label} must be a boolean`);
  }
  return value;
}

function isTraceSource(value: unknown): value is TraceSource {
  return typeof value === "string" && TRACE_SOURCES.has(value as TraceSource);
}

function isTracePlatform(value: unknown): value is TracePlatform {
  return typeof value === "string" && TRACE_PLATFORMS.has(value as TracePlatform);
}

function isTraceBuildMode(value: unknown): value is TraceBuildMode {
  return typeof value === "string" && TRACE_BUILD_MODES.has(value as TraceBuildMode);
}

function validateIsoUtcTimestamp(value: unknown, label: string, code: string): string {
  if (typeof value !== "string" || !ISO_UTC_PATTERN.test(value)) {
    return fail(code, `${label} must be an ISO-8601 UTC timestamp`);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed) || !new Date(parsed).toISOString().startsWith(value.slice(0, 19))) {
    return fail(code, `${label} is not a valid UTC calendar timestamp`);
  }
  return value;
}

function validateCapture(value: unknown, label: string, code: string): TraceCapture {
  const capture = record(value, label, code);
  const platform = capture.platform;
  if (!isTracePlatform(platform)) {
    return fail(code, `${label}.platform must be ios or android`);
  }
  const buildMode = capture.build_mode;
  if (!isTraceBuildMode(buildMode)) {
    return fail(code, `${label}.build_mode must be debug or release`);
  }
  return {
    platform,
    device: nonEmptyString(capture.device, `${label}.device`, code),
    os_version: nonEmptyString(capture.os_version, `${label}.os_version`, code),
    app: nonEmptyString(capture.app, `${label}.app`, code),
    build_mode: buildMode,
    clock: nonEmptyString(capture.clock, `${label}.clock`, code),
    captured_at: validateIsoUtcTimestamp(capture.captured_at, `${label}.captured_at`, code),
  };
}

function parseEvent(value: unknown, label: string): TraceEvent {
  const event = record(value, label);
  const at_us = integer(event.at_us, `${label}.at_us`);
  switch (event.kind) {
    case "launch":
    case "resume":
    case "suspend":
    case "input":
      return { kind: event.kind, at_us };
    case "frame":
      return { kind: "frame", at_us, presented_us: integer(event.presented_us, `${label}.presented_us`, at_us) };
    case "memory":
      return { kind: "memory", at_us, bytes: integer(event.bytes, `${label}.bytes`, 1) };
    default:
      return invalidTrace(`${label} has an unknown kind: ${String(event.kind)}`);
  }
}

function validateEventOrder(events: readonly TraceEvent[]): void {
  if (events[0]?.kind !== "launch") invalidTrace("events must start with a launch");

  let resumed = false;
  let previousAt = 0;
  let previousPresented = 0;
  for (const [index, event] of events.entries()) {
    const label = `events[${index}]`;
    if (event.at_us < previousAt) invalidTrace(`${label} is out of order`);
    previousAt = event.at_us;

    if (event.kind === "launch" && index > 0) invalidTrace(`${label} is a second launch`);
    if (event.kind === "resume" && resumed) invalidTrace(`${label} is a resume while already resumed`);
    if (event.kind === "suspend" && !resumed) invalidTrace(`${label} is a suspend outside a resumed host`);
    if ((event.kind === "frame" || event.kind === "input") && !resumed) {
      invalidTrace(`${label} is a ${event.kind} outside a resumed host`);
    }
    if (event.kind === "frame") {
      if (event.presented_us < previousPresented) invalidTrace(`${label} is presented out of order`);
      previousPresented = event.presented_us;
    }
    if (event.kind === "resume") resumed = true;
    if (event.kind === "suspend") resumed = false;
  }
}

export function validateTrace(value: unknown): BenchTrace {
  const trace = record(value, "trace");
  if (trace.protocol !== BENCH_PROTOCOL) invalidTrace(`trace.protocol must be ${BENCH_PROTOCOL}`);
  const source = trace.source;
  if (!isTraceSource(source)) {
    return invalidTrace("trace.source must be synthetic, simulator, or device");
  }
  if (!Array.isArray(trace.events)) return invalidTrace("trace.events must be an array");

  const frame_budget_us = integer(trace.frame_budget_us, "trace.frame_budget_us", 1);
  let capture: TraceCapture | undefined;
  if (trace.capture !== undefined) {
    if (source === "synthetic") {
      invalidTrace("synthetic traces cannot include device capture metadata");
    }
    capture = validateCapture(trace.capture, "trace.capture", "E_BENCH_TRACE");
  }
  const events = trace.events.map((event: unknown, index) => parseEvent(event, `events[${index}]`));
  validateEventOrder(events);
  return capture === undefined
    ? { protocol: BENCH_PROTOCOL, source, frame_budget_us, events }
    : { protocol: BENCH_PROTOCOL, source, frame_budget_us, capture, events };
}

/* Nearest-rank percentiles always return an observed integer sample */
function distribution(samples: readonly number[]): Distribution {
  const sorted = [...samples].sort((left, right) => left - right);
  const percentile = (rank: number): number => sorted[Math.ceil((rank * sorted.length) / 100) - 1]!;
  return {
    samples: sorted.length,
    p50: percentile(50),
    p95: percentile(95),
    p99: percentile(99),
    max: percentile(100),
  };
}

function unavailable(reason: string): Unavailable {
  return { status: "unavailable", reason };
}

function traceMetrics(trace: BenchTrace | undefined): Omit<BenchMetrics, "binary_size"> {
  if (trace === undefined) {
    const missing = unavailable("no_trace");
    return { startup: missing, frame_timing: missing, input_latency: missing, memory: missing };
  }

  let launchedAt = 0;
  let firstPresented: number | undefined;
  let waitingInputs: number[] = [];
  let unpresented = 0;
  const frames: number[] = [];
  const latencies: number[] = [];
  const memory: number[] = [];

  for (const event of trace.events) {
    switch (event.kind) {
      case "launch":
        launchedAt = event.at_us;
        break;
      case "input":
        waitingInputs.push(event.at_us);
        break;
      case "frame":
        firstPresented ??= event.presented_us;
        frames.push(event.presented_us - event.at_us);
        for (const inputAt of waitingInputs) latencies.push(event.presented_us - inputAt);
        waitingInputs = [];
        break;
      case "suspend":
        /* Time spent suspended is not input latency */
        unpresented += waitingInputs.length;
        waitingInputs = [];
        break;
      case "memory":
        memory.push(event.bytes);
        break;
    }
  }
  unpresented += waitingInputs.length;

  return {
    startup:
      firstPresented === undefined
        ? unavailable("no_frames")
        : { status: "measured", unit: "us", value: firstPresented - launchedAt },
    frame_timing:
      frames.length === 0
        ? unavailable("no_frames")
        : {
            status: "measured",
            unit: "us",
            ...distribution(frames),
            budget: trace.frame_budget_us,
            over_budget: frames.filter((duration) => duration > trace.frame_budget_us).length,
          },
    input_latency:
      latencies.length === 0
        ? unavailable(unpresented === 0 ? "no_inputs" : "no_presented_inputs")
        : { status: "measured", unit: "us", ...distribution(latencies), unpresented },
    memory:
      memory.length === 0
        ? unavailable("no_memory_samples")
        : {
            status: "measured",
            unit: "bytes",
            samples: memory.length,
            peak: memory.reduce((peak, bytes) => Math.max(peak, bytes)),
            last: memory[memory.length - 1]!,
          },
  };
}

export function benchmark(input: BenchInput): BenchReport {
  const metrics: BenchMetrics = {
    ...traceMetrics(input.trace),
    binary_size:
      input.artifactBytes === undefined
        ? unavailable("no_artifact")
        : { status: "measured", unit: "bytes", value: input.artifactBytes },
  };
  const base: BenchReport = {
    protocol: BENCH_PROTOCOL,
    source: input.trace?.source ?? null,
    complete: Object.values(metrics).every((metric) => metric.status === "measured"),
    metrics,
  };
  return input.trace?.capture === undefined ? base : { ...base, capture: input.trace.capture };
}

function validateUnavailable(metric: Record<string, unknown>, label: string, code: string): Unavailable {
  return {
    status: "unavailable",
    reason: nonEmptyString(metric.reason, `${label}.reason`, code),
  };
}

function validateDistribution(metric: Record<string, unknown>, label: string, code: string): Distribution {
  const samples = integer(metric.samples, `${label}.samples`, 1, code);
  const p50 = integer(metric.p50, `${label}.p50`, 0, code);
  const p95 = integer(metric.p95, `${label}.p95`, p50, code);
  const p99 = integer(metric.p99, `${label}.p99`, p95, code);
  const max = integer(metric.max, `${label}.max`, p99, code);
  return { samples, p50, p95, p99, max };
}

function validateStartupMetric(value: unknown, code: string): BenchMetrics["startup"] {
  const metric = record(value, "baseline.metrics.startup", code);
  if (metric.status === "unavailable") return validateUnavailable(metric, "baseline.metrics.startup", code);
  if (metric.status !== "measured" || metric.unit !== "us") {
    return fail(code, "baseline.metrics.startup must be measured in us or unavailable");
  }
  return { status: "measured", unit: "us", value: integer(metric.value, "baseline.metrics.startup.value", 0, code) };
}

function validateFrameTimingMetric(value: unknown, code: string): BenchMetrics["frame_timing"] {
  const metric = record(value, "baseline.metrics.frame_timing", code);
  if (metric.status === "unavailable") return validateUnavailable(metric, "baseline.metrics.frame_timing", code);
  if (metric.status !== "measured" || metric.unit !== "us") {
    return fail(code, "baseline.metrics.frame_timing must be measured in us or unavailable");
  }
  const dist = validateDistribution(metric, "baseline.metrics.frame_timing", code);
  const budget = integer(metric.budget, "baseline.metrics.frame_timing.budget", 1, code);
  const over_budget = integer(metric.over_budget, "baseline.metrics.frame_timing.over_budget", 0, code);
  if (over_budget > dist.samples) {
    return fail(code, "baseline.metrics.frame_timing.over_budget cannot exceed samples");
  }
  return { status: "measured", unit: "us", ...dist, budget, over_budget };
}

function validateInputLatencyMetric(value: unknown, code: string): BenchMetrics["input_latency"] {
  const metric = record(value, "baseline.metrics.input_latency", code);
  if (metric.status === "unavailable") return validateUnavailable(metric, "baseline.metrics.input_latency", code);
  if (metric.status !== "measured" || metric.unit !== "us") {
    return fail(code, "baseline.metrics.input_latency must be measured in us or unavailable");
  }
  const dist = validateDistribution(metric, "baseline.metrics.input_latency", code);
  const unpresented = integer(metric.unpresented, "baseline.metrics.input_latency.unpresented", 0, code);
  return { status: "measured", unit: "us", ...dist, unpresented };
}

function validateMemoryMetric(value: unknown, code: string): BenchMetrics["memory"] {
  const metric = record(value, "baseline.metrics.memory", code);
  if (metric.status === "unavailable") return validateUnavailable(metric, "baseline.metrics.memory", code);
  if (metric.status !== "measured" || metric.unit !== "bytes") {
    return fail(code, "baseline.metrics.memory must be measured in bytes or unavailable");
  }
  const samples = integer(metric.samples, "baseline.metrics.memory.samples", 1, code);
  const peak = integer(metric.peak, "baseline.metrics.memory.peak", 1, code);
  const last = integer(metric.last, "baseline.metrics.memory.last", 1, code);
  if (last > peak) {
    return fail(code, "baseline.metrics.memory.last cannot exceed peak");
  }
  return { status: "measured", unit: "bytes", samples, peak, last };
}

function validateBinarySizeMetric(value: unknown, code: string): BenchMetrics["binary_size"] {
  const metric = record(value, "baseline.metrics.binary_size", code);
  if (metric.status === "unavailable") return validateUnavailable(metric, "baseline.metrics.binary_size", code);
  if (metric.status !== "measured" || metric.unit !== "bytes") {
    return fail(code, "baseline.metrics.binary_size must be measured in bytes or unavailable");
  }
  return {
    status: "measured",
    unit: "bytes",
    value: integer(metric.value, "baseline.metrics.binary_size.value", 0, code),
  };
}

export function validateReport(value: unknown): BenchReport {
  const code = "E_BENCH_BASELINE";
  const raw = record(value, "baseline", code);
  if (raw.ok === false) {
    return fail(code, "baseline report indicates a failed benchmark run");
  }
  if (raw.protocol !== BENCH_PROTOCOL) {
    return fail(code, `baseline.protocol must be ${BENCH_PROTOCOL}`);
  }
  const source = raw.source;
  if (source !== null && !isTraceSource(source)) {
    return fail(code, "baseline.source must be synthetic, simulator, device, or null");
  }
  const complete = booleanField(raw.complete, "baseline.complete", code);
  let capture: TraceCapture | undefined;
  if (raw.capture !== undefined) {
    if (source === null || source === "synthetic") {
      return fail(code, "baseline without a simulator/device source cannot include capture metadata");
    }
    capture = validateCapture(raw.capture, "baseline.capture", code);
  }
  const metricsObj = record(raw.metrics, "baseline.metrics", code);
  const metrics: BenchMetrics = {
    startup: validateStartupMetric(metricsObj.startup, code),
    frame_timing: validateFrameTimingMetric(metricsObj.frame_timing, code),
    input_latency: validateInputLatencyMetric(metricsObj.input_latency, code),
    memory: validateMemoryMetric(metricsObj.memory, code),
    binary_size: validateBinarySizeMetric(metricsObj.binary_size, code),
  };
  if (
    source === null &&
    (metrics.startup.status === "measured" ||
      metrics.frame_timing.status === "measured" ||
      metrics.input_latency.status === "measured" ||
      metrics.memory.status === "measured")
  ) {
    return fail(code, "baseline with null source cannot contain measured trace metrics");
  }
  const computedComplete = Object.values(metrics).every((metric) => metric.status === "measured");
  if (complete !== computedComplete) {
    return fail(code, `baseline.complete (${complete}) does not match measured metrics (${computedComplete})`);
  }
  return capture === undefined
    ? { protocol: BENCH_PROTOCOL, source, complete, metrics }
    : { protocol: BENCH_PROTOCOL, source, complete, capture, metrics };
}

function validatePercent(value: unknown, label: string, code: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10000) {
    return fail(code, `${label} must be a finite number between 0 and 10000`);
  }
  const scaled = value * 100;
  if (Math.abs(scaled - Math.round(scaled)) > 1e-9) {
    return fail(code, `${label} supports at most 2 decimal places`);
  }
  return Math.round(scaled) / 100;
}

function validateMetricBudget(value: unknown, label: string, code: string): MetricBudget {
  const budget = record(value, label, code);
  for (const key of Object.keys(budget)) {
    if (!BUDGET_FIELD_SET.has(key)) {
      return fail(code, `${label} contains an unknown field: ${key}`);
    }
  }
  const max = budget.max === undefined ? undefined : integer(budget.max, `${label}.max`, 0, code);
  const max_regression_pct =
    budget.max_regression_pct === undefined
      ? undefined
      : validatePercent(budget.max_regression_pct, `${label}.max_regression_pct`, code);
  const max_regression_delta =
    budget.max_regression_delta === undefined
      ? undefined
      : integer(budget.max_regression_delta, `${label}.max_regression_delta`, 0, code);

  if (max === undefined && max_regression_pct === undefined && max_regression_delta === undefined) {
    return fail(code, `${label} must specify at least one of max, max_regression_pct, or max_regression_delta`);
  }

  return {
    ...(max === undefined ? {} : { max }),
    ...(max_regression_pct === undefined ? {} : { max_regression_pct }),
    ...(max_regression_delta === undefined ? {} : { max_regression_delta }),
  };
}

export function validateThresholds(value: unknown): BenchThresholds {
  const code = "E_BENCH_THRESHOLDS";
  const raw = record(value, "thresholds", code);
  for (const key of Object.keys(raw)) {
    if (!THRESHOLD_FIELD_SET.has(key)) return fail(code, `thresholds contains an unknown field: ${key}`);
  }
  if (raw.protocol !== BENCH_PROTOCOL) {
    return fail(code, `thresholds.protocol must be ${BENCH_PROTOCOL}`);
  }
  const label = nonEmptyString(raw.label, "thresholds.label", code);
  const synthetic = booleanField(raw.synthetic, "thresholds.synthetic", code);

  let allowed_sources: TraceSource[];
  if (raw.allowed_sources === undefined) {
    allowed_sources = synthetic ? ["synthetic"] : ["simulator", "device"];
  } else {
    if (!Array.isArray(raw.allowed_sources) || raw.allowed_sources.length === 0) {
      return fail(code, "thresholds.allowed_sources must be a non-empty array");
    }
    const seen = new Set<TraceSource>();
    allowed_sources = [];
    for (const entry of raw.allowed_sources) {
      if (!isTraceSource(entry)) {
        return fail(code, `thresholds.allowed_sources contains an invalid source: ${String(entry)}`);
      }
      if (seen.has(entry)) {
        return fail(code, `thresholds.allowed_sources contains duplicate source: ${entry}`);
      }
      seen.add(entry);
      allowed_sources.push(entry);
    }
  }

  if (synthetic && allowed_sources.some((source) => source !== "synthetic")) {
    return fail(code, "synthetic threshold policies may only allow synthetic sources");
  }
  if (!synthetic && allowed_sources.includes("synthetic")) {
    return fail(code, "non-synthetic threshold policies cannot allow synthetic sources");
  }

  const require_complete =
    raw.require_complete === undefined ? false : booleanField(raw.require_complete, "thresholds.require_complete", code);
  const require_capture_metadata =
    raw.require_capture_metadata === undefined
      ? false
      : booleanField(raw.require_capture_metadata, "thresholds.require_capture_metadata", code);
  if (synthetic && require_capture_metadata) {
    return fail(code, "synthetic threshold policies cannot require device capture metadata");
  }

  let allowed_platforms: TracePlatform[] | undefined;
  if (raw.allowed_platforms !== undefined) {
    if (synthetic) {
      return fail(code, "synthetic threshold policies cannot restrict device platforms");
    }
    if (!Array.isArray(raw.allowed_platforms) || raw.allowed_platforms.length === 0) {
      return fail(code, "thresholds.allowed_platforms must be a non-empty array");
    }
    const seen = new Set<TracePlatform>();
    allowed_platforms = [];
    for (const entry of raw.allowed_platforms) {
      if (!isTracePlatform(entry)) {
        return fail(code, `thresholds.allowed_platforms contains an invalid platform: ${String(entry)}`);
      }
      if (seen.has(entry)) {
        return fail(code, `thresholds.allowed_platforms contains duplicate platform: ${entry}`);
      }
      seen.add(entry);
      allowed_platforms.push(entry);
    }
  }

  let required_build_mode: TraceBuildMode | undefined;
  if (raw.required_build_mode !== undefined) {
    if (synthetic) {
      return fail(code, "synthetic threshold policies cannot require a device build mode");
    }
    if (!isTraceBuildMode(raw.required_build_mode)) {
      return fail(code, "thresholds.required_build_mode must be debug or release");
    }
    required_build_mode = raw.required_build_mode;
  }

  const require_comparable_baseline =
    raw.require_comparable_baseline === undefined
      ? true
      : booleanField(raw.require_comparable_baseline, "thresholds.require_comparable_baseline", code);

  const metricsObj = record(raw.metrics, "thresholds.metrics", code);
  const metricKeys = Object.keys(metricsObj);
  if (metricKeys.length === 0) {
    return fail(code, "thresholds.metrics must configure at least one metric budget");
  }
  const metrics: Partial<Record<BenchMetricKey, MetricBudget>> = {};
  for (const key of metricKeys) {
    if (!METRIC_KEY_SET.has(key)) {
      return fail(code, `thresholds.metrics contains an unknown metric key: ${key}`);
    }
    const typedKey = key as BenchMetricKey;
    metrics[typedKey] = validateMetricBudget(metricsObj[key], `thresholds.metrics["${key}"]`, code);
  }

  return {
    protocol: BENCH_PROTOCOL,
    label,
    synthetic,
    allowed_sources,
    require_complete,
    require_capture_metadata,
    ...(allowed_platforms === undefined ? {} : { allowed_platforms }),
    ...(required_build_mode === undefined ? {} : { required_build_mode }),
    require_comparable_baseline,
    metrics,
  };
}

export function extractMetricValue(report: BenchReport, key: BenchMetricKey): number | null {
  switch (key) {
    case "startup.value":
      return report.metrics.startup.status === "measured" ? report.metrics.startup.value : null;
    case "frame_timing.p50":
      return report.metrics.frame_timing.status === "measured" ? report.metrics.frame_timing.p50 : null;
    case "frame_timing.p95":
      return report.metrics.frame_timing.status === "measured" ? report.metrics.frame_timing.p95 : null;
    case "frame_timing.p99":
      return report.metrics.frame_timing.status === "measured" ? report.metrics.frame_timing.p99 : null;
    case "frame_timing.max":
      return report.metrics.frame_timing.status === "measured" ? report.metrics.frame_timing.max : null;
    case "frame_timing.over_budget":
      return report.metrics.frame_timing.status === "measured" ? report.metrics.frame_timing.over_budget : null;
    case "input_latency.p50":
      return report.metrics.input_latency.status === "measured" ? report.metrics.input_latency.p50 : null;
    case "input_latency.p95":
      return report.metrics.input_latency.status === "measured" ? report.metrics.input_latency.p95 : null;
    case "input_latency.p99":
      return report.metrics.input_latency.status === "measured" ? report.metrics.input_latency.p99 : null;
    case "input_latency.max":
      return report.metrics.input_latency.status === "measured" ? report.metrics.input_latency.max : null;
    case "input_latency.unpresented":
      return report.metrics.input_latency.status === "measured" ? report.metrics.input_latency.unpresented : null;
    case "memory.peak":
      return report.metrics.memory.status === "measured" ? report.metrics.memory.peak : null;
    case "memory.last":
      return report.metrics.memory.status === "measured" ? report.metrics.memory.last : null;
    case "binary_size.value":
      return report.metrics.binary_size.status === "measured" ? report.metrics.binary_size.value : null;
  }
}

export function compareReports(baseline: BenchReport, current: BenchReport): BenchComparison {
  const source_match = baseline.source === current.source;
  const frame_budget_match =
    baseline.metrics.frame_timing.status === "measured" && current.metrics.frame_timing.status === "measured"
      ? baseline.metrics.frame_timing.budget === current.metrics.frame_timing.budget
      : null;

  const incompatibilities: string[] = [];
  if (!source_match) incompatibilities.push("source_mismatch");
  if (frame_budget_match === false) incompatibilities.push("frame_budget_mismatch");
  if (baseline.capture !== undefined && current.capture !== undefined) {
    if (baseline.capture.platform !== current.capture.platform) incompatibilities.push("platform_mismatch");
    if (baseline.capture.device !== current.capture.device) incompatibilities.push("device_mismatch");
    if (baseline.capture.os_version !== current.capture.os_version) incompatibilities.push("os_version_mismatch");
    if (baseline.capture.app !== current.capture.app) incompatibilities.push("app_mismatch");
    if (baseline.capture.build_mode !== current.capture.build_mode) incompatibilities.push("build_mode_mismatch");
    if (baseline.capture.clock !== current.capture.clock) incompatibilities.push("clock_mismatch");
  } else if ((baseline.capture === undefined) !== (current.capture === undefined)) {
    incompatibilities.push("capture_metadata_mismatch");
  }

  const metrics = {} as Record<BenchMetricKey, MetricComparison>;
  const regressed: BenchMetricKey[] = [];
  const improved: BenchMetricKey[] = [];

  for (const key of BENCH_METRIC_KEYS) {
    const unit = METRIC_UNITS[key];
    const baselineValue = extractMetricValue(baseline, key);
    const currentValue = extractMetricValue(current, key);

    if (baselineValue === null || currentValue === null) {
      const reason =
        baselineValue === null && currentValue === null
          ? "both_unavailable"
          : baselineValue === null
            ? "baseline_unavailable"
            : "current_unavailable";
      metrics[key] = { status: "unavailable", unit, baseline: baselineValue, current: currentValue, reason };
      if (reason === "current_unavailable") regressed.push(key);
      continue;
    }

    const delta = currentValue - baselineValue;
    const delta_pct = baselineValue > 0 ? Math.round((delta * 10000) / baselineValue) / 100 || 0 : null;
    const direction = delta < 0 ? "improved" : delta > 0 ? "regressed" : "unchanged";
    if (direction === "regressed") regressed.push(key);
    if (direction === "improved") improved.push(key);
    metrics[key] = {
      status: "compared",
      unit,
      baseline: baselineValue,
      current: currentValue,
      delta,
      delta_pct,
      direction,
    };
  }

  return {
    protocol: BENCH_PROTOCOL,
    baseline_source: baseline.source,
    current_source: current.source,
    source_match,
    frame_budget_match,
    comparable: incompatibilities.length === 0,
    incompatibilities,
    metrics,
    regressed,
    improved,
  };
}

export function evaluateBench(input: EvaluateBenchInput): BenchEvaluation {
  const { report, thresholds } = input;
  const comparison =
    input.comparison ?? (input.baseline === undefined ? undefined : compareReports(input.baseline, report));

  let checksTotal = 0;
  let checksPassed = 0;
  const failures: BenchCheckFailure[] = [];

  const check = (passed: boolean, failure: BenchCheckFailure): void => {
    checksTotal += 1;
    if (passed) {
      checksPassed += 1;
      return;
    }
    failures.push(failure);
  };

  const artifactOnlyPolicy = report.source === null &&
    Object.keys(thresholds.metrics).every((key) => key === "binary_size.value") &&
    !thresholds.require_capture_metadata && thresholds.allowed_platforms === undefined && thresholds.required_build_mode === undefined;
  check(report.source === null ? artifactOnlyPolicy : thresholds.allowed_sources.includes(report.source), {
    scope: "policy",
    rule: "allowed_sources",
    message: `Report source ${String(report.source)} is not allowed by policy ${thresholds.label}`,
    actual: report.source,
    limit: thresholds.allowed_sources.join(", "),
  });

  if (thresholds.require_complete) {
    const missing = Object.entries(report.metrics)
      .filter(([, metric]) => metric.status === "unavailable")
      .map(([name]) => name);
    check(report.complete, {
      scope: "policy",
      rule: "require_complete",
      message: `Report is incomplete (missing: ${missing.join(", ")})`,
      actual: missing.join(", "),
      limit: "all_measured",
    });
  }

  if (thresholds.require_capture_metadata) {
    check(report.capture !== undefined, {
      scope: "policy",
      rule: "require_capture_metadata",
      message: "Trace capture metadata is required by policy",
      actual: null,
      limit: "present",
    });
  }

  if (thresholds.allowed_platforms !== undefined) {
    const platform = report.capture?.platform ?? null;
    check(platform !== null && thresholds.allowed_platforms.includes(platform), {
      scope: "policy",
      rule: "allowed_platforms",
      message: `Capture platform ${String(platform)} is not allowed by policy`,
      actual: platform,
      limit: thresholds.allowed_platforms.join(", "),
    });
  }

  if (thresholds.required_build_mode !== undefined) {
    const buildMode = report.capture?.build_mode ?? null;
    check(buildMode === thresholds.required_build_mode, {
      scope: "policy",
      rule: "required_build_mode",
      message: `Capture build mode ${String(buildMode)} does not match required ${thresholds.required_build_mode}`,
      actual: buildMode,
      limit: thresholds.required_build_mode,
    });
  }

  if (comparison !== undefined && thresholds.require_comparable_baseline) {
    check(comparison.comparable, {
      scope: "policy",
      rule: "comparable_baseline",
      message: `Baseline and current reports are not comparable (${comparison.incompatibilities.join(", ")})`,
      actual: comparison.incompatibilities.join(", "),
      limit: "comparable",
    });
  }

  for (const key of BENCH_METRIC_KEYS) {
    const budget = thresholds.metrics[key];
    if (budget === undefined) continue;

    const currentValue = extractMetricValue(report, key);

    if (budget.max !== undefined) {
      if (currentValue === null) {
        check(false, {
          scope: "threshold",
          rule: "max",
          metric: key,
          message: `Metric ${key} is unavailable and cannot satisfy max <= ${budget.max}`,
          actual: null,
          limit: budget.max,
        });
      } else {
        check(currentValue <= budget.max, {
          scope: "threshold",
          rule: "max",
          metric: key,
          message: `Metric ${key} (${currentValue}) exceeded max threshold (${budget.max})`,
          actual: currentValue,
          limit: budget.max,
        });
      }
    }

    if (budget.max_regression_pct !== undefined) {
      if (comparison === undefined) {
        check(false, {
          scope: "regression",
          rule: "max_regression_pct",
          metric: key,
          message: `Metric ${key} requires a baseline to evaluate max_regression_pct <= ${budget.max_regression_pct}%`,
          actual: currentValue,
          baseline: null,
          limit: budget.max_regression_pct,
        });
      } else {
        const compared = comparison.metrics[key];
        if (compared.status !== "compared") {
          check(false, {
            scope: "regression",
            rule: "max_regression_pct",
            metric: key,
            message: `Metric ${key} cannot be compared against baseline (${compared.reason})`,
            actual: compared.current,
            baseline: compared.baseline,
            limit: budget.max_regression_pct,
          });
        } else {
          const limitBps = BigInt(Math.round(budget.max_regression_pct * 100));
          const exceeded = compared.delta > 0 && BigInt(compared.delta) * 10000n > BigInt(compared.baseline) * limitBps;
          check(!exceeded, {
            scope: "regression",
            rule: "max_regression_pct",
            metric: key,
            message: `Metric ${key} regressed by +${compared.delta}${compared.delta_pct === null ? "" : ` (${compared.delta_pct}%)`} exceeding ${budget.max_regression_pct}% limit`,
            actual: compared.current,
            baseline: compared.baseline,
            delta: compared.delta,
            delta_pct: compared.delta_pct,
            limit: budget.max_regression_pct,
          });
        }
      }
    }

    if (budget.max_regression_delta !== undefined) {
      if (comparison === undefined) {
        check(false, {
          scope: "regression",
          rule: "max_regression_delta",
          metric: key,
          message: `Metric ${key} requires a baseline to evaluate max_regression_delta <= ${budget.max_regression_delta}`,
          actual: currentValue,
          baseline: null,
          limit: budget.max_regression_delta,
        });
      } else {
        const compared = comparison.metrics[key];
        if (compared.status !== "compared") {
          check(false, {
            scope: "regression",
            rule: "max_regression_delta",
            metric: key,
            message: `Metric ${key} cannot be compared against baseline (${compared.reason})`,
            actual: compared.current,
            baseline: compared.baseline,
            limit: budget.max_regression_delta,
          });
        } else {
          check(compared.delta <= budget.max_regression_delta, {
            scope: "regression",
            rule: "max_regression_delta",
            metric: key,
            message: `Metric ${key} regressed by +${compared.delta}, exceeding max_regression_delta (${budget.max_regression_delta})`,
            actual: compared.current,
            baseline: compared.baseline,
            delta: compared.delta,
            delta_pct: compared.delta_pct,
            limit: budget.max_regression_delta,
          });
        }
      }
    }
  }

  return {
    protocol: BENCH_PROTOCOL,
    label: thresholds.label,
    synthetic: thresholds.synthetic,
    passed: failures.length === 0,
    checks_total: checksTotal,
    checks_passed: checksPassed,
    checks_failed: failures.length,
    failures,
  };
}

export {
  VENULE_BENCH_EVENT_PREFIX,
  VENULE_BENCH_LAUNCH_NS_PREFIX,
  VENULE_BENCH_META_PREFIX,
  detectIngestFormat,
  ingestHostTrace,
  parseAndroidFramestatsTrace,
  parseAndroidMeminfoBytes,
  parseHostJsonlTrace,
  type HostTraceSource,
  type IngestFormat,
  type IngestTraceOptions,
  type IngestTraceResult,
  type TraceProvenanceInput,
} from "./ingest.ts";
