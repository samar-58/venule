import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VENULE_BENCH_EVENT_PREFIX,
  VENULE_BENCH_META_PREFIX,
  BenchError,
} from "../../bench/src/index.ts";
import {
  captureAndroidTrace,
  captureIosSimulatorTrace,
  type CommandOutput,
  type CommandRunner,
} from "./capture.ts";

const root = join(import.meta.dir, "../../..");
const entry = join(import.meta.dir, "index.ts");

function iosTraceLog(overrides: Record<string, unknown> = {}): string {
  const meta = {
    protocol: 1,
    source: "simulator",
    frame_budget_us: 16667,
    capture: {
      platform: "ios",
      device: "iPhone 17 Pro Max",
      os_version: "26.3",
      app: "dev.venule.counter",
      build_mode: "debug",
      clock: "clock_uptime_raw",
      captured_at: "2026-12-23T16:30:00Z",
    },
    ...overrides,
  };
  return [
    `2026-12-23 16:30:00.010 Df VenuleCounter[410:1] ${VENULE_BENCH_META_PREFIX} ${JSON.stringify(meta)}`,
    `2026-12-23 16:30:00.012 Df VenuleCounter[410:1] ${VENULE_BENCH_EVENT_PREFIX} {"kind":"launch","at_us":200000}`,
    `2026-12-23 16:30:00.015 Df VenuleCounter[410:1] ${VENULE_BENCH_EVENT_PREFIX} {"kind":"resume","at_us":210000}`,
    `2026-12-23 16:30:00.025 Df VenuleCounter[410:1] ${VENULE_BENCH_EVENT_PREFIX} {"kind":"frame","at_us":215000,"presented_us":223000}`,
    `2026-12-23 16:30:00.026 Df VenuleCounter[410:1] ${VENULE_BENCH_EVENT_PREFIX} {"kind":"memory","at_us":223100,"bytes":16777216}`,
    `2026-12-23 16:30:00.035 Df VenuleCounter[410:1] ${VENULE_BENCH_EVENT_PREFIX} {"kind":"input","at_us":230000}`,
    `2026-12-23 16:30:00.043 Df VenuleCounter[410:1] ${VENULE_BENCH_EVENT_PREFIX} {"kind":"frame","at_us":232000,"presented_us":239000}`,
    `2026-12-23 16:30:00.050 Df VenuleCounter[410:1] ${VENULE_BENCH_EVENT_PREFIX} {"kind":"suspend","at_us":245000}`,
  ].join("\n");
}

function ok(stdout: string): CommandOutput {
  return { exitCode: 0, stdout, stderr: "" };
}

