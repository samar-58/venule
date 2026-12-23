import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { validateModuleSchema, type ModuleSchema } from "../../../runtime/bridge/src/index.ts";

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
  const result = {
    ok: blockedFiles.length === 0,
    project: "blood-mobile",
    checks: [
      { name: "manifest", ok: await Bun.file(join(root, "blood.mobile.toml")).exists() },
      { name: "module_schemas", ok: modules.length > 0, count: modules.length },
      { name: "blood_compiler", ok: Boolean(Bun.which("blood")), detail: "optional during bootstrap" },
      { name: "repository_hygiene", ok: blockedFiles.length === 0, blocked_files: blockedFiles },
    ],
  };
  result.ok = result.checks.every((check) => check.ok || check.name === "blood_compiler");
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

async function main(): Promise<number> {
  const [command = "doctor", ...args] = Bun.argv.slice(2);
  const json = args.includes("--json");

  if (command === "doctor") return doctor(json);
  if (command === "inspect") return inspect(json);
  output({ ok: false, code: "E_COMMAND", message: `Unknown command: ${command}` }, json);
  return 2;
}

process.exitCode = await main();
