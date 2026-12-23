import { join } from "node:path";
import {
  BenchError,
  ingestHostTrace,
  type HostTraceSource,
  type IngestFormat,
  type IngestTraceResult,
  type TracePlatform,
  type TraceProvenanceInput,
} from "../../bench/src/index.ts";
import { loadAndroidHostConfig, probeAndroidToolchain } from "./android.ts";

export interface CommandOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (cmd: readonly string[]) => Promise<CommandOutput>;

export interface CaptureTargetInfo {
  readonly platform: TracePlatform;
  readonly target: string;
  readonly detected_source: HostTraceSource;
  readonly device: string;
  readonly os_version: string;
  readonly channel: "simctl-log" | "simctl-file" | "adb-logcat" | "adb-file" | "adb-framestats";
}

export interface CaptureTraceOptions {
  readonly root: string;
  readonly platform: TracePlatform;
  readonly target?: string;
  readonly format?: IngestFormat;
  readonly hostTracePath?: string;
  readonly logWindow?: string;
  readonly provenance?: TraceProvenanceInput;
  readonly launchAtNs?: number | bigint;
  readonly runner?: CommandRunner;
  readonly readFile?: (path: string) => Promise<string>;
  readonly now?: () => Date;
  readonly env?: Record<string, string | undefined>;
}

export interface CaptureTraceResult {
  readonly ingestion: IngestTraceResult;
  readonly target: CaptureTargetInfo;
}

const LOG_WINDOW_PATTERN = /^\d+[smhd]$/;

function captureError(message: string): never {
  throw new BenchError("E_BENCH_CAPTURE", message);
}

export async function spawnCommandRunner(cmd: readonly string[]): Promise<CommandOutput> {
  try {
    const proc = Bun.spawn([...cmd], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } catch (error) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

async function defaultReadFile(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return captureError(`Host trace file not found: ${path}`);
  }
  return file.text();
}

function isoUtcNow(now: () => Date): string {
  return now().toISOString().replace(/\.\d{3}Z$/, "Z");
}

interface SimctlDevice {
  readonly udid: string;
  readonly name: string;
  readonly state: string;
  readonly osVersion: string;
}

export function parseSimctlIosDevices(rawJson: string): SimctlDevice[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return captureError("xcrun simctl list devices -j returned invalid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return captureError("xcrun simctl list devices -j returned an unexpected payload");
  }
  const devicesMap = (parsed as { devices?: unknown }).devices;
  if (typeof devicesMap !== "object" || devicesMap === null || Array.isArray(devicesMap)) {
    return captureError("xcrun simctl list devices -j is missing the devices map");
  }

  const results: SimctlDevice[] = [];
  for (const [runtime, entries] of Object.entries(devicesMap as Record<string, unknown>)) {
    const runtimeMatch = /\.SimRuntime\.iOS-(\d+(?:-\d+)*)$/.exec(runtime);
    if (!runtimeMatch?.[1] || !Array.isArray(entries)) continue;
    const osVersion = runtimeMatch[1].replace(/-/g, ".");
    for (const entry of entries) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as { udid?: unknown; name?: unknown; state?: unknown; isAvailable?: unknown };
      if (record.isAvailable === false) continue;
      if (typeof record.udid !== "string" || typeof record.name !== "string" || typeof record.state !== "string") {
        continue;
      }
      results.push({ udid: record.udid, name: record.name, state: record.state, osVersion });
    }
  }
  return results;
}

export function selectIosSimulator(devices: readonly SimctlDevice[], target: string | undefined): SimctlDevice {
  if (target !== undefined) {
    const exactUdid = devices.find((device) => device.udid === target);
    if (exactUdid !== undefined) return exactUdid;
    const byName = devices.filter((device) => device.name === target);
    if (byName.length === 1) return byName[0]!;
    const bootedByName = byName.filter((device) => device.state === "Booted");
    if (bootedByName.length === 1) return bootedByName[0]!;
    if (byName.length > 1) {
      return captureError(
        `Multiple iOS simulators match "${target}": ${byName.map((d) => `${d.name} (${d.udid}, iOS ${d.osVersion})`).join(", ")}. Pass an exact UDID with --target.`,
      );
    }
    return captureError(`iOS simulator target not found: ${target}`);
  }

  const booted = devices.filter((device) => device.state === "Booted");
  if (booted.length === 1) return booted[0]!;
  if (booted.length > 1) {
    return captureError(
      `Multiple booted iOS simulators found (${booted.map((d) => `${d.name} [${d.udid}]`).join(", ")}). Pass --target <udid>.`,
    );
  }
  const available = devices.slice(0, 5).map((d) => `${d.name} (${d.udid}, iOS ${d.osVersion})`);
  const hint = available.length > 0 ? ` Available: ${available.join(", ")}.` : "";
  return captureError(`No booted iOS simulator found. Boot an iOS simulator or pass --target <udid>.${hint}`);
}