describe("live simulator and device trace capture", () => {
  test("captures and ingests a booted iOS simulator log stream via simctl", async () => {
    const simList = JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-26-3": [
          { udid: "SIM-UDID-1", name: "iPhone 17 Pro Max", state: "Booted", isAvailable: true },
        ],
      },
    });
    const commands: string[][] = [];
    const runner: CommandRunner = async (cmd) => {
      commands.push([...cmd]);
      if (cmd[1] === "simctl" && cmd[2] === "list") return ok(simList);
      if (cmd[1] === "simctl" && cmd[2] === "spawn") return ok(iosTraceLog());
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const captured = await captureIosSimulatorTrace({
      root,
      platform: "ios",
      logWindow: "2m",
      runner,
      now: () => new Date("2026-12-23T16:31:00Z"),
    });

    expect(captured.target).toEqual({
      platform: "ios",
      target: "SIM-UDID-1",
      detected_source: "simulator",
      device: "iPhone 17 Pro Max",
      os_version: "26.3",
      channel: "simctl-log",
    });
    expect(captured.ingestion.trace.source).toBe("simulator");
    expect(captured.ingestion.trace.capture?.device).toBe("iPhone 17 Pro Max");
    expect(commands[1]).toContain("--last");
    expect(commands[1]).toContain("2m");
  });

  test("resolves relative --host-trace-path inside an iOS simulator app container", async () => {
    const simList = JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-26-3": [
          { udid: "SIM-UDID-2", name: "iPhone 17", state: "Shutdown", isAvailable: true },
        ],
      },
    });
    let readPath = "";
    const runner: CommandRunner = async (cmd) => {
      if (cmd[2] === "list") return ok(simList);
      if (cmd[2] === "get_app_container") return ok("/sim/data/container\n");
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const captured = await captureIosSimulatorTrace({
      root,
      platform: "ios",
      target: "SIM-UDID-2",
      hostTracePath: "tmp/bench.ndjson",
      provenance: { app: "dev.venule.counter" },
      runner,
      readFile: async (path) => {
        readPath = path;
        return iosTraceLog();
      },
    });

    expect(readPath).toBe("/sim/data/container/tmp/bench.ndjson");
    expect(captured.target.channel).toBe("simctl-file");
    expect(captured.ingestion.trace.source).toBe("simulator");
  });

  test("rejects device provenance override on iOS simulator capture and missing booted simulators", async () => {
    await expect(
      captureIosSimulatorTrace({
        root,
        platform: "ios",
        provenance: { source: "device" },
      }),
    ).rejects.toThrow(BenchError);

    const emptySims: CommandRunner = async () =>
      ok(
        JSON.stringify({
          devices: {
            "com.apple.CoreSimulator.SimRuntime.iOS-26-3": [
              { udid: "SIM-OFF", name: "iPhone 17", state: "Shutdown", isAvailable: true },
            ],
          },
        }),
      );
    await expect(captureIosSimulatorTrace({ root, platform: "ios", runner: emptySims })).rejects.toThrow(
      /No booted iOS simulator/,
    );
  });

  test("captures Android emulator logcat with automatic simulator provenance and blocks device spoofing", async () => {
    const androidLog = [
      `${VENULE_BENCH_META_PREFIX} ${JSON.stringify({
        protocol: 1,
        source: "simulator",
        frame_budget_us: 16667,
        capture: {
          platform: "android",
          device: "sdk_gphone64_arm64",
          os_version: "15",
          app: "dev.venule.counter",
          build_mode: "debug",
          clock: "clock_monotonic",
          captured_at: "2026-12-23T16:40:00Z",
        },
      })}`,
      `${VENULE_BENCH_EVENT_PREFIX} {"kind":"launch","at_us":100000}`,
      `${VENULE_BENCH_EVENT_PREFIX} {"kind":"resume","at_us":115000}`,
      `${VENULE_BENCH_EVENT_PREFIX} {"kind":"frame","at_us":120000,"presented_us":129000}`,
      `${VENULE_BENCH_EVENT_PREFIX} {"kind":"memory","at_us":129500,"bytes":33554432}`,
    ].join("\n");

    const runner: CommandRunner = async (cmd) => {
      if (cmd[1] === "devices") return ok("List of devices attached\nemulator-5554          device product:sdk_gphone64_arm64\n");
      if (cmd[3] === "shell") return ok("sdk_gphone64_arm64\n15\n1\n1\nemulator\n");
      if (cmd[3] === "logcat") return ok(androidLog);
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const captured = await captureAndroidTrace({
      root,
      platform: "android",
      runner,
      env: {},
    });

    expect(captured.target).toEqual({
      platform: "android",
      target: "emulator-5554",
      detected_source: "simulator",
      device: "sdk_gphone64_arm64",
      os_version: "15",
      channel: "adb-logcat",
    });
    expect(captured.ingestion.trace.source).toBe("simulator");

    // Refuses to label an emulator as a physical device
    await expect(
      captureAndroidTrace({
        root,
        platform: "android",
        provenance: { source: "device" },
        runner,
        env: {},
      }),
    ).rejects.toThrow(/Provenance conflict/);
  });

  test("captures physical Android hardware via adb dumpsys framestats + meminfo with device provenance", async () => {
    const gfx = [
      "---PROFILEDATA---",
      "Flags,IntendedVsync,Vsync,OldestInputEvent,NewestInputEvent,HandleInputStart,AnimationStart,PerformTraversalsStart,DrawStart,SyncQueued,SyncStart,IssueDrawCommandsStart,SwapBuffers,FrameCompleted,",
      "0,2000050000000,2000050100000,2000045000000,2000046000000,2000050500000,2000051000000,2000051500000,2000052000000,2000053000000,2000053500000,2000054000000,2000056000000,2000058000000,",
      "---PROFILEDATA---",
    ].join("\n");
    const mem = "TOTAL PSS:   40960            TOTAL RSS:   81920       TOTAL SWAP PSS:        0\n";

    const runner: CommandRunner = async (cmd) => {
      if (cmd[1] === "devices") return ok("List of devices attached\nR5CW000123             device model:Pixel_9\n");
      if (cmd[3] === "shell" && cmd[4]?.startsWith("printf")) return ok("Pixel 9\n15\n0\n0\nnosdcard\n");
      if (cmd[3] === "shell" && cmd[4] === "dumpsys" && cmd[5] === "gfxinfo") return ok(gfx);
      if (cmd[3] === "shell" && cmd[4] === "dumpsys" && cmd[5] === "meminfo") return ok(mem);
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const captured = await captureAndroidTrace({
      root,
      platform: "android",
      format: "android-framestats",
      launchAtNs: 2_000_000_000_000n,
      provenance: { build_mode: "release", frame_budget_us: 8333 },
      runner,
      now: () => new Date("2026-12-23T16:45:00Z"),
      env: {},
    });

    expect(captured.target).toEqual({
      platform: "android",
      target: "R5CW000123",
      detected_source: "device",
      device: "Pixel 9",
      os_version: "15",
      channel: "adb-framestats",
    });
    expect(captured.ingestion.trace.source).toBe("device");
    expect(captured.ingestion.trace.capture).toMatchObject({
      platform: "android",
      device: "Pixel 9",
      os_version: "15",
      app: "dev.venule.counter",
      build_mode: "release",
      clock: "clock_monotonic",
    });
  });
});

