import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { validateModuleSchema, type ModuleSchema } from "../../../runtime/bridge/src/index.ts";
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
    { name: "toolchain_pin", ok: /revision\s*=\s*"[0-9a-f]{40}"/.test(toolchain) },
    { name: "module_schemas", ok: modules.length > 0, count: modules.length },
    { name: "codegen", ok: generated },
    { name: "blood_compiler", ok: Boolean(Bun.which("blood")), detail: "optional during bootstrap" },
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

async function main(): Promise<number> {
  const [command = "doctor", ...args] = Bun.argv.slice(2);
  const json = args.includes("--json");

  if (command === "doctor") return doctor(json);
  if (command === "inspect") return inspect(json);
  if (command === "codegen") return codegen(args, json);
  output({ ok: false, code: "E_COMMAND", message: `Unknown command: ${command}` }, json);
  return 2;
}

process.exitCode = await main();
