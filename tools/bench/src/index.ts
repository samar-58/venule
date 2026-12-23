export const BENCH_PROTOCOL = 1;

export type TraceSource = "synthetic" | "simulator" | "device";

/* Timestamps are integer microseconds from one monotonic host clock */
export type TraceEvent =
  | { readonly kind: "launch" | "resume" | "suspend" | "input"; readonly at_us: number }
  | { readonly kind: "frame"; readonly at_us: number; readonly presented_us: number }
  | { readonly kind: "memory"; readonly at_us: number; readonly bytes: number };

export interface BenchTrace {
  readonly protocol: typeof BENCH_PROTOCOL;
  readonly source: TraceSource;
  readonly frame_budget_us: number;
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
  readonly metrics: BenchMetrics;
}

export class BenchError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BenchError";
    this.code = code;
  }
}

function invalidTrace(message: string): never {
  throw new BenchError("E_BENCH_TRACE", message);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalidTrace(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    return invalidTrace(`${label} must be an integer of at least ${minimum}`);
  }
  return value;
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
  if (source !== "synthetic" && source !== "simulator" && source !== "device") {
    return invalidTrace("trace.source must be synthetic, simulator, or device");
  }
  if (!Array.isArray(trace.events)) return invalidTrace("trace.events must be an array");

  const frame_budget_us = integer(trace.frame_budget_us, "trace.frame_budget_us", 1);
  const events = trace.events.map((event: unknown, index) => parseEvent(event, `events[${index}]`));
  validateEventOrder(events);
  return { protocol: BENCH_PROTOCOL, source, frame_budget_us, events };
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
  return {
    protocol: BENCH_PROTOCOL,
    source: input.trace?.source ?? null,
    complete: Object.values(metrics).every((metric) => metric.status === "measured"),
    metrics,
  };
}
