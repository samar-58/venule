/** `venule check` and `venule test`: Blood's own, for an app's folder, which only has the app in it. */
import { fetchPackages, findBlood, missingBlood } from "../blood.ts";
import { undeclaredFeatures } from "../declare.ts";
import { parseMobileManifest } from "../manifest.ts";
import type { Project } from "../project.ts";
import { readText, run } from "../sys.ts";
import { join } from "node:path";

export interface CheckContext {
  readonly project: Project;
  readonly output: (value: unknown, json: boolean) => void;
}

interface Diagnosed {
  readonly ok?: boolean;
  readonly diagnostics?: readonly string[];
  readonly message?: string;
}

function parsed(text: string): Diagnosed {
  try {
    return JSON.parse(text) as Diagnosed;
  } catch {
    return { message: text.trim() };
  }
}

export async function runCheckCommand({ project, output }: CheckContext, json: boolean): Promise<number> {
  const { root } = project;
  const compiler = await findBlood();
  if (compiler === null) {
    output({ ok: false, command: "check", code: "E_COMPILER_UNAVAILABLE", message: await missingBlood(root) }, json);
    return 2;
  }
  await fetchPackages(root, compiler);
  const { stdout, stderr, exitCode } = await run([compiler, "--json", "check", "--all-errors"], { cwd: root });
  if (exitCode !== 0) {
    output({ ok: false, command: "check", code: "E_BLOOD_CHECK_FAILED", compiler_result: parsed(stdout), stderr: stderr.trim() || null }, json);
    return exitCode;
  }
  const missing = await undeclaredFeatures(root, parseMobileManifest(await readText(join(root, "venule.toml"))));
  if (missing.length > 0) {
    output({ ok: false, command: "check", code: "E_UNDECLARED", message: "The app uses something it doesn't declare.", errors: missing }, json);
    return 1;
  }
  output({ ok: true, command: "check" }, json);
  return 0;
}

export interface TestResult {
  readonly passed: number;
  readonly failed: number;
  /** What each failed test said. */
  readonly failures: readonly string[];
}

/** Reads what `blood test` prints: a line for each test, what failed under it, and the numbers at the end. */
export function readTests(text: string): TestResult | null {
  const totals = /^(?:ok )?listed=\d+ .*?\bpassed=(\d+) failed=(\d+) skipped=\d+ refused=(\d+)/m.exec(text);
  if (totals === null) return null;
  const parts = text.slice(0, totals.index).split(/^(?=\S.* \(depth \d+, \w+\) \S+$)/m);
  const nameOf = (part: string): string => {
    const heading = /^(.*?) \(depth.*$/m.exec(part)?.[1];
    return heading === undefined ? "" : heading.slice(heading.indexOf(".") + 1).trim();
  };
  const clean = (part: string): string => part
    .replace(/^(.*?) \(depth.*$/m, (_line, name: string) => name.slice(name.indexOf(".") + 1))
    .replace(/^\s*(?:backtrace:|#\d+ .*|rerun: .*|\(\))\n/gm, "")
    .replace(/#[0-9a-f]{12,}/g, "").trim();
  const failures = parts.filter((part) => /^\s+fail /m.test(part) || /\b(?:timed? out|timeout)\b/i.test(part)).map(clean);
  const refused = [...text.matchAll(/^refused [\s\S]*?(?=^refused |^(?:ok )?listed=)/gm)].map((match) => match[0].trim());
  const allFailures = [...failures, ...new Set(refused.map((part) => part.replace(/^refused .*?: (?=\[)/, "")))];
  const failed = Number(totals[2]) + Number(totals[3]);
  if (allFailures.length < failed) {
    const known = new Set(allFailures.map((failure) => failure.split("\n", 1)[0]));
    const candidates = [...parts.filter((part) => !/^\s+pass /m.test(part)), ...parts];
    for (const part of candidates) {
      const name = nameOf(part);
      if (name !== "" && !known.has(name)) {
        allFailures.push(`${name}\n  blood test failed without a diagnostic.`);
        known.add(name);
        if (allFailures.length >= failed) break;
      }
    }
    while (allFailures.length < failed) allFailures.push(`unknown test\n  blood test failed without a diagnostic.`);
  }
  return { passed: Number(totals[1]), failed, failures: allFailures };
}

export async function runTestCommand({ project, output }: CheckContext, only: string, timeout: string, json: boolean): Promise<number> {
  const { root } = project;
  const compiler = await findBlood();
  if (compiler === null) {
    output({ ok: false, command: "test", code: "E_COMPILER_UNAVAILABLE", message: await missingBlood(root) }, json);
    return 2;
  }
  await fetchPackages(root, compiler);
  const { stdout, stderr, exitCode } = await run([compiler, "test", "--show-output", ...(only === "" ? [] : ["-k", only]), ...(timeout === "" ? [] : ["--timeout", timeout])], { cwd: root });
  const result = readTests(`${stdout}\n${stderr}`);
  if (exitCode === 2 && (result === null || result.passed + result.failed === 0)) {
    output({ ok: false, command: "test", code: "E_NO_TESTS", message: only === "" ? 'The app has no tests yet. `test "what it checks" { .. }` can stand in any of its files.' : `No test has ${JSON.stringify(only)} in its name.` }, json);
    return 2;
  }
  if (result === null) {
    output({ ok: false, command: "test", code: "E_TESTS", message: `${stdout}\n${stderr}`.trim() }, json);
    return exitCode || 1;
  }
  const ok = exitCode === 0;
  output({ ok, command: "test", passed: result.passed, failed: result.failed, ...(ok ? {} : { code: "E_TESTS_FAILED", message: `${result.failed} of ${result.passed + result.failed} didn't pass:`, errors: result.failures }) }, json);
  return exitCode;
}
