/**
 * The Blood packages an app uses besides `ui`. Android builds compile the app in a folder of their own, so what
 * package.blood asks for has to be there too: fetched packages by name, and those in the app's workspace as copies.
 */
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { bloodPackageList, parseBloodPackage, stripBloodComments } from "./manifest.ts";
import { type Env, readText, writeText } from "./sys.ts";

const NOT_COPIED = new Set([".blood", ".git", "build", "node_modules"]);

const workspaceOf = async (root: string): Promise<string | null> => {
  const path = join(root, "workspace.blood");
  return existsSync(path) ? readText(path) : null;
};

/** Where Blood keeps the packages it has fetched, each in a folder named after its hash. */
export function packageCache(env: Env = process.env): string {
  return join(env.BLOOD_CACHE_DIR || join(env.HOME ?? homedir(), ".cache/blood"), "v1/pkgs");
}

/** The compiler version an app is written for. In a workspace, Blood wants it in workspace.blood. */
export async function appToolchain(root: string): Promise<string | null> {
  const own = parseBloodPackage(await readText(join(root, "package.blood"))).toolchain;
  if (own !== null) return own;
  return /\btoolchain\s*:\s*"([^"]+)"/.exec(stripBloodComments((await workspaceOf(root)) ?? ""))?.[1] ?? null;
}

/** The folders of the other packages in the app's workspace. `packages/*` is one level, and `packages/**` all of them. */
export async function workspacePackages(root: string): Promise<string[]> {
  const workspace = await workspaceOf(root);
  const members = [...(workspace === null ? "" : bloodPackageList(workspace, "members") ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
  const found = new Set<string>();
  const inside = async (folder: string, deep: boolean): Promise<void> => {
    const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || NOT_COPIED.has(entry.name)) continue;
      const path = join(folder, entry.name);
      if (existsSync(join(root, path, "package.blood"))) found.add(path);
      if (deep) await inside(path, deep);
    }
  };
  for (const member of members) {
    const pattern = /^(?:(.*)\/)?(\*\*?)$/.exec(member);
    if (pattern) await inside(pattern[1] ?? ".", pattern[2] === "**");
    else if (join(member) !== "." && existsSync(join(root, member, "package.blood"))) found.add(join(member));
  }
  return [...found].sort();
}

/** Copies the workspace's packages into a stage, where the app was, so that every path between them still holds. */
export async function copyWorkspace(root: string, stageDir: string): Promise<void> {
  const packages = await workspacePackages(root);
  for (const folder of packages) {
    await rm(join(stageDir, folder), { recursive: true, force: true });
    const files = (await readdir(join(root, folder), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    for (const file of files) {
      const path = join(file.parentPath, file.name).slice(root.length + 1);
      if (path.split("/").some((part) => NOT_COPIED.has(part)) || path.endsWith("_tests.blood")) continue;
      await mkdir(dirname(join(stageDir, path)), { recursive: true });
      await cp(join(root, path), join(stageDir, path), { force: true });
    }
  }
  await writeWorkspace(root, stageDir, packages);
}

/** Writes the stage's workspace.blood, if the app has one. */
async function writeWorkspace(root: string, stageDir: string, packages: readonly string[]): Promise<void> {
  const workspace = await workspaceOf(root);
  if (workspace === null) return;
  const toolchain = await appToolchain(root);
  const grants = bloodPackageList(workspace, "grants");
  await writeText(join(stageDir, "workspace.blood"), [
    "Workspace {",
    ...(toolchain === null ? [] : [`    toolchain: "${toolchain}"`]),
    `    members: [${[".", ...packages].map((path) => `"${path}"`).join(", ")}]`,
    ...(grants === null ? [] : [`    grants: [${grants}]`]),
    "}",
    "",
  ].join("\n"));
}

/** What the staged package.blood says about packages: just what the app's says, to go with its package.lock. */
export function packageLists(packageBlood: string): string[] {
  return ["deps", "test_deps", "grants"].flatMap((list) => {
    const items = bloodPackageList(packageBlood, list);
    return items === null ? [] : [`    ${list}: [${items}]`];
  });
}
