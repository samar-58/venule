import {
  BENCH_PROTOCOL,
  BenchError,
  validateTrace,
  type BenchTrace,
  type TraceBuildMode,
  type TraceCapture,
  type TraceEvent,
  type TracePlatform,
  type TraceSource,
} from "./index.ts";

export const VENULE_BENCH_META_PREFIX = "VENULE_BENCH_META";
export const VENULE_BENCH_EVENT_PREFIX = "VENULE_BENCH_EVENT";
export const VENULE_BENCH_LAUNCH_NS_PREFIX = "VENULE_BENCH_LAUNCH_NS";

export type HostTraceSource = Exclude<TraceSource, "synthetic">;
export type IngestFormat = "auto" | "host-jsonl" | "android-framestats";

export interface TraceProvenanceInput {
  readonly source?: HostTraceSource;
  readonly frame_budget_us?: number;
  readonly platform?: TracePlatform;
  readonly device?: string;
  readonly os_version?: string;
  readonly app?: string;
  readonly build_mode?: TraceBuildMode;
  readonly clock?: string;
  readonly captured_at?: string;
}

export interface IngestTraceOptions {
  readonly format?: IngestFormat;
  readonly provenance?: TraceProvenanceInput;
  /** Target-discovered defaults (e.g. from simctl/adb); source & platform still enforce conflict checks. */
  readonly defaults?: TraceProvenanceInput;
  /** Observed monotonic launch timestamp in nanoseconds (required for android-framestats). */
  readonly launchAtNs?: number | bigint;
  /** Optional `dumpsys meminfo` text captured from the same Android run. */
  readonly meminfoText?: string;
  /** When reading a shared OS log buffer (`log show` / `logcat`), keep the latest session header. */
  readonly selectLatestSession?: boolean;
}

export interface IngestTraceResult {
  readonly format: Exclude<IngestFormat, "auto">;
  readonly trace: BenchTrace;
  readonly events_ingested: number;
  readonly lines_scanned: number;
  readonly warnings: readonly string[];
}

const HOST_SOURCES = new Set<HostTraceSource>(["simulator", "device"]);
const TRACE_PLATFORMS = new Set<TracePlatform>(["ios", "android"]);
const TRACE_BUILD_MODES = new Set<TraceBuildMode>(["debug", "release"]);
const INT64_MAX = 9223372036854775807n;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function ingestError(message: string): never {
  throw new BenchError("E_BENCH_INGEST", message);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ingestError(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function asHostSource(value: unknown, label: string): HostTraceSource {
  if (value === "synthetic") {
    return ingestError(`${label} cannot be synthetic; host trace ingestion only accepts simulator or device provenance`);
  }
  if (typeof value !== "string" || !HOST_SOURCES.has(value as HostTraceSource)) {
    return ingestError(`${label} must be simulator or device`);
  }
  return value as HostTraceSource;
}

function asPlatform(value: unknown, label: string): TracePlatform {
  if (typeof value !== "string" || !TRACE_PLATFORMS.has(value as TracePlatform)) {
    return ingestError(`${label} must be ios or android`);
  }
  return value as TracePlatform;
}

function asBuildMode(value: unknown, label: string): TraceBuildMode {
  if (typeof value !== "string" || !TRACE_BUILD_MODES.has(value as TraceBuildMode)) {
    return ingestError(`${label} must be debug or release`);
  }
  return value as TraceBuildMode;
}

function asPositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    return ingestError(`${label} must be a positive integer`);
  }
  return value;
}

function asNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return ingestError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function parseBigIntNonNegative(value: unknown, label: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) return ingestError(`${label} must be a non-negative integer`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      return ingestError(`${label} must be a non-negative safe integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  return ingestError(`${label} must be a non-negative integer`);
}

function bigIntToSafeNumber(value: bigint, label: string): number {
  if (value < 0n || value > MAX_SAFE_BIGINT) {
    return ingestError(`${label} exceeds safe integer microsecond range`);
  }
  return Number(value);
}

function nsFloorToUs(ns: bigint, label: string): number {
  return bigIntToSafeNumber(ns / 1000n, label);
}

function nsCeilToUs(ns: bigint, label: string): number {
  return bigIntToSafeNumber((ns + 999n) / 1000n, label);
}

function mergeProvenanceField<T>(
  name: string,
  fromMeta: T | undefined,
  fromCli: T | undefined,
  fromDefaults: T | undefined,
  strictDefault: boolean,
  requiredMessage: string,
): T {
  if (fromMeta !== undefined && fromCli !== undefined && fromMeta !== fromCli) {
    return ingestError(
      `Provenance conflict for ${name}: host metadata reported ${String(fromMeta)} but override requested ${String(fromCli)}`,
    );
  }
  if (strictDefault && fromDefaults !== undefined) {
    if (fromMeta !== undefined && fromMeta !== fromDefaults) {
      return ingestError(
        `Provenance conflict for ${name}: target reported ${String(fromDefaults)} but host metadata reported ${String(fromMeta)}`,
      );
    }
    if (fromCli !== undefined && fromCli !== fromDefaults) {
      return ingestError(
        `Provenance conflict for ${name}: target reported ${String(fromDefaults)} but override requested ${String(fromCli)}`,
      );
    }
  }
  const resolved = fromMeta ?? fromCli ?? fromDefaults;
  if (resolved === undefined) {
    return ingestError(requiredMessage);
  }
  return resolved;
}

interface ParsedMeta {
  readonly source?: HostTraceSource;
  readonly frame_budget_us?: number;
  readonly platform?: TracePlatform;
  readonly device?: string;
  readonly os_version?: string;
  readonly app?: string;
  readonly build_mode?: TraceBuildMode;
  readonly clock?: string;
  readonly captured_at?: string;
}

function parseMetaObject(raw: Record<string, unknown>, label: string): ParsedMeta {
  if (raw.protocol !== undefined && raw.protocol !== BENCH_PROTOCOL) {
    return ingestError(`${label}.protocol must be ${BENCH_PROTOCOL}`);
  }
  const captureRaw = raw.capture === undefined ? raw : asRecord(raw.capture, `${label}.capture`);
  return {
    ...(raw.source === undefined ? {} : { source: asHostSource(raw.source, `${label}.source`) }),
    ...(raw.frame_budget_us === undefined
      ? {}
      : { frame_budget_us: asPositiveInt(raw.frame_budget_us, `${label}.frame_budget_us`) }),
    ...(captureRaw.platform === undefined ? {} : { platform: asPlatform(captureRaw.platform, `${label}.platform`) }),
    ...(captureRaw.device === undefined ? {} : { device: asNonEmptyString(captureRaw.device, `${label}.device`) }),
    ...(captureRaw.os_version === undefined
      ? {}
      : { os_version: asNonEmptyString(captureRaw.os_version, `${label}.os_version`) }),
    ...(captureRaw.app === undefined ? {} : { app: asNonEmptyString(captureRaw.app, `${label}.app`) }),
    ...(captureRaw.build_mode === undefined
      ? {}
      : { build_mode: asBuildMode(captureRaw.build_mode, `${label}.build_mode`) }),
    ...(captureRaw.clock === undefined ? {} : { clock: asNonEmptyString(captureRaw.clock, `${label}.clock`) }),
    ...(captureRaw.captured_at === undefined
      ? {}
      : { captured_at: asNonEmptyString(captureRaw.captured_at, `${label}.captured_at`) }),
  };
}

function parseHostEventTimestampUs(
  raw: Record<string, unknown>,
  usKey: string,
  nsKey: string,
  label: string,
  roundUp: boolean,
): number {
  const hasUs = raw[usKey] !== undefined;
  const hasNs = raw[nsKey] !== undefined;
  if (hasUs && hasNs) {
    return ingestError(`${label} cannot specify both ${usKey} and ${nsKey}`);
  }
  if (hasUs) {
    const value = raw[usKey];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      return ingestError(`${label}.${usKey} must be a non-negative integer`);
    }
    return value;
  }
  if (hasNs) {
    const ns = parseBigIntNonNegative(raw[nsKey], `${label}.${nsKey}`);
    return roundUp ? nsCeilToUs(ns, `${label}.${nsKey}`) : nsFloorToUs(ns, `${label}.${nsKey}`);
  }
  return ingestError(`${label} must specify ${usKey} or ${nsKey}`);
}

function parseHostEventObject(raw: Record<string, unknown>, label: string): TraceEvent {
  const kind = raw.kind;
  const at_us = parseHostEventTimestampUs(raw, "at_us", "at_ns", label, false);
  switch (kind) {
    case "launch":
    case "resume":
    case "suspend":
    case "input":
      return { kind, at_us };
    case "frame": {
      let presented_us: number;
      if (raw.presented_us !== undefined || raw.presented_ns !== undefined) {
        presented_us = parseHostEventTimestampUs(raw, "presented_us", "presented_ns", label, true);
      } else if (raw.duration_us !== undefined) {
        const duration = raw.duration_us;
        if (typeof duration !== "number" || !Number.isSafeInteger(duration) || duration < 0) {
          return ingestError(`${label}.duration_us must be a non-negative integer`);
        }
        presented_us = at_us + duration;
      } else {
        return ingestError(`${label} frame event must specify presented_us, presented_ns, or duration_us`);
      }
      return { kind: "frame", at_us, presented_us };
    }
    case "memory": {
      const bytes = asPositiveInt(raw.bytes, `${label}.bytes`);
      return { kind: "memory", at_us, bytes };
    }
    default:
      return ingestError(`${label} has an unknown event kind: ${String(kind)}`);
  }
}

function extractPrefixedJson(line: string, prefix: string): string | null {
  const token = `${prefix} `;
  const index = line.indexOf(token);
  if (index < 0) return null;
  const rest = line.slice(index + token.length).trim();
  return rest.startsWith("{") ? rest : null;
}

function resolveTraceHeader(
  meta: ParsedMeta | undefined,
  provenance: TraceProvenanceInput | undefined,
  defaults: TraceProvenanceInput | undefined,
): {
  readonly source: HostTraceSource;
  readonly frame_budget_us: number;
  readonly capture: TraceCapture;
} {
  if (provenance?.source !== undefined) {
    asHostSource(provenance.source, "provenance.source");
  }
  if (defaults?.source !== undefined) {
    asHostSource(defaults.source, "defaults.source");
  }
  const source = mergeProvenanceField(
    "source",
    meta?.source,
    provenance?.source,
    defaults?.source,
    true,
    "Missing trace source provenance (provide VENULE_BENCH_META or --source simulator|device)",
  );
  const frame_budget_us = mergeProvenanceField(
    "frame_budget_us",
    meta?.frame_budget_us,
    provenance?.frame_budget_us,
    defaults?.frame_budget_us,
    false,
    "Missing frame_budget_us (provide VENULE_BENCH_META or --frame-budget-us)",
  );
  const platform = mergeProvenanceField(
    "platform",
    meta?.platform,
    provenance?.platform,
    defaults?.platform,
    true,
    "Missing capture.platform (provide VENULE_BENCH_META or --platform ios|android)",
  );
  const device = mergeProvenanceField(
    "device",
    meta?.device,
    provenance?.device,
    defaults?.device,
    false,
    "Missing capture.device (provide VENULE_BENCH_META or --device)",
  );
  const os_version = mergeProvenanceField(
    "os_version",
    meta?.os_version,
    provenance?.os_version,
    defaults?.os_version,
    false,
    "Missing capture.os_version (provide VENULE_BENCH_META or --os-version)",
  );
  const app = mergeProvenanceField(
    "app",
    meta?.app,
    provenance?.app,
    defaults?.app,
    false,
    "Missing capture.app (provide VENULE_BENCH_META or --app)",
  );
  const build_mode = mergeProvenanceField(
    "build_mode",
    meta?.build_mode,
    provenance?.build_mode,
    defaults?.build_mode,
    false,
    "Missing capture.build_mode (provide VENULE_BENCH_META or --build-mode debug|release)",
  );
  const clock = mergeProvenanceField(
    "clock",
    meta?.clock,
    provenance?.clock,
    defaults?.clock,
    false,
    "Missing capture.clock (provide VENULE_BENCH_META or --clock)",
  );
  const captured_at = mergeProvenanceField(
    "captured_at",
    meta?.captured_at,
    provenance?.captured_at,
    defaults?.captured_at,
    false,
    "Missing capture.captured_at (provide VENULE_BENCH_META or --captured-at)",
  );

  return {
    source,
    frame_budget_us,
    capture: {
      platform,
      device,
      os_version,
      app,
      build_mode,
      clock,
      captured_at,
    },
  };
}

export function parseHostJsonlTrace(rawText: string, options: IngestTraceOptions = {}): IngestTraceResult {
  const lines = rawText.split(/\r?\n/);
  const warnings: string[] = [];

  let meta: ParsedMeta | undefined;
  let metaCount = 0;
  let events: TraceEvent[] = [];

  for (const [index, rawLine] of lines.entries()) {
    const lineNumber = index + 1;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;

    const metaJson = extractPrefixedJson(rawLine, VENULE_BENCH_META_PREFIX);
    if (metaJson !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(metaJson);
      } catch {
        return ingestError(`Line ${lineNumber}: malformed ${VENULE_BENCH_META_PREFIX} JSON`);
      }
      const parsedMeta = parseMetaObject(asRecord(parsed, `line ${lineNumber} meta`), `line ${lineNumber} meta`);
      metaCount += 1;
      if (metaCount > 1) {
        if (!options.selectLatestSession) {
          return ingestError(
            `Line ${lineNumber}: multiple ${VENULE_BENCH_META_PREFIX} headers found in one trace input`,
          );
        }
        events = [];
      }
      meta = parsedMeta;
      continue;
    }

    const eventJson = extractPrefixedJson(rawLine, VENULE_BENCH_EVENT_PREFIX);
    if (eventJson !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(eventJson);
      } catch {
        return ingestError(`Line ${lineNumber}: malformed ${VENULE_BENCH_EVENT_PREFIX} JSON`);
      }
      events.push(parseHostEventObject(asRecord(parsed, `line ${lineNumber} event`), `line ${lineNumber} event`));
      continue;
    }

    if (trimmed.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return ingestError(`Line ${lineNumber}: malformed JSONL record`);
      }
      const obj = asRecord(parsed, `line ${lineNumber}`);
      const isMeta =
        obj.type === "meta" ||
        (obj.kind === undefined && (obj.capture !== undefined || obj.source !== undefined || obj.frame_budget_us !== undefined));
      if (isMeta) {
        const parsedMeta = parseMetaObject(obj, `line ${lineNumber} meta`);
        metaCount += 1;
        if (metaCount > 1) {
          if (!options.selectLatestSession) {
            return ingestError(`Line ${lineNumber}: multiple metadata headers found in one JSONL trace`);
          }
          events = [];
        }
        meta = parsedMeta;
      } else if (obj.kind !== undefined) {
        events.push(parseHostEventObject(obj, `line ${lineNumber} event`));
      } else {
        return ingestError(`Line ${lineNumber}: JSON object must be a host meta header or trace event`);
      }
    }
  }

  if (metaCount > 1 && options.selectLatestSession) {
    warnings.push(`multiple_sessions_detected:${metaCount}:selected_latest`);
  }

  if (events.length === 0) {
    return ingestError("No host trace events found in input");
  }

  const header = resolveTraceHeader(meta, options.provenance, options.defaults);
  const trace = validateTrace({
    protocol: BENCH_PROTOCOL,
    source: header.source,
    frame_budget_us: header.frame_budget_us,
    capture: header.capture,
    events,
  });

  return {
    format: "host-jsonl",
    trace,
    events_ingested: trace.events.length,
    lines_scanned: lines.length,
    warnings,
  };
}

export function parseAndroidMeminfoBytes(meminfoText: string): number | null {
  const totalRssMatch = /TOTAL\s+RSS:\s+(\d+)/i.exec(meminfoText);
  if (totalRssMatch?.[1] !== undefined) {
    const kb = Number.parseInt(totalRssMatch[1], 10);
    if (Number.isSafeInteger(kb) && kb > 0) return kb * 1024;
  }
  const totalPssMatch = /TOTAL\s+PSS:\s+(\d+)/i.exec(meminfoText);
  if (totalPssMatch?.[1] !== undefined) {
    const kb = Number.parseInt(totalPssMatch[1], 10);
    if (Number.isSafeInteger(kb) && kb > 0) return kb * 1024;
  }
  // Older Android `dumpsys meminfo` summary table: "TOTAL   <pss_kb>  <private_dirty_kb> ..."
  const tableTotalMatch = /^\s*TOTAL\s+(\d+)\b/m.exec(meminfoText);
  if (tableTotalMatch?.[1] !== undefined) {
    const kb = Number.parseInt(tableTotalMatch[1], 10);
    if (Number.isSafeInteger(kb) && kb > 0) return kb * 1024;
  }
  return null;
}

function extractInlineLaunchNs(rawText: string): bigint | undefined {
  const pattern = new RegExp(`${VENULE_BENCH_LAUNCH_NS_PREFIX}[=:\\s]+(\\d+)`);
  const match = pattern.exec(rawText);
  if (match?.[1] === undefined) return undefined;
  return BigInt(match[1]);
}

interface ParsedFramestatsRow {
  readonly intendedVsyncNs: bigint;
  readonly frameCompletedNs: bigint;
  readonly oldestInputNs: bigint | null;
}

export function parseAndroidFramestatsTrace(rawText: string, options: IngestTraceOptions = {}): IngestTraceResult {
  const lines = rawText.split(/\r?\n/);
  const warnings: string[] = [];

  const inlineLaunchNs = extractInlineLaunchNs(rawText);
  const providedLaunchNs =
    options.launchAtNs === undefined ? undefined : parseBigIntNonNegative(options.launchAtNs, "launchAtNs");
  if (inlineLaunchNs !== undefined && providedLaunchNs !== undefined && inlineLaunchNs !== providedLaunchNs) {
    return ingestError(
      `Launch timestamp conflict: capture declared ${inlineLaunchNs} ns but override passed ${providedLaunchNs} ns`,
    );
  }
  const launchNs = providedLaunchNs ?? inlineLaunchNs;
  if (launchNs === undefined) {
    return ingestError(
      "android-framestats ingestion requires an observed monotonic launch timestamp (--launch-at-ns or VENULE_BENCH_LAUNCH_NS) so startup latency is never fabricated",
    );
  }

  let inProfileData = false;
  let columnIndex: Map<string, number> | null = null;
  const rows: ParsedFramestatsRow[] = [];
  let skippedRows = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === "---PROFILEDATA---") {
      inProfileData = !inProfileData;
      columnIndex = null;
      continue;
    }
    if (!inProfileData || trimmed.length === 0) continue;

    const cells = trimmed.split(",").map((cell) => cell.trim()).filter((cell, idx, arr) => !(idx === arr.length - 1 && cell === ""));
    if (columnIndex === null) {
      if (!cells.includes("IntendedVsync") || !cells.includes("FrameCompleted")) {
        return ingestError("android-framestats header must include IntendedVsync and FrameCompleted columns");
      }
      columnIndex = new Map(cells.map((name, idx) => [name, idx]));
      continue;
    }

    const intendedIdx = columnIndex.get("IntendedVsync");
    const completedIdx = columnIndex.get("FrameCompleted");
    const inputIdx = columnIndex.get("OldestInputEvent");
    if (intendedIdx === undefined || completedIdx === undefined) continue;

    const intendedRaw = cells[intendedIdx];
    const completedRaw = cells[completedIdx];
    if (intendedRaw === undefined || completedRaw === undefined || !/^\d+$/.test(intendedRaw) || !/^\d+$/.test(completedRaw)) {
      skippedRows += 1;
      continue;
    }

    const intendedVsyncNs = BigInt(intendedRaw);
    const frameCompletedNs = BigInt(completedRaw);
    if (
      intendedVsyncNs <= 0n ||
      frameCompletedNs <= 0n ||
      intendedVsyncNs >= INT64_MAX ||
      frameCompletedNs >= INT64_MAX ||
      frameCompletedNs < intendedVsyncNs
    ) {
      skippedRows += 1;
      continue;
    }

    let oldestInputNs: bigint | null = null;
    if (inputIdx !== undefined) {
      const inputRaw = cells[inputIdx];
      if (inputRaw !== undefined && /^\d+$/.test(inputRaw)) {
        const parsedInput = BigInt(inputRaw);
        if (parsedInput > 0n && parsedInput < INT64_MAX && parsedInput <= frameCompletedNs) {
          oldestInputNs = parsedInput;
        }
      }
    }

    rows.push({ intendedVsyncNs, frameCompletedNs, oldestInputNs });
  }

  if (rows.length === 0) {
    return ingestError("No valid framestats rows found under ---PROFILEDATA---");
  }
  if (skippedRows > 0) {
    warnings.push(`skipped_incomplete_framestats_rows:${skippedRows}`);
  }

  rows.sort((left, right) => {
    if (left.intendedVsyncNs !== right.intendedVsyncNs) {
      return left.intendedVsyncNs < right.intendedVsyncNs ? -1 : 1;
    }
    if (left.frameCompletedNs !== right.frameCompletedNs) {
      return left.frameCompletedNs < right.frameCompletedNs ? -1 : 1;
    }
    return 0;
  });

  const earliestFrameNs = rows[0]!.intendedVsyncNs;
  if (launchNs > earliestFrameNs) {
    return ingestError(
      `Observed launch timestamp (${launchNs} ns) is after the first framestats IntendedVsync (${earliestFrameNs} ns)`,
    );
  }

  const launchAtUs = nsFloorToUs(launchNs, "launchAtNs");
  const events: TraceEvent[] = [
    { kind: "launch", at_us: launchAtUs },
    { kind: "resume", at_us: launchAtUs },
  ];

  let previousAtUs = launchAtUs;
  let previousPresentedUs = launchAtUs;
  let lastInputUs = -1;

  for (const row of rows) {
    const frameAtUs = Math.max(previousAtUs, nsFloorToUs(row.intendedVsyncNs, "IntendedVsync"));
    if (row.oldestInputNs !== null && row.oldestInputNs >= launchNs) {
      const rawInputUs = nsFloorToUs(row.oldestInputNs, "OldestInputEvent");
      if (rawInputUs <= frameAtUs && rawInputUs >= previousAtUs && rawInputUs !== lastInputUs) {
        events.push({ kind: "input", at_us: rawInputUs });
        previousAtUs = rawInputUs;
        lastInputUs = rawInputUs;
      }
    }

    const effectiveFrameAtUs = Math.max(previousAtUs, frameAtUs);
    const presentedUs = Math.max(effectiveFrameAtUs, previousPresentedUs, nsCeilToUs(row.frameCompletedNs, "FrameCompleted"));
    events.push({ kind: "frame", at_us: effectiveFrameAtUs, presented_us: presentedUs });
    previousAtUs = effectiveFrameAtUs;
    previousPresentedUs = presentedUs;
  }

  const memBytes =
    (options.meminfoText === undefined ? null : parseAndroidMeminfoBytes(options.meminfoText)) ??
    parseAndroidMeminfoBytes(rawText);
  if (memBytes !== null) {
    events.push({ kind: "memory", at_us: Math.max(previousAtUs, previousPresentedUs), bytes: memBytes });
  }

  const header = resolveTraceHeader(
    { platform: "android", clock: "clock_monotonic" },
    options.provenance,
    options.defaults,
  );
  const trace = validateTrace({
    protocol: BENCH_PROTOCOL,
    source: header.source,
    frame_budget_us: header.frame_budget_us,
    capture: header.capture,
    events,
  });

  return {
    format: "android-framestats",
    trace,
    events_ingested: trace.events.length,
    lines_scanned: lines.length,
    warnings,
  };
}

export function detectIngestFormat(rawText: string): Exclude<IngestFormat, "auto"> {
  if (rawText.includes(VENULE_BENCH_META_PREFIX) || rawText.includes(VENULE_BENCH_EVENT_PREFIX)) {
    return "host-jsonl";
  }
  const firstNonEmpty = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstNonEmpty !== undefined && firstNonEmpty.startsWith("{")) {
    return "host-jsonl";
  }
  if (rawText.includes("---PROFILEDATA---") && rawText.includes("IntendedVsync")) {
    return "android-framestats";
  }
  return ingestError(
    "Unrecognized host trace format: expected VENULE_BENCH_META/VENULE_BENCH_EVENT JSONL stream or Android dumpsys gfxinfo framestats",
  );
}

export function ingestHostTrace(rawText: string, options: IngestTraceOptions = {}): IngestTraceResult {
  const requested = options.format ?? "auto";
  const format = requested === "auto" ? detectIngestFormat(rawText) : requested;
  if (format === "host-jsonl") {
    return parseHostJsonlTrace(rawText, options);
  }
  return parseAndroidFramestatsTrace(rawText, options);
}