export async function captureIosSimulatorTrace(options: CaptureTraceOptions): Promise<CaptureTraceResult> {
  if (options.provenance?.source === "device") {
    return captureError(
      "iOS simulator capture only supports simulator provenance; use --ingest with a trace captured on physical hardware for device provenance",
    );
  }
  if (options.provenance?.platform !== undefined && options.provenance.platform !== "ios") {
    return captureError(`--capture ios conflicts with --platform ${options.provenance.platform}`);
  }
  if (options.format === "android-framestats") {
    return captureError("android-framestats format is only valid for Android captures");
  }

  const logWindow = options.logWindow ?? "5m";
  if (!LOG_WINDOW_PATTERN.test(logWindow)) {
    return captureError(`Invalid --log-window "${logWindow}": expected a duration like 30s, 5m, or 1h`);
  }

  const runner = options.runner ?? spawnCommandRunner;
  const readFile = options.readFile ?? defaultReadFile;
  const now = options.now ?? (() => new Date());

  const listResult = await runner(["xcrun", "simctl", "list", "devices", "-j"]);
  if (listResult.exitCode !== 0) {
    return captureError(
      `Failed to query iOS simulators via xcrun simctl: ${listResult.stderr.trim() || `exit ${listResult.exitCode}`}`,
    );
  }

  const devices = parseSimctlIosDevices(listResult.stdout);
  const sim = selectIosSimulator(devices, options.target);

  let rawText: string;
  let channel: CaptureTargetInfo["channel"];

  if (options.hostTracePath !== undefined) {
    channel = "simctl-file";
    let resolvedPath = options.hostTracePath;
    if (!resolvedPath.startsWith("/")) {
      const bundleId = options.provenance?.app;
      if (!bundleId) {
        return captureError(
          "Relative --host-trace-path on iOS requires --app <bundle-id> so simctl can locate the simulator data container",
        );
      }
      const containerRes = await runner(["xcrun", "simctl", "get_app_container", sim.udid, bundleId, "data"]);
      if (containerRes.exitCode !== 0) {
        return captureError(
          `Failed to locate iOS simulator app container for ${bundleId} on ${sim.udid}: ${containerRes.stderr.trim() || `exit ${containerRes.exitCode}`}`,
        );
      }
      const containerDir = containerRes.stdout.trim();
      if (containerDir.length === 0) {
        return captureError(`xcrun simctl get_app_container returned an empty path for ${bundleId}`);
      }
      resolvedPath = join(containerDir, resolvedPath);
    }
    rawText = await readFile(resolvedPath);
  } else {
    channel = "simctl-log";
    if (sim.state !== "Booted") {
      return captureError(
        `iOS simulator ${sim.name} (${sim.udid}) is ${sim.state}; boot it to read live logs or pass --host-trace-path`,
      );
    }
    const logRes = await runner([
      "xcrun",
      "simctl",
      "spawn",
      sim.udid,
      "log",
      "show",
      "--last",
      logWindow,
      "--style",
      "compact",
      "--predicate",
      'composedMessage CONTAINS "BLOOD_BENCH_"',
    ]);
    if (logRes.exitCode !== 0) {
      return captureError(
        `Failed to read iOS simulator log stream from ${sim.name} (${sim.udid}): ${logRes.stderr.trim() || `exit ${logRes.exitCode}`}`,
      );
    }
    rawText = logRes.stdout;
  }

  const defaults: TraceProvenanceInput = {
    source: "simulator",
    platform: "ios",
    device: sim.name,
    os_version: sim.osVersion,
    clock: "clock_uptime_raw",
    captured_at: isoUtcNow(now),
  };

  let ingestion: IngestTraceResult;
  try {
    ingestion = ingestHostTrace(rawText, {
      format: "host-jsonl",
      ...(options.provenance === undefined ? {} : { provenance: options.provenance }),
      defaults,
      selectLatestSession: channel === "simctl-log",
    });
  } catch (error) {
    if (error instanceof BenchError && error.code === "E_BENCH_INGEST" && error.message.includes("No host trace events")) {
      return captureError(
        `No BLOOD_BENCH_EVENT records found on iOS simulator ${sim.name} (${sim.udid}, iOS ${sim.osVersion}) via ${channel}. ` +
          "Run the Blood iOS host with BLOOD_BENCH_TRACE=1 or BLOOD_BENCH_TRACE_PATH set.",
      );
    }
    throw error;
  }

  return {
    ingestion,
    target: {
      platform: "ios",
      target: sim.udid,
      detected_source: "simulator",
      device: sim.name,
      os_version: sim.osVersion,
      channel,
    },
  };
}

