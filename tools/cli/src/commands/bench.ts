import { mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  BENCH_PROTOCOL,
  VENULE_BENCH_EVENT_PREFIX,
  VENULE_BENCH_META_PREFIX,
  BenchError,
  benchmark,
  compareReports,
  evaluateBench,
  ingestHostTrace,
  validateReport,
  validateThresholds,
  validateTrace,
  type BenchReport,
  type BenchThresholds,
  type BenchTrace,
  type HostTraceSource,
  type IngestFormat,
  type IngestTraceResult,
  type TraceBuildMode,
  type TracePlatform,
  type TraceProvenanceInput,
} from "../../../bench/src/index.ts";
import { captureHostTrace, type CaptureTargetInfo } from "../capture.ts";
import { isFile, readJson, readText, writeText } from "../sys.ts";

export interface BenchCommandContext {
  /** The app's folder, where paths people type start. */
  readonly home: string;
  /** The whole project. */
  readonly root: string;
  readonly toolRoot: string;
  readonly optionValue: (args: readonly string[], name: string, fallback: string) => string;
  readonly output: (value: unknown, json: boolean) => void;
}

export interface BenchReleaseCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

function benchPath(home: string, optionValue: BenchCommandContext["optionValue"], args: readonly string[], name: string): string | undefined {
  if (!args.includes(name)) return undefined;
  const value = optionValue(args, name, "");
  if (value.length === 0 || value.startsWith("--")) {
    throw new BenchError("E_BENCH_INPUT", `${name} requires a path`);
  }
  return value.startsWith("/") ? value : join(home, value);
}

async function loadTrace(path: string): Promise<BenchTrace> {
  let value: unknown;
  try {
    value = await readJson(path);
  } catch {
    throw new BenchError("E_BENCH_TRACE", `Trace is not readable JSON: ${path}`);
  }
  return validateTrace(value);
}

async function loadBaseline(path: string): Promise<BenchReport> {
  let value: unknown;
  try {
    value = await readJson(path);
  } catch {
    throw new BenchError("E_BENCH_BASELINE", `Baseline is not readable JSON: ${path}`);
  }
  return validateReport(value);
}

async function loadThresholds(path: string): Promise<BenchThresholds> {
  let value: unknown;
  try {
    value = await readJson(path);
  } catch {
    throw new BenchError("E_BENCH_THRESHOLDS", `Thresholds file is not readable JSON: ${path}`);
  }
  return validateThresholds(value);
}

async function artifactSize(path: string): Promise<number> {
  const artifact = await stat(path).catch(() => undefined);
  if (!artifact?.isFile()) {
    throw new BenchError("E_BENCH_ARTIFACT", `Artifact is not a file: ${path}`);
  }
  return artifact.size;
}

function benchOption(optionValue: BenchCommandContext["optionValue"], args: readonly string[], name: string): string | undefined {
  if (!args.includes(name)) return undefined;
  const value = optionValue(args, name, "");
  if (value.length === 0 || value.startsWith("--")) {
    throw new BenchError("E_BENCH_INPUT", `${name} requires a value`);
  }
  return value;
}

