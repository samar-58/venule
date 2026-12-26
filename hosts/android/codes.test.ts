import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = import.meta.dir;
const classes = await mkdtemp(join(tmpdir(), "venule-codes-"));
afterAll(() => rm(classes, { recursive: true, force: true }));

function run(...command: string[]): { ok: boolean; output: string } {
  const done = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
  return { ok: done.success, output: done.stdout.toString() + done.stderr.toString() };
}

// macOS has a javac that only says there is no Java.
const hasJava = Bun.which("javac") !== null && run("javac", "-version").ok;

test.skipIf(!hasJava)("Android's code reader reads what a camera sees, and never something else", () => {
  const built = run("javac", "-encoding", "UTF-8", "--release", "11", "-Xlint:-options", "-d", classes,
    join(root, "../../framework/modules/live_camera/android/Codes.java"), join(root, "test/CodesTest.java"));
  expect(built.output).toBe("");
  const { ok, output } = run("java", "-cp", classes, "dev.venule.services.CodesTest", join(root, "test/qr.txt"));
  expect(ok).toBe(true);
  // The least of each that has to be read. A phone tries many times a second, so most is enough.
  const least: Record<string, number> = {
    "every version and mode": 1, "tilted by 45 degrees": 0.9, blurred: 0.9, "in the dark": 0.95, "washed out": 0.95,
    "light on dark": 0.95, barcodes: 0.95, "barcodes tilted by 45 degrees": 0.95, "small barcodes": 0.95, "barcodes in the dark": 0.9,
    "no code": 0,
  };
  const results = output.trim().split("\n").map((line) => line.split("|"));
  expect(results.map(([name]) => name!)).toEqual(Object.keys(least));
  for (const [name, read, count, wrong] of results) {
    expect({ name, wrong }).toEqual({ name, wrong: "0" });
    expect({ name, enough: Number(read) >= Number(count) * least[name!]! }).toEqual({ name, enough: true });
  }
}, 120_000);
