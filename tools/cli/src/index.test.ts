import { describe, expect, test } from "bun:test";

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

  test("reports a structured compiler setup error", async () => {
    const result = await Bun.$`env -u BLOOD_BIN PATH=/usr/bin:/bin ${process.execPath} ${import.meta.dir}/index.ts build --json`.quiet().nothrow();
    const payload = JSON.parse(result.stdout.toString()) as { ok: boolean; code: string };
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe("E_COMPILER_UNAVAILABLE");
  });
});