export function parseAdbDevices(stdout: string): string[] {
  const serials: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (serial && state === "device") {
      serials.push(serial);
    }
  }
  return serials;
}

export function selectAndroidTarget(serials: readonly string[], target: string | undefined): string {
  if (target !== undefined) {
    if (!serials.includes(target)) {
      const hint = serials.length > 0 ? ` Connected: ${serials.join(", ")}.` : "";
      return captureError(`Android target ${target} is not connected in device state.${hint}`);
    }
    return target;
  }
  if (serials.length === 1) return serials[0]!;
  if (serials.length > 1) {
    return captureError(
      `Multiple Android targets connected (${serials.join(", ")}). Pass --target <serial>.`,
    );
  }
  return captureError("No connected Android emulator or device found via adb.");
}

function detectAndroidSource(
  serial: string,
  kernelQemu: string,
  bootQemu: string,
  characteristics: string,
): HostTraceSource {
  if (
    serial.startsWith("emulator-") ||
    kernelQemu.trim() === "1" ||
    bootQemu.trim() === "1" ||
    characteristics
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .includes("emulator")
  ) {
    return "simulator";
  }
  return "device";
}

export async function captureAndroidTrace(options: CaptureTraceOptions): Promise<CaptureTraceResult> {
  if (options.provenance?.platform !== undefined && options.provenance.platform !== "android") {
    return captureError(`--capture android conflicts with --platform ${options.provenance.platform}`);
  }

  const runner = options.runner ?? spawnCommandRunner;
  const now = options.now ?? (() => new Date());
  const config = await loadAndroidHostConfig(options.root);
  const toolchain = await probeAndroidToolchain(config.minSdk, options.env);
  const adb = toolchain.sdk.adb ?? (options.runner ? "adb" : Bun.which("adb"));
  if (!adb) {
    return captureError("Android adb not found. Install Android platform-tools or set ANDROID_HOME.");
  }

  const devicesRes = await runner([adb, "devices", "-l"]);
  if (devicesRes.exitCode !== 0) {
    return captureError(
      `Failed to query Android targets via adb devices: ${devicesRes.stderr.trim() || `exit ${devicesRes.exitCode}`}`,
    );
  }

  const serial = selectAndroidTarget(parseAdbDevices(devicesRes.stdout), options.target);

  const propsRes = await runner([
    adb,
    "-s",
    serial,
    "shell",
    "printf '%s\\n%s\\n%s\\n%s\\n%s\\n' \"$(getprop ro.product.model)\" \"$(getprop ro.build.version.release)\" \"$(getprop ro.kernel.qemu)\" \"$(getprop ro.boot.qemu)\" \"$(getprop ro.build.characteristics)\"",
  ]);
  if (propsRes.exitCode !== 0) {
    return captureError(
      `Failed to read Android properties from ${serial}: ${propsRes.stderr.trim() || `exit ${propsRes.exitCode}`}`,
    );
  }

  const propLines = propsRes.stdout.split(/\r?\n/);
  const model = (propLines[0] ?? "").trim() || serial;
  const osVersion = (propLines[1] ?? "").trim() || "unknown";
  const kernelQemu = (propLines[2] ?? "").trim();
  const bootQemu = (propLines[3] ?? "").trim();
  const characteristics = (propLines[4] ?? "").trim();
  const detectedSource = detectAndroidSource(serial, kernelQemu, bootQemu, characteristics);

  if (options.provenance?.source !== undefined && options.provenance.source !== detectedSource) {
    return captureError(
      `Provenance conflict: Android target ${serial} (${model}) is detected as ${detectedSource}, not ${options.provenance.source}`,
    );
  }

  const appId = options.provenance?.app ?? config.applicationId;
  const defaults: TraceProvenanceInput = {
    source: detectedSource,
    platform: "android",
    device: model,
    os_version: osVersion,
    app: appId,
    clock: "clock_monotonic",
    captured_at: isoUtcNow(now),
  };

  let rawText: string;
  let meminfoText: string | undefined;
  let channel: CaptureTargetInfo["channel"];
  let format: Exclude<IngestFormat, "auto">;

  if (options.hostTracePath !== undefined) {
    if (options.format === "android-framestats") {
      return captureError("--host-trace-path cannot be combined with --format android-framestats");
    }
    channel = "adb-file";
    format = "host-jsonl";
    const fileRes = await runner([adb, "-s", serial, "exec-out", "run-as", appId, "cat", options.hostTracePath]);
    if (fileRes.exitCode !== 0) {
      return captureError(
        `Failed to pull host trace ${options.hostTracePath} from ${appId} on ${serial}: ${fileRes.stderr.trim() || `exit ${fileRes.exitCode}`}`,
      );
    }
    rawText = fileRes.stdout;
  } else if (options.format === "android-framestats") {
    channel = "adb-framestats";
    format = "android-framestats";
    const gfxRes = await runner([adb, "-s", serial, "shell", "dumpsys", "gfxinfo", appId, "framestats"]);
    if (gfxRes.exitCode !== 0) {
      return captureError(
        `Failed to capture Android dumpsys gfxinfo framestats for ${appId} on ${serial}: ${gfxRes.stderr.trim() || `exit ${gfxRes.exitCode}`}`,
      );
    }
    const memRes = await runner([adb, "-s", serial, "shell", "dumpsys", "meminfo", appId]);
    rawText = gfxRes.stdout;
    meminfoText = memRes.exitCode === 0 ? memRes.stdout : undefined;
  } else {
    channel = "adb-logcat";
    format = "host-jsonl";
    const logRes = await runner([adb, "-s", serial, "logcat", "-d", "-v", "raw", "-s", "BloodBench:I", "BloodAndroid:I"]);
    if (logRes.exitCode !== 0) {
      return captureError(
        `Failed to read Android logcat from ${serial}: ${logRes.stderr.trim() || `exit ${logRes.exitCode}`}`,
      );
    }
    rawText = logRes.stdout;
  }

  let ingestion: IngestTraceResult;
  try {
    ingestion = ingestHostTrace(rawText, {
      format,
      ...(options.provenance === undefined ? {} : { provenance: options.provenance }),
      defaults,
      ...(options.launchAtNs === undefined ? {} : { launchAtNs: options.launchAtNs }),
      ...(meminfoText === undefined ? {} : { meminfoText }),
      selectLatestSession: channel === "adb-logcat",
    });
  } catch (error) {
    if (error instanceof BenchError && error.code === "E_BENCH_INGEST" && error.message.includes("No host trace events")) {
      return captureError(
        `No BLOOD_BENCH_EVENT records found on Android ${detectedSource} ${serial} (${model}, Android ${osVersion}) via ${channel} for ${appId}. ` +
          "Emit host trace lines via BloodBench logcat/BLOOD_BENCH_TRACE_PATH or pass --format android-framestats with --launch-at-ns.",
      );
    }
    throw error;
  }

  return {
    ingestion,
    target: {
      platform: "android",
      target: serial,
      detected_source: detectedSource,
      device: model,
      os_version: osVersion,
      channel,
    },
  };
}

export async function captureHostTrace(options: CaptureTraceOptions): Promise<CaptureTraceResult> {
  if (options.platform === "ios") {
    return captureIosSimulatorTrace(options);
  }
  return captureAndroidTrace(options);
}
