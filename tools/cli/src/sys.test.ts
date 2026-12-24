import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFile, readText, run, which, writeText } from "./sys.ts";

test("reports a program's output, exit code and signal", async () => {
  expect(await run(["sh", "-c", "echo out; echo err >&2; exit 3"])).toEqual({ stdout: "out\n", stderr: "err\n", exitCode: 3, signal: null });
  expect(await run(["sh", "-c", "kill -TERM $$"])).toMatchObject({ exitCode: 143, signal: "SIGTERM" });
  await expect(run(["no-such-program-here"])).rejects.toThrow("no-such-program-here");
});

test("keeps characters whole when they arrive in separate pieces", async () => {
  // "é" is two bytes, sent apart.
  expect((await run(["sh", "-c", "printf '\\303'; sleep 0.05; printf '\\251'"])).stdout).toBe("é");
});

test("finds programs by name or absolute path", () => {
  const sh = which("sh");
  expect(sh).not.toBeNull();
  expect(which(sh ?? "")).toBe(sh);
  expect(which("no-such-program-here")).toBeNull();
  expect(which("/etc/hosts")).toBeNull();
});

test("creates the folders above a file, and doesn't call a folder a file", async () => {
  const temp = await mkdtemp(join(tmpdir(), "blood-sys-"));
  try {
    const path = join(temp, "a/b/c.txt");
    await writeText(path, "hi");
    expect(await readText(path)).toBe("hi");
    expect([await isFile(path), await isFile(join(temp, "a"))]).toEqual([true, false]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
