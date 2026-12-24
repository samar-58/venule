/** Files and programs through Node's own modules, so the CLI needs nothing but Node to run. */
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

export type Env = Record<string, string | undefined>;

export interface RunOptions {
  readonly cwd?: string;
  readonly env?: Env;
  /** Gives the program this terminal instead of collecting what it prints. */
  readonly inherit?: boolean;
  /** Lets the program read from this terminal. */
  readonly stdin?: boolean;
  /** What the program reads instead. */
  readonly input?: string;
}

export interface RunResult {
  readonly stdout: string;
  readonly stderr: string;
  /** 128 plus the signal's number when a signal ended the program, as shells report it. */
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
}

export function readText(path: string): Promise<string> {
  return readFile(path, "utf8");
}

export async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readText(path)) as unknown;
}

/** Writes the file, creating the folders above it. */
export async function writeText(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

export async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The program's full path, or null. An absolute path is returned if it can be run. */
export function which(name: string): string | null {
  if (isAbsolute(name)) return isExecutable(name) ? name : null;
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(folder, name);
    if (folder !== "" && isExecutable(path)) return path;
  }
  return null;
}

/** Runs a program to its end. Rejects only when it cannot be started. */
export function run(command: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  const [program, ...args] = command;
  if (program === undefined) return Promise.reject(new Error("No program to run"));
  return new Promise((resolve, reject) => {
    const io = options.inherit ? "inherit" : "pipe";
    const child = spawn(program, args, {
      stdio: [options.input !== undefined ? "pipe" : options.stdin ? "inherit" : "ignore", io, io],
      env: options.env ?? process.env,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.stdin?.on("error", () => {}); // It stopped reading. Its exit code says whether that matters.
    child.stdin?.end(options.input);
    child.once("close", (code, signal) => {
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode: code ?? 128 + (signal === null ? 0 : osConstants.signals[signal]),
        signal,
      });
    });
  });
}
