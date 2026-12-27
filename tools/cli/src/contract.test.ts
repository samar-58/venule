import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const entry = join(import.meta.dir, "index.ts");

async function venule(args: readonly string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(["node", entry, ...args], {
    cwd: root,
    env: { ...Bun.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("venule command contract", () => {
  test("is directly executable as the package bin", async () => {
    const result = await Bun.$`${entry} --version`.quiet();
    const manifest = (await Bun.file(join(root, "package.json")).json()) as { version: string };
    expect(result.stdout.toString().trim()).toBe(manifest.version);
  });

  test("documents every command in text and JSON help", async () => {
    const text = await venule(["--help"]);
    const json = await venule(["help", "--json"]);
    const names = (JSON.parse(json.stdout) as { commands: Array<{ name: string }> }).commands.map(({ name }) => name);
    expect([text.exitCode, json.exitCode]).toEqual([0, 0]);
    expect(names).toEqual(["doctor", "init", "check", "test", "upgrade", "add", "guide", "inspect", "codegen", "build", "run", "dev", "bench", "signing", "publish", "release"]);
    for (const name of names) expect(text.stdout).toContain(`  ${name} `);
  });

  test("shows command help instead of running the command", async () => {
    const result = await venule(["build", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--platform <host|android|ios>");

    const benchHelp = await venule(["bench", "--help"]);
    expect(benchHelp.exitCode).toBe(0);
    expect(benchHelp.stdout).toContain("--ingest <path>");
    expect(benchHelp.stdout).toContain("--capture <ios|android>");
    expect(benchHelp.stdout).toContain("--format <auto|host-jsonl|android-framestats>");
    expect(benchHelp.stdout).toContain("--source <simulator|device>");
    expect(benchHelp.stdout).toContain("--trace-out <path>");
    const testHelp = await venule(["test", "--help"]);
    expect(testHelp.stdout).toContain("--timeout <seconds>");
  });

  test("says in one sentence which topics the guide has", async () => {
    const { stdout, stderr, exitCode } = await venule(["guide", "bench"]);
    expect([stdout, exitCode]).toEqual(["", 2]);
    expect(stderr).toMatch(/^error\[E_USAGE\]: There is no topic called bench, only basics, .*\bspeed\b.*\.\n$/);
  });

  test.each([
    ["E_USAGE", ["guide", "bench"]],
    ["E_COMMAND", ["biuld"]],
    ["E_COMMAND", ["help", "biuld"]],
    ["E_USAGE", ["build", "--andriod"]],
    ["E_USAGE", ["build", "--platform", "windows"]],
    ["E_USAGE", ["build", "--verify-host"]],
    ["E_USAGE", ["build", "--android", "--platform=host"]],
    ["E_USAGE", ["build", "--android", "--platform=ios"]],
    ["E_USAGE", ["build", "--device"]],
    ["E_USAGE", ["dev", "--platform", "windows"]],
    ["E_USAGE", ["build", "--platform=ios", "--keystore", "release.keystore"]],
    ["E_USAGE", ["build", "--format", "aab"]],
    ["E_USAGE", ["build", "--platform=android", "--format", "ipa"]],
    ["E_USAGE", ["build", "--platform=ios", "--format", "aab"]],
    ["E_USAGE", ["signing"]],
    ["E_USAGE", ["signing", "--init-android", "a.ks", "--inspect-keystore", "b.ks"]],
    ["E_USAGE", ["build", "extra"]],
    ["E_USAGE", ["build", "--out", "a", "--out", "b"]],
    ["E_USAGE", ["codegen", "--out"]],
    ["E_USAGE", ["inspect", "--json=yes"]],
    ["E_BENCH_INPUT", ["bench", "--artefact", "package.json"]],
    ["E_MODULE_SCHEMA", ["codegen", "--module", "missing.json"]],
    ["E_MODULE_SCHEMA", ["codegen", "--module", "package.json"]],
  ])("rejects invalid input with %s for %p", async (code, args) => {
    const json = await venule([...args, "--json"]);
    expect(json.exitCode).toBe(2);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, code });

    const text = await venule(args);
    expect(text.exitCode).toBe(2);
    expect(text.stdout).toBe("");
    expect(text.stderr).toContain(`error[${code}]: `);
  });
});

describe("venule host builds", () => {
  let temp = "";
  let compiler = "";

  // Mirrors the pinned compiler: `build --frozen` is refused until `check` has accepted the sources.
  beforeAll(async () => {
    temp = await mkdtemp(join(tmpdir(), "venule-cli-"));
    compiler = join(temp, "blood");
    await Bun.write(
      compiler,
      `#!/bin/sh
state=$(dirname "$0")/accepted
shift
if [ "$1" = check ]; then
  if [ -n "$FAKE_CHECK_EXIT" ]; then echo '{"ok":false}'; exit "$FAKE_CHECK_EXIT"; fi
  touch "$state"
  echo '{"ok":true}'
  exit 0
fi
if [ "$1 $2 $3" != "build --frozen -o" ] || [ ! -f "$state" ]; then echo '{"error":"host_refused"}'; exit 1; fi
cat > "$4" <<'APP'
#!/bin/sh
echo "hello from app"
exit "\${FAKE_APP_EXIT:-0}"
APP
chmod +x "$4"
echo '{"ok":true}'
`,
    );
    await chmod(compiler, 0o755);
  });
  beforeEach(() => rm(join(temp, "accepted"), { force: true }));
  afterAll(() => rm(temp, { recursive: true, force: true }));

  function host(args: readonly string[], env: Record<string, string> = {}) {
    return venule([...args, "--out", join(temp, "app")], { BLOOD_BIN: compiler, ...env });
  }

  test("builds a fresh checkout by checking before the frozen build", async () => {
    const result = await host(["build", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, command: "build", artifact: join(temp, "app") });
  });

  test("reports compiler check failures without launching the app", async () => {
    const result = await host(["run", "--json"], { FAKE_CHECK_EXIT: "3" });
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      command: "run",
      code: "E_BLOOD_CHECK_FAILED",
      compiler_result: { ok: false },
    });
  });

  test("runs the app with only its own output on stdout", async () => {
    const result = await host(["run"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hello from app\n");
  });

  test("passes the app exit code through and captures it as JSON", async () => {
    const result = await host(["run", "--json"], { FAKE_APP_EXIT: "7" });
    expect(result.exitCode).toBe(7);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      command: "run",
      code: "E_APP_EXIT",
      app: { exit_code: 7, signal: null, stdout: "hello from app\n" },
    });
  });

  test("treats a BLOOD_BIN that does not exist as a missing compiler", async () => {
    const result = await host(["run", "--json"], { BLOOD_BIN: join(temp, "missing") });
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: "E_COMPILER_UNAVAILABLE" });
  });
});
