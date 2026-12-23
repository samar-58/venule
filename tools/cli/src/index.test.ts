import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("bm CLI", () => {
  test("has a machine-readable entry point", async () => {
    const result = await Bun.$`bun ${import.meta.dir}/index.ts inspect --json`.text();
    const payload = JSON.parse(result) as { protocol: number; renderer: string };
    expect(payload.protocol).toBe(1);
    expect(payload.renderer).toBe("blood.pkg.ui");
  });

  test("exposes deterministic module artifacts", async () => {
    const result = await Bun.$`bun ${import.meta.dir}/index.ts codegen --json`.text();
    const payload = JSON.parse(result) as {
      ok: boolean;
      module: string;
      artifacts: { blood: { content: string } };
    };
    expect(payload.ok).toBe(true);
    expect(payload.module).toBe("Haptics");
    expect(payload.artifacts.blood.content).toContain("service Haptics");
  });

  test("checks public release metadata", async () => {
    const result = await Bun.$`bun ${import.meta.dir}/index.ts release --json`.text();
    const payload = JSON.parse(result) as {
      ok: boolean;
      version: string;
      checks: Array<{ name: string; ok: boolean }>;
    };
    expect(payload.ok).toBe(true);
    expect(payload.version).toBe("0.0.1");
    expect(payload.checks.every((check) => check.ok)).toBe(true);
  });

  test("dry-run release emits checksummed host artifacts and can write a manifest", async () => {
    const temp = await mkdtemp(join(tmpdir(), "blood-release-"));
    try {
      const manifestPath = join(temp, "release-manifest.json");
      const result = await Bun.$`bun ${import.meta.dir}/index.ts release --dry-run --out ${manifestPath} --json`.text();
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
    const result = await Bun.$`env -u BLOOD_BIN PATH=/usr/bin:/bin ${process.execPath} ${import.meta.dir}/index.ts build --json`.quiet().nothrow();
    const payload = JSON.parse(result.stdout.toString()) as { ok: boolean; code: string };
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe("E_COMPILER_UNAVAILABLE");
  });

  test("reports benchmark metrics from a trace and artifact", async () => {
    const trace = "tools/bench/fixtures/counter.trace.json";
    const artifact = `${import.meta.dir}/index.ts`;
    const result = await Bun.$`bun ${import.meta.dir}/index.ts bench --trace ${trace} --artifact ${artifact} --json`.text();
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
    ["E_BENCH_TRACE", ["--trace", "missing.trace.json"]],
    ["E_BENCH_TRACE", ["--trace", "package.json"]],
    ["E_BENCH_ARTIFACT", ["--artifact", "tools"]],
  ])("reports structured benchmark error %s for %p", async (code, args) => {
    const result = await Bun.$`bun ${import.meta.dir}/index.ts bench ${args} --json`.quiet().nothrow();
    const payload = JSON.parse(result.stdout.toString()) as { ok: boolean; code: string };
    expect(result.exitCode).toBe(2);
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe(code);
  });
});
