/**
 * The Blood packages an app uses besides `ui`. Android builds compile the app in a folder of their own, so what
 * package.blood asks for has to be there too: fetched packages by name, and those in the app's workspace as copies.
 */
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { bloodItems, bloodPackageList, parseBloodPackage, stripBloodComments } from "./manifest.ts";
import { type Env, readText, run, writeText } from "./sys.ts";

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

/** The app's own packages of Blood code, as a package.blood of their own. Null when it has none besides the framework's. */
export function ownPackages(current: string, ours: string, version: string | null): { readonly content: string | null; readonly complete: boolean } {
  const known = new Set(parseBloodPackage(ours).deps);
  const lists = ["deps", "test_deps", "grants"].flatMap((list) => {
    const items = bloodItems(bloodPackageList(current, list) ?? "").filter((item) => list !== "deps" || !known.has(/\bname\s*:\s*"([^"]+)"/.exec(item)?.[1] ?? ""));
    return items.length === 0 ? [] : [`    ${list}: [\n${items.map((item) => `        ${item}\n`).join("")}    ]\n`];
  });
  const content = lists.length === 0 ? null
    : `// The app's packages of Blood code. \`venule add\` adds one. The rest of the app's package is made by the build.\nPackage {\n    name: "app"\n${version === null ? "" : `    toolchain: "${version}"\n`}${lists.join("")}}\n`;
  const bare = (text: string) => ["deps", "test_deps", "grants"].reduce((left, list) => {
    const inside = bloodPackageList(left, list);
    return inside === null ? left : left.replace(inside, "").replace(new RegExp(`${list}\\s*:\\s*\\[\\s*\\]`), "");
  }, stripBloodComments(text)).replace(/toolchain\s*:\s*"[^"]*"/, "").replace(/\bsrc\s*:\s*"(?:examples|framework)"/, "").replace(/macos\s*:\s*Link\s*\{[^{}]*without_phone\.c[^{}]*\}/, "").replace(/\s+/g, " ").trim();
  return { content, complete: bare(current) === bare(ours) };
}

/** Adds one of Blood's own packages, or one from git, to an app. `root` is the whole project. */
export async function addPackage({ home, root }: { readonly home: string; readonly root: string }, compiler: string, name: string): Promise<void> {
  const before = await readText(join(root, "package.blood"));
  const { stdout, stderr, exitCode } = await run([compiler, "pkg", "add", name], { cwd: root });
  if (exitCode !== 0) throw new Error(stderr.trim() || stdout.trim());
  const locked = await run([compiler, "pkg", "lock"], { cwd: root });
  if (locked.exitCode !== 0) throw new Error(locked.stderr.trim() || locked.stdout.trim());
  if (home === root) return;
  const known = existsSync(join(home, "package.blood")) ? await readText(join(home, "package.blood")) : null;
  const added = await readText(join(root, "package.blood"));
  // What the app had is in both, so everything that isn't the framework's is asked for against the framework's alone.
  const framework = known === null ? before : withoutPackages(before, known);
  const { content } = ownPackages(added, framework, parseBloodPackage(added).toolchain);
  if (content === null) throw new Error(`${name} is there already.`);
  await writeText(join(home, "package.blood"), content);
  await writeText(join(home, "package.lock"), await readText(join(root, "package.lock")));
}

/** A package.blood without the packages another one asks for. */
function withoutPackages(whole: string, own: string): string {
  const names = new Set(parseBloodPackage(own).deps);
  return bloodItems(bloodPackageList(whole, "deps") ?? "").filter((item) => names.has(/\bname\s*:\s*"([^"]+)"/.exec(item)?.[1] ?? ""))
    .reduce((left, item) => left.replace(item, ""), whole);
}
