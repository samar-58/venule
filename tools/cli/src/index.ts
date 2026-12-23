import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { validateModuleSchema, type ModuleSchema } from "../../../runtime/bridge/src/index.ts";
import { BenchError, benchmark, validateTrace, type BenchTrace } from "../../bench/src/index.ts";
import { generateArtifacts } from "../../codegen/src/index.ts";

const root = join(import.meta.dir, "../../..");

function output(value: unknown, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  console.log(value);
}

async function loadModuleSchemas(): Promise<ModuleSchema[]> {
  const modulesDirectory = join(root, "modules");
  const moduleNames = (await readdir(modulesDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const schemas: ModuleSchema[] = [];
  for (const moduleName of moduleNames) {
    const path = join(modulesDirectory, moduleName, "module.json");
    const schema = await Bun.file(path).json();
    schemas.push(validateModuleSchema(schema));
  }
  return schemas;
}

async function loadModuleSchema(path: string): Promise<ModuleSchema> {
  return validateModuleSchema(await Bun.file(path).json());
}

function optionValue(args: readonly string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  return typeof value === "string" ? value : fallback;
}

async function trackedFiles(): Promise<string[]> {
  try {
    const result = await Bun.$`git -C ${root} ls-files`.text();
    return result.split("\n").map((file) => file.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function forbiddenTrackedFiles(files: readonly string[]): string[] {
  const blocked = /(^|\/)(AGENTS\.md|docs|reference|notes)(\/|$)|\.(md|mdx|rst|adoc)$/i;
  return files.filter((file) => blocked.test(file));
}

async function doctor(json: boolean): Promise<number> {
  const modules = await loadModuleSchemas();
  const blockedFiles = forbiddenTrackedFiles(await trackedFiles());
  const toolchain = await Bun.file(join(root, "blood-toolchain.toml")).text();
  const generated = modules.every((module) => Object.values(generateArtifacts(module)).every((content) => content.length > 0));
  const checks = [
    { name: "manifest", ok: await Bun.file(join(root, "blood.mobile.toml")).exists() },
    { name: "blood_package", ok: await Bun.file(join(root, "package.blood")).exists() && await Bun.file(join(root, "package.lock")).exists() },
    { name: "toolchain_pin", ok: /revision\s*=\s*"[0-9a-f]{40}"/.test(toolchain) },
    { name: "module_schemas", ok: modules.length > 0, count: modules.length },
    { name: "codegen", ok: generated },
    { name: "blood_compiler", ok: bloodCompiler() !== undefined, detail: "optional during bootstrap" },
    { name: "repository_hygiene", ok: blockedFiles.length === 0, blocked_files: blockedFiles },
  ];
  const result = {
    ok: checks.every((check) => check.ok || check.name === "blood_compiler"),
    project: "blood-mobile",
    checks,
  };
  output(result, json);
  return result.ok ? 0 : 1;
}

async function inspect(json: boolean): Promise<number> {
  const modules = await loadModuleSchemas();
  output(
    {
      protocol: 1,
      renderer: "blood.pkg.ui",
      hostBoundary: "typed-c-abi",
      modules: modules.map((module) => ({
        name: module.name,
        version: module.version,
        operations: module.operations.map((operation) => operation.name),
        platforms: module.platforms,
      })),
    },
    json,
  );
  return 0;
}

async function codegen(args: readonly string[], json: boolean): Promise<number> {
  const modulePath = optionValue(args, "--module", join(root, "modules/haptics/module.json"));
  const schema = await loadModuleSchema(modulePath);
  const artifacts = generateArtifacts(schema);
  const outputDirectory = args.includes("--out") ? optionValue(args, "--out", "") : "";

  if (outputDirectory.length > 0) {
    const directory = outputDirectory.startsWith("/") ? outputDirectory : join(root, outputDirectory);
    await mkdir(directory, { recursive: true });
    await Bun.write(join(directory, `${schema.name}.blood`), artifacts.blood);
    await Bun.write(join(directory, `${schema.name}.h`), artifacts.header);
    await Bun.write(join(directory, `${schema.name}.swift`), artifacts.swift);
    await Bun.write(join(directory, `${schema.name}.kt`), artifacts.kotlin);
    await Bun.write(join(directory, `${schema.name}.fake.blood`), artifacts.fake);
  }

  output(
    {
      ok: true,
      module: schema.name,
      output_directory: outputDirectory || null,
      artifacts: Object.fromEntries(
        Object.entries(artifacts).map(([name, content]) => [name, { bytes: Buffer.byteLength(content), content }]),
      ),
    },
    json,
  );
  return 0;
}

function bloodCompiler(): string | undefined {
  const configured = Bun.env.BLOOD_BIN;
  return configured && configured.length > 0 ? configured : Bun.which("blood") ?? undefined;
}

function parsedCompilerOutput(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

async function build(args: readonly string[], json: boolean): Promise<number> {
  const compiler = bloodCompiler();
  if (compiler === undefined) {
    output(
      {
        ok: false,
        code: "E_COMPILER_UNAVAILABLE",
        message: "Blood compiler not found. Install the pinned toolchain or set BLOOD_BIN.",
      },
      json,
    );
    return 2;
  }

  const outputPath = optionValue(args, "--out", join(root, "build/blood-mobile-counter"));
  const artifactPath = outputPath.startsWith("/") ? outputPath : join(root, outputPath);
  const process = Bun.spawn([compiler, "--json", "build", "--frozen", "-o", artifactPath], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  const result = {
    ok: exitCode === 0,
    command: "build",
    compiler,
    artifact: artifactPath,
    compiler_result: parsedCompilerOutput(stdout),
    stderr: stderr.trim() || null,
  };
  if (json) {
    output(result, true);
  } else {
    if (stdout.trim().length > 0) console.log(stdout.trim());
    if (stderr.trim().length > 0) console.error(stderr.trim());
    console.log(result.ok ? `Built ${artifactPath}` : `Blood build failed with exit code ${exitCode}`);
  }
  return result.ok ? 0 : exitCode || 1;
}

function benchPath(args: readonly string[], name: string): string | undefined {
  if (!args.includes(name)) return undefined;
  const value = optionValue(args, name, "");
  if (value.length === 0 || value.startsWith("--")) {
    throw new BenchError("E_BENCH_INPUT", `${name} requires a path`);
  }
  return value.startsWith("/") ? value : join(root, value);
}

async function loadTrace(path: string): Promise<BenchTrace> {
  let value: unknown;
  try {
    value = await Bun.file(path).json();
  } catch {
    throw new BenchError("E_BENCH_TRACE", `Trace is not readable JSON: ${path}`);
  }
  return validateTrace(value);
}

async function artifactSize(path: string): Promise<number> {
  const artifact = await stat(path).catch(() => undefined);
  if (!artifact?.isFile()) {
    throw new BenchError("E_BENCH_ARTIFACT", `Artifact is not a file: ${path}`);
  }
  return artifact.size;
}

async function bench(args: readonly string[], json: boolean): Promise<number> {
  try {
    const tracePath = benchPath(args, "--trace");
    const artifactPath = benchPath(args, "--artifact");
    if (tracePath === undefined && artifactPath === undefined) {
      throw new BenchError("E_BENCH_INPUT", "Provide --trace, --artifact, or both");
    }
    const report = benchmark({
      trace: tracePath === undefined ? undefined : await loadTrace(tracePath),
      artifactBytes: artifactPath === undefined ? undefined : await artifactSize(artifactPath),
    });
    output({ ok: true, command: "bench", ...report }, json);
    return 0;
  } catch (error) {
    if (!(error instanceof BenchError)) throw error;
    output({ ok: false, command: "bench", code: error.code, message: error.message }, json);
    return 2;
  }
}

interface ReleaseCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

function isReleaseVersion(value: unknown): value is string {
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value);
}

async function releaseCheck(json: boolean): Promise<number> {
  const rootPackage = (await Bun.file(join(root, "package.json")).json()) as { version?: unknown };
  const modules = await loadModuleSchemas();
  const workspacePackagePaths = [
    "runtime/bridge/package.json",
    "tools/bench/package.json",
    "tools/cli/package.json",
    "tools/codegen/package.json",
    "modules/haptics/package.json",
  ];
  const workspaceVersions = await Promise.all(
    workspacePackagePaths.map(async (path) => {
      const packageJson = (await Bun.file(join(root, path)).json()) as { version?: unknown };
      return { path, version: packageJson.version };
    }),
  );
  const version = rootPackage.version;
  const checks: ReleaseCheck[] = [
    {
      name: "semantic_version",
      ok: isReleaseVersion(version),
      detail: typeof version === "string" ? version : "missing root package version",
    },
    {
      name: "workspace_versions",
      ok: isReleaseVersion(version) && workspaceVersions.every((entry) => entry.version === version),
      detail: workspaceVersions
        .map((entry) => `${entry.path}=${typeof entry.version === "string" ? entry.version : "missing"}`)
        .join(", "),
    },
    {
      name: "license",
      ok: await Bun.file(join(root, "LICENSE")).exists(),
    },
    {
      name: "mobile_manifest",
      ok: await Bun.file(join(root, "blood.mobile.toml")).exists(),
    },
    {
      name: "blood_package",
      ok: await Bun.file(join(root, "package.blood")).exists() && await Bun.file(join(root, "package.lock")).exists(),
    },
    {
      name: "toolchain_pin",
      ok: /revision\s*=\s*"[0-9a-f]{40}"/.test(await Bun.file(join(root, "blood-toolchain.toml")).text()),
    },
    {
      name: "module_codegen",
      ok: modules.every((module) => {
        const first = generateArtifacts(module);
        const second = generateArtifacts(module);
        return JSON.stringify(first) === JSON.stringify(second) && Object.values(first).every((content) => content.length > 0);
      }),
      detail: `${modules.length} module${modules.length === 1 ? "" : "s"}`,
    },
  ];
  const result = {
    ok: checks.every((check) => check.ok),
    project: "blood-mobile",
    version: isReleaseVersion(version) ? version : null,
    checks,
  };
  output(result, json);
  return result.ok ? 0 : 1;
}

async function main(): Promise<number> {
  const [command = "doctor", ...args] = Bun.argv.slice(2);
  const json = args.includes("--json");

  if (command === "doctor") return doctor(json);
  if (command === "inspect") return inspect(json);
  if (command === "codegen") return codegen(args, json);
  if (command === "build") return build(args, json);
  if (command === "bench") return bench(args, json);
  if (command === "release") return releaseCheck(json);
  output({ ok: false, code: "E_COMMAND", message: `Unknown command: ${command}` }, json);
  return 2;
}

process.exitCode = await main();
