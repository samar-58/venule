import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateAndroidHost } from "./android.ts";

describe("bm CLI", () => {
  test("initializes a deterministic, complete project scaffold without overwriting", async () => {
    const temp = await mkdtemp(join(tmpdir(), "blood-init-"));
    try {
      const first = join(temp, "first-app");
      const second = join(temp, "second-app");
      const firstResult = await Bun.$`node ${import.meta.dir}/index.ts init --out ${first} --name sample-app --json`.text();
      const secondResult = await Bun.$`node ${import.meta.dir}/index.ts init ${second} --name sample-app --json`.text();
      const firstPayload = JSON.parse(firstResult) as { ok: boolean; project: string; files: string[] };
      const secondPayload = JSON.parse(secondResult) as { ok: boolean; files: string[] };

      expect(firstPayload.ok).toBe(true);
      expect(firstPayload.project).toBe("sample-app");
      expect(secondPayload.files).toEqual(firstPayload.files);
      for (const relative of firstPayload.files) {
        expect(await Bun.file(join(first, relative)).exists()).toBe(true);
        expect(await Bun.file(join(second, relative)).exists()).toBe(true);
        expect(await Bun.file(join(first, relative)).text()).toBe(await Bun.file(join(second, relative)).text());
      }
      expect(await Bun.file(join(first, "blood.mobile.toml")).text()).toContain('entry = "examples/sample_app/main.blood"');
      expect(await Bun.file(join(first, "package.blood")).text()).toContain('entry: "blood_mobile.sample_app.main"');
      expect(await Bun.file(join(first, "hosts/android/AndroidManifest.xml")).text()).toContain('package="dev.bloodmobile.sample_app"');
      const androidHost = await validateAndroidHost(first);
      expect(androidHost.ok).toBe(true);
      expect(androidHost.errors).toEqual([]);

      // Commands act on the project they run from, not on the Blood Mobile checkout.
      const nested = join(first, "examples");
      const inspected = await Bun.$`node ${import.meta.dir}/index.ts inspect --json`.cwd(nested).json();
      expect(inspected.hosts.android.applicationId).toBe("dev.bloodmobile.sample_app");
      const doctor = await Bun.$`node ${import.meta.dir}/index.ts doctor --json`.cwd(first).json();
      expect(doctor).toMatchObject({ ok: true, project: "sample-app" });

      // Everything ios/build.sh and the Android stage read has to be in the scaffold.
      for (const path of ["ios/main.m", "ios/Info.plist", "examples/sample_app/ios.blood", "hosts/android/app_host.c", "hosts/android/bench_trace.h", "examples/host/text_input.blood", "hosts/android/vulkan_android.patch", "hosts/android/dev/loader.c"]) {
        expect(firstPayload.files).toContain(path);
      }
      expect(await Bun.file(join(first, "ios/Info.plist")).text()).toContain("dev.bloodmobile.sample-app");
      expect(await Bun.file(join(first, ".gitignore")).text()).not.toContain("*.md");

      const repeat = await Bun.$`node ${import.meta.dir}/index.ts init --out ${first} --json`.quiet().nothrow();
      expect(repeat.exitCode).toBe(2);
      expect(JSON.parse(repeat.stdout.toString())).toMatchObject({ ok: false, code: "E_INIT_EXISTS" });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("rejects invalid init names before creating a target", async () => {
    const temp = await mkdtemp(join(tmpdir(), "blood-init-invalid-"));
    try {
      const target = join(temp, "invalid");
      const result = await Bun.$`node ${import.meta.dir}/index.ts init --out ${target} --name SampleApp --json`.quiet().nothrow();
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: false, code: "E_INIT_NAME" });
      expect(await Bun.file(target).exists()).toBe(false);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("has a machine-readable entry point with symmetric iOS and Android host metadata", async () => {
    const result = await Bun.$`node ${import.meta.dir}/index.ts inspect --json`.text();
    const payload = JSON.parse(result) as {
      protocol: number;
      renderer: string;
      hosts: {
        ios: { bundleIdentifier: string; deploymentTarget: string; renderer: string };
        android: { applicationId: string; renderer: string };
      };
    };
    expect(payload.protocol).toBe(1);
    expect(payload.renderer).toBe("blood.pkg.ui");
    expect(payload.hosts.ios.bundleIdentifier).toBe("dev.bloodmobile.counter");
    expect(payload.hosts.ios.deploymentTarget).toBe("17.0");
    expect(payload.hosts.ios.renderer).toBe("blood.pkg.ui.ios.metal");
    expect(payload.hosts.android.applicationId).toBe("dev.bloodmobile.counter");
  });

  test("exposes deterministic module artifacts targeting Blood, Objective-C, Java, and TestPhone", async () => {
    const result = await Bun.$`node ${import.meta.dir}/index.ts codegen --json`.text();
    const payload = JSON.parse(result) as {
      ok: boolean;
      module: string;
      artifacts: {
        blood: { content: string };
        objc: { content: string };
        java: { content: string };
        fake: { content: string };
      };
    };
    expect(payload.ok).toBe(true);
    expect(payload.module).toBe("Haptics");
    expect(payload.artifacts.blood.content).toContain("pub fn Phone.haptic");
    expect(payload.artifacts.objc.content).toContain('PhoneRegister(@"device.haptic"');
    expect(payload.artifacts.java.content).toContain("public static void haptic(Call call)");
    expect(payload.artifacts.fake.content).toContain("pub fn answer_haptic");
  });

  test("checks public release metadata", async () => {
    const result = await Bun.$`node ${import.meta.dir}/index.ts release --json`.text();
    const payload = JSON.parse(result) as {
      ok: boolean;
      version: string;
      checks: Array<{ name: string; ok: boolean; detail?: string }>;
    };
    expect(payload.ok).toBe(true);
    expect(payload.version).toBe("0.0.1");
    expect(payload.checks.every((check) => check.ok)).toBe(true);
    expect(payload.checks.find((check) => check.name === "bench_harness")?.detail).toContain("synthetic");
  });

  test("dry-run release emits checksummed host artifacts and can write a manifest", async () => {
    const temp = await mkdtemp(join(tmpdir(), "blood-release-"));
    try {
      const manifestPath = join(temp, "release-manifest.json");
      const result = await Bun.$`node ${import.meta.dir}/index.ts release --dry-run --out ${manifestPath} --json`.text();
      const payload = JSON.parse(result) as {
        ok: boolean;
        dry_run: boolean;
        manifest_path: string;
        manifest: { artifacts: Array<{ name: string; files: Array<{ sha256: string }> }> };
      };
      expect(payload.ok).toBe(true);
      expect(payload.dry_run).toBe(true);
      expect(payload.manifest_path).toBe(manifestPath);
      expect(await Bun.file(manifestPath).exists()).toBe(true);
      expect(payload.manifest.artifacts.map((artifact) => artifact.name)).toEqual([
        "blood-mobile-source",
        "blood-mobile-ios-host",
        "blood-mobile-android-host",
      ]);
      expect(payload.manifest.artifacts.every((artifact) => artifact.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256)))).toBe(true);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("reports a structured compiler setup error", async () => {
    const result = await Bun.$`env -u BLOOD_BIN HOME=/nonexistent PATH=/usr/bin:/bin ${Bun.which("node")} ${import.meta.dir}/index.ts build --json`.quiet().nothrow();
    const payload = JSON.parse(result.stdout.toString()) as { ok: boolean; code: string };
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe("E_COMPILER_UNAVAILABLE");
  });

  test("reports benchmark metrics from a trace and artifact", async () => {
    const trace = "tools/bench/fixtures/counter.trace.json";
    const artifact = `${import.meta.dir}/index.ts`;
    const result = await Bun.$`node ${import.meta.dir}/index.ts bench --trace ${trace} --artifact ${artifact} --json`.text();
    const payload = JSON.parse(result) as {
      ok: boolean;
      source: string;
      complete: boolean;
      metrics: { startup: { value: number }; binary_size: { value: number } };
    };
    expect(payload.ok).toBe(true);
    expect(payload.source).toBe("synthetic");
    expect(payload.complete).toBe(true);
    expect(payload.metrics.startup.value).toBe(61000);
    expect(payload.metrics.binary_size.value).toBe(Bun.file(artifact).size);
  });

  test.each([
    ["E_BENCH_INPUT", []],
    ["E_BENCH_INPUT", ["--trace"]],
    ["E_BENCH_INPUT", ["--baseline"]],
    ["E_BENCH_INPUT", ["--thresholds"]],
    ["E_BENCH_INPUT", ["--out"]],
    ["E_BENCH_INPUT", ["--trace", "tools/bench/fixtures/counter.trace.json", "--fail-on-regression"]],
    ["E_BENCH_TRACE", ["--trace", "missing.trace.json"]],
    ["E_BENCH_TRACE", ["--trace", "package.json"]],
    ["E_BENCH_ARTIFACT", ["--artifact", "tools"]],
    ["E_BENCH_BASELINE", ["--trace", "tools/bench/fixtures/counter.trace.json", "--baseline", "missing.baseline.json"]],
    ["E_BENCH_BASELINE", ["--trace", "tools/bench/fixtures/counter.trace.json", "--baseline", "package.json"]],
    ["E_BENCH_THRESHOLDS", ["--trace", "tools/bench/fixtures/counter.trace.json", "--thresholds", "missing.thresholds.json"]],
    ["E_BENCH_THRESHOLDS", ["--trace", "tools/bench/fixtures/counter.trace.json", "--thresholds", "package.json"]],
  ])("reports structured benchmark error %s for %p", async (code, args) => {
    const result = await Bun.$`node ${import.meta.dir}/index.ts bench ${args} --json`.quiet().nothrow();
    const payload = JSON.parse(result.stdout.toString()) as { ok: boolean; code: string };
    expect(result.exitCode).toBe(2);
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe(code);
  });

  test("passes synthetic baseline and threshold gate and round-trips --out reports", async () => {
    const trace = "tools/bench/fixtures/counter.trace.json";
    const baseline = "tools/bench/fixtures/counter.baseline.synthetic.json";
    const thresholds = "tools/bench/fixtures/counter.thresholds.synthetic.json";

    const gateResult =
      await Bun.$`node ${import.meta.dir}/index.ts bench --trace ${trace} --baseline ${baseline} --thresholds ${thresholds} --json`.text();
    const gatePayload = JSON.parse(gateResult) as {
      ok: boolean;
      source: string;
      comparison: { comparable: boolean; regressed: string[] };
      evaluation: { passed: boolean; synthetic: boolean; checks_failed: number };
    };
    expect(gatePayload.ok).toBe(true);
    expect(gatePayload.source).toBe("synthetic");
    expect(gatePayload.comparison.comparable).toBe(true);
    expect(gatePayload.comparison.regressed).toEqual([]);
    expect(gatePayload.evaluation.passed).toBe(true);
    expect(gatePayload.evaluation.synthetic).toBe(true);
    expect(gatePayload.evaluation.checks_failed).toBe(0);

    const temp = await mkdtemp(join(tmpdir(), "blood-bench-cli-"));
    try {
      const savedBaseline = join(temp, "baseline.json");
      const smallArtifact = join(temp, "small.bin");
      const biggerArtifact = join(temp, "bigger.bin");
      await Bun.write(smallArtifact, "1234");
      await Bun.write(biggerArtifact, "12345678");

      const saveResult =
        await Bun.$`node ${import.meta.dir}/index.ts bench --trace ${trace} --artifact ${smallArtifact} --out ${savedBaseline} --json`.text();
      expect((JSON.parse(saveResult) as { ok: boolean }).ok).toBe(true);

      const noRegression =
        await Bun.$`node ${import.meta.dir}/index.ts bench --trace ${trace} --artifact ${smallArtifact} --baseline ${savedBaseline} --fail-on-regression --json`.quiet().nothrow();
      expect(noRegression.exitCode).toBe(0);

      const regressed =
        await Bun.$`node ${import.meta.dir}/index.ts bench --trace ${trace} --artifact ${biggerArtifact} --baseline ${savedBaseline} --fail-on-regression --json`.quiet().nothrow();
      const regressedPayload = JSON.parse(regressed.stdout.toString()) as {
        ok: boolean;
        code: string;
        comparison: { regressed: string[] };
      };
      expect(regressed.exitCode).toBe(1);
      expect(regressedPayload.ok).toBe(false);
      expect(regressedPayload.code).toBe("E_BENCH_REGRESSION");
      expect(regressedPayload.comparison.regressed).toEqual(["binary_size.value"]);

      const strictDevicePolicy = join(temp, "device.thresholds.json");
      await Bun.write(
        strictDevicePolicy,
        JSON.stringify({
          protocol: 1,
          label: "device-release-gate",
          synthetic: false,
          allowed_sources: ["device"],
          require_complete: true,
          metrics: { "startup.value": { max: 100000 } },
        }),
      );
      const gateFail =
        await Bun.$`node ${import.meta.dir}/index.ts bench --trace ${trace} --thresholds ${strictDevicePolicy} --json`.quiet().nothrow();
      const gateFailPayload = JSON.parse(gateFail.stdout.toString()) as {
        ok: boolean;
        code: string;
        evaluation: { passed: boolean; failures: Array<{ rule: string }> };
      };
      expect(gateFail.exitCode).toBe(1);
      expect(gateFailPayload.ok).toBe(false);
      expect(gateFailPayload.code).toBe("E_BENCH_GATE_FAILED");
      expect(gateFailPayload.evaluation.passed).toBe(false);
      expect(gateFailPayload.evaluation.failures.map((failure) => failure.rule)).toContain("allowed_sources");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
