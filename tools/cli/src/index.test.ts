import { describe, expect, test } from "bun:test";

describe("bm CLI", () => {
  test("has a machine-readable entry point", async () => {
    const result = await Bun.$`bun ${import.meta.dir}/index.ts inspect --json`.text();
    const payload = JSON.parse(result) as { protocol: number; renderer: string };
    expect(payload.protocol).toBe(1);
    expect(payload.renderer).toBe("blood.pkg.ui");
  });
});