function benchPositiveIntOption(optionValue: BenchCommandContext["optionValue"], args: readonly string[], name: string): number | undefined {
  const raw = benchOption(optionValue, args, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new BenchError("E_BENCH_INPUT", `${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new BenchError("E_BENCH_INPUT", `${name} must be a positive integer`);
  }
  return value;
}

function benchNonNegativeBigIntOption(optionValue: BenchCommandContext["optionValue"], args: readonly string[], name: string): bigint | undefined {
  const raw = benchOption(optionValue, args, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new BenchError("E_BENCH_INPUT", `${name} must be a non-negative integer`);
  }
  return BigInt(raw);
}

function benchProvenanceOptions(optionValue: BenchCommandContext["optionValue"], args: readonly string[]): TraceProvenanceInput {
  const source = benchOption(optionValue, args, "--source") as HostTraceSource | undefined;
  const platform = benchOption(optionValue, args, "--platform") as TracePlatform | undefined;
  const device = benchOption(optionValue, args, "--device");
  const os_version = benchOption(optionValue, args, "--os-version");
  const app = benchOption(optionValue, args, "--app");
  const build_mode = benchOption(optionValue, args, "--build-mode") as TraceBuildMode | undefined;
  const clock = benchOption(optionValue, args, "--clock");
  const captured_at = benchOption(optionValue, args, "--captured-at");
  const frame_budget_us = benchPositiveIntOption(optionValue, args, "--frame-budget-us");
  return {
    ...(source === undefined ? {} : { source }),
    ...(platform === undefined ? {} : { platform }),
    ...(device === undefined ? {} : { device }),
    ...(os_version === undefined ? {} : { os_version }),
    ...(app === undefined ? {} : { app }),
    ...(build_mode === undefined ? {} : { build_mode }),
    ...(clock === undefined ? {} : { clock }),
    ...(captured_at === undefined ? {} : { captured_at }),
    ...(frame_budget_us === undefined ? {} : { frame_budget_us }),
  };
}

async function loadRawText(path: string, code: string, label: string): Promise<string> {
  if (!(await isFile(path))) {
    throw new BenchError(code, `${label} not found: ${path}`);
  }
  try {
    return await readText(path);
  } catch (error) {
    throw new BenchError(code, `${label} is not readable: ${path} (${error instanceof Error ? error.message : String(error)})`);
  }
}

export async function runBenchCommand(ctx: BenchCommandContext, args: readonly string[], json: boolean): Promise<number> {
  const { home, root, optionValue, output } = ctx;
  try {
    const tracePath = benchPath(home, optionValue, args, "--trace");
    const ingestPath = benchPath(home, optionValue, args, "--ingest");
    const capturePlatform = benchOption(optionValue, args, "--capture") as TracePlatform | undefined;
    const format = benchOption(optionValue, args, "--format") as IngestFormat | undefined;
    const target = benchOption(optionValue, args, "--target");
    const hostTracePath = benchOption(optionValue, args, "--host-trace-path");
    const logWindow = benchOption(optionValue, args, "--log-window");
    const launchAtNs = benchNonNegativeBigIntOption(optionValue, args, "--launch-at-ns");
    const meminfoPath = benchPath(home, optionValue, args, "--meminfo");
    const traceOutPath = benchPath(home, optionValue, args, "--trace-out");
    const artifactPath = benchPath(home, optionValue, args, "--artifact");
    const baselinePath = benchPath(home, optionValue, args, "--baseline");
    const thresholdsPath = benchPath(home, optionValue, args, "--thresholds");
    const outPath = benchPath(home, optionValue, args, "--out");
    const failOnRegression = args.includes("--fail-on-regression");
    const provenance = benchProvenanceOptions(optionValue, args);

    const traceInputs = [tracePath !== undefined, ingestPath !== undefined, capturePlatform !== undefined].filter(Boolean).length;
    if (traceInputs > 1) {
      throw new BenchError("E_BENCH_INPUT", "Specify only one of --trace, --ingest, or --capture");
    }
    if (traceInputs === 0 && artifactPath === undefined) {
      throw new BenchError("E_BENCH_INPUT", "Provide --trace, --ingest, --capture, --artifact, or a trace with --artifact");
    }

    const usingIngestOrCapture = ingestPath !== undefined || capturePlatform !== undefined;
    const hasProvenanceOptions = Object.keys(provenance).length > 0;
    if (!usingIngestOrCapture && (format !== undefined || hasProvenanceOptions || launchAtNs !== undefined || traceOutPath !== undefined)) {
      throw new BenchError(
        "E_BENCH_INPUT",
        "Ingestion provenance, --format, --launch-at-ns, and --trace-out require --ingest or --capture",
      );
    }
    if (capturePlatform === undefined && (target !== undefined || hostTracePath !== undefined || logWindow !== undefined)) {
      throw new BenchError("E_BENCH_INPUT", "--target, --host-trace-path, and --log-window require --capture");
    }
    if (logWindow !== undefined && capturePlatform !== "ios") {
      throw new BenchError("E_BENCH_INPUT", "--log-window is only supported with --capture ios");
    }
    if (meminfoPath !== undefined && ingestPath === undefined) {
      throw new BenchError("E_BENCH_INPUT", "--meminfo requires --ingest");
    }
    if (failOnRegression && baselinePath === undefined) {
      throw new BenchError("E_BENCH_INPUT", "--fail-on-regression requires --baseline");
    }

    let trace: BenchTrace | undefined;
    let ingestion: IngestTraceResult | undefined;
    let captureTarget: CaptureTargetInfo | undefined;

    if (tracePath !== undefined) {
      trace = await loadTrace(tracePath);
    } else if (ingestPath !== undefined) {
      const rawText = await loadRawText(ingestPath, "E_BENCH_INGEST", "Host trace input");
      const meminfoText =
        meminfoPath === undefined ? undefined : await loadRawText(meminfoPath, "E_BENCH_INGEST", "Meminfo input");
      ingestion = ingestHostTrace(rawText, {
        ...(format === undefined ? {} : { format }),
        ...(hasProvenanceOptions ? { provenance } : {}),
        ...(launchAtNs === undefined ? {} : { launchAtNs }),
        ...(meminfoText === undefined ? {} : { meminfoText }),
      });
      trace = ingestion.trace;
    } else if (capturePlatform !== undefined) {
      const captured = await captureHostTrace({
        root,
        platform: capturePlatform,
        ...(target === undefined ? {} : { target }),
        ...(format === undefined ? {} : { format }),
        ...(hostTracePath === undefined ? {} : { hostTracePath }),
        ...(logWindow === undefined ? {} : { logWindow }),
        ...(hasProvenanceOptions ? { provenance } : {}),
        ...(launchAtNs === undefined ? {} : { launchAtNs }),
      });
      ingestion = captured.ingestion;
      captureTarget = captured.target;
      trace = captured.ingestion.trace;
    }

    if (traceOutPath !== undefined && trace !== undefined) {
      if (ingestPath !== undefined && traceOutPath === ingestPath) {
        throw new BenchError("E_BENCH_OUTPUT", "--trace-out cannot overwrite --ingest");
      }
      if (baselinePath !== undefined && traceOutPath === baselinePath) {
        throw new BenchError("E_BENCH_OUTPUT", "--trace-out cannot overwrite --baseline");
      }
      if (outPath !== undefined && traceOutPath === outPath) {
        throw new BenchError("E_BENCH_OUTPUT", "--trace-out cannot be the same path as --out");
      }
      try {
        await mkdir(dirname(traceOutPath), { recursive: true });
        await writeText(traceOutPath, `${JSON.stringify(trace, null, 2)}\n`);
      } catch (error) {
        throw new BenchError(
          "E_BENCH_OUTPUT",
          `Normalized trace is not writable: ${traceOutPath} (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }

    const report = benchmark({
      trace,
      artifactBytes: artifactPath === undefined ? undefined : await artifactSize(artifactPath),
    });
    const baseline = baselinePath === undefined ? undefined : await loadBaseline(baselinePath);
    const thresholds = thresholdsPath === undefined ? undefined : await loadThresholds(thresholdsPath);

    const comparison = baseline === undefined ? undefined : compareReports(baseline, report);
    const evaluation =
      thresholds === undefined ? undefined : evaluateBench({ report, thresholds, baseline, comparison });

    const thresholdFailed = evaluation !== undefined && !evaluation.passed;
    const regressionFailed =
      failOnRegression && comparison !== undefined && (!comparison.comparable || comparison.regressed.length > 0);
    const failed = thresholdFailed || regressionFailed;

    if (outPath !== undefined) {
      if (baselinePath !== undefined && outPath === baselinePath && (failOnRegression || thresholds !== undefined)) {
        throw new BenchError("E_BENCH_OUTPUT", "--out cannot overwrite --baseline while a gate is active");
      }
      try {
        await mkdir(dirname(outPath), { recursive: true });
        await writeText(outPath, `${JSON.stringify(report, null, 2)}\n`);
      } catch (error) {
        throw new BenchError("E_BENCH_OUTPUT", `Benchmark report is not writable: ${outPath} (${error instanceof Error ? error.message : String(error)})`);
      }
    }

    const payload = {
      ok: !failed,
      command: "bench",
      ...(failed ? { code: thresholdFailed ? "E_BENCH_GATE_FAILED" : "E_BENCH_REGRESSION" } : {}),
      ...report,
      ...(ingestion === undefined
        ? {}
        : {
            ingestion: {
              format: ingestion.format,
              events_ingested: ingestion.events_ingested,
              lines_scanned: ingestion.lines_scanned,
              warnings: ingestion.warnings,
              ...(traceOutPath === undefined ? {} : { trace_output: traceOutPath }),
            },
          }),
      ...(captureTarget === undefined ? {} : { capture_target: captureTarget }),
      ...(outPath === undefined ? {} : { output: outPath }),
      ...(comparison === undefined ? {} : { comparison }),
      ...(evaluation === undefined ? {} : { evaluation }),
    };

    output(payload, json);
    return failed ? 1 : 0;
  } catch (error) {
    if (!(error instanceof BenchError)) throw error;
    const failure = { ok: false, command: "bench", code: error.code, message: error.message };
    if (json) output(failure, true);
    else console.error(`error[${error.code}]: ${error.message}`);
    return 2;
  }
}

export async function verifyBenchHarness(toolRoot: string): Promise<BenchReleaseCheck> {
  try {
    const trace = await loadTrace(join(toolRoot, "tools/bench/fixtures/counter.trace.json"));
    const baseline = await loadBaseline(join(toolRoot, "tools/bench/fixtures/counter.baseline.synthetic.json"));
    const thresholds = await loadThresholds(join(toolRoot, "tools/bench/fixtures/counter.thresholds.synthetic.json"));

    const firstReport = benchmark({ trace });
    const secondReport = benchmark({ trace });
    const firstComparison = compareReports(baseline, firstReport);
    const secondComparison = compareReports(baseline, secondReport);
    const firstEvaluation = evaluateBench({ report: firstReport, thresholds, baseline, comparison: firstComparison });
    const secondEvaluation = evaluateBench({ report: secondReport, thresholds, baseline, comparison: secondComparison });

    const deviceGuard = validateThresholds({
      protocol: BENCH_PROTOCOL,
      label: "device-release-guard",
      synthetic: false,
      allowed_sources: ["device"],
      require_complete: true,
      require_capture_metadata: true,
      metrics: { "startup.value": { max: 100000 } },
    });
    const guardEvaluation = evaluateBench({ report: firstReport, thresholds: deviceGuard });

    let syntheticIngestRejected = false;
    try {
      ingestHostTrace(
        [
          `${VENULE_BENCH_META_PREFIX} ${JSON.stringify({
            protocol: BENCH_PROTOCOL,
            source: "synthetic",
            frame_budget_us: 16667,
            capture: {
              platform: "ios",
              device: "Synthetic",
              os_version: "18.0",
              app: "venule-counter",
              build_mode: "debug",
              clock: "clock_uptime_raw",
              captured_at: "2026-12-23T00:00:00Z",
            },
          })}`,
          `${VENULE_BENCH_EVENT_PREFIX} {"kind":"launch","at_us":0}`,
        ].join("\n"),
      );
    } catch (error) {
      syntheticIngestRejected = error instanceof BenchError && error.code === "E_BENCH_INGEST";
    }

    const deterministic =
      JSON.stringify(firstReport) === JSON.stringify(secondReport) &&
      JSON.stringify(firstComparison) === JSON.stringify(secondComparison) &&
      JSON.stringify(firstEvaluation) === JSON.stringify(secondEvaluation);

    const ok =
      deterministic &&
      trace.source === "synthetic" &&
      baseline.source === "synthetic" &&
      thresholds.synthetic &&
      firstComparison.comparable &&
      firstComparison.regressed.length === 0 &&
      firstEvaluation.passed &&
      !guardEvaluation.passed &&
      syntheticIngestRejected;

    return {
      name: "bench_harness",
      ok,
      detail: ok
        ? "synthetic fixture smoke gate and host trace ingestion guard verified (not device proof)"
        : "benchmark harness fixture gate failed verification",
    };
  } catch (error) {
    return {
      name: "bench_harness",
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