describe("venule bench --ingest CLI workflow", () => {
  test("ingests host logs, writes normalized trace JSON, and passes a non-synthetic simulator threshold gate", async () => {
    const temp = await mkdtemp(join(tmpdir(), "venule-bench-ingest-"));
    try {
      const rawLogPath = join(temp, "ios-sim.log");
      const traceOutPath = join(temp, "ios-sim.trace.json");
      const reportOutPath = join(temp, "ios-sim.report.json");
      const artifactPath = join(temp, "counter.app.bin");
      const policyPath = join(temp, "ios-sim.thresholds.json");

      await Bun.write(rawLogPath, iosTraceLog());
      await Bun.write(artifactPath, "x".repeat(4096));
      await Bun.write(
        policyPath,
        JSON.stringify({
          protocol: 1,
          label: "ios-simulator-smoke",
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
            "binary_size.value": { max: 16384 },
          },
        }),
      );

      const first =
        await Bun.$`node ${entry} bench --ingest ${rawLogPath} --trace-out ${traceOutPath} --artifact ${artifactPath} --thresholds ${policyPath} --out ${reportOutPath} --json`
          .quiet()
          .nothrow();
      expect(first.exitCode).toBe(0);
      const payload = JSON.parse(first.stdout.toString()) as {
        ok: boolean;
        source: string;
        complete: boolean;
        capture: { platform: string; device: string };
        ingestion: { format: string; events_ingested: number; trace_output: string };
        evaluation: { passed: boolean; synthetic: boolean };
      };
      expect(payload.ok).toBe(true);
      expect(payload.source).toBe("simulator");
      expect(payload.complete).toBe(true);
      expect(payload.capture.platform).toBe("ios");
      expect(payload.capture.device).toBe("iPhone 17 Pro Max");
      expect(payload.ingestion.format).toBe("host-jsonl");
      expect(payload.ingestion.events_ingested).toBe(7);
      expect(payload.ingestion.trace_output).toBe(traceOutPath);
      expect(payload.evaluation.passed).toBe(true);
      expect(payload.evaluation.synthetic).toBe(false);

      // The written normalized trace round-trips through `venule bench --trace` with baseline comparison
      const replay =
        await Bun.$`node ${entry} bench --trace ${traceOutPath} --artifact ${artifactPath} --baseline ${reportOutPath} --thresholds ${policyPath} --fail-on-regression --json`
          .quiet()
          .nothrow();
      expect(replay.exitCode).toBe(0);
      const replayPayload = JSON.parse(replay.stdout.toString()) as {
        ok: boolean;
        comparison: { comparable: boolean; regressed: string[] };
      };
      expect(replayPayload.ok).toBe(true);
      expect(replayPayload.comparison.comparable).toBe(true);
      expect(replayPayload.comparison.regressed).toEqual([]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("rejects invalid ingestion combinations and provenance spoofing via CLI", async () => {
    const temp = await mkdtemp(join(tmpdir(), "venule-bench-ingest-err-"));
    try {
      const rawLogPath = join(temp, "ios-sim.log");
      await Bun.write(rawLogPath, iosTraceLog());

      const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
        ["E_BENCH_INPUT", ["--trace", "tools/bench/fixtures/counter.trace.json", "--ingest", rawLogPath]],
        ["E_BENCH_INPUT", ["--ingest", rawLogPath, "--capture", "ios"]],
        ["E_BENCH_INPUT", ["--ingest", rawLogPath, "--source", "synthetic"]],
        ["E_BENCH_INPUT", ["--trace", "tools/bench/fixtures/counter.trace.json", "--trace-out", join(temp, "t.json")]],
        ["E_BENCH_INPUT", ["--capture", "android", "--log-window", "5m"]],
        ["E_BENCH_INPUT", ["--capture", "android", "--meminfo", rawLogPath]],
        ["E_BENCH_INGEST", ["--ingest", rawLogPath, "--source", "device"]],
        ["E_BENCH_OUTPUT", ["--ingest", rawLogPath, "--trace-out", rawLogPath]],
      ];

      for (const [expectedCode, args] of cases) {
        const res = await Bun.$`node ${entry} bench ${args} --json`.quiet().nothrow();
        expect(res.exitCode).toBe(2);
        const body = JSON.parse(res.stdout.toString()) as { ok: boolean; code: string };
        expect(body.ok).toBe(false);
        expect(body.code).toBe(expectedCode);
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
