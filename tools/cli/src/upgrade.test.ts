import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaffoldProject } from "./init.ts";
import { parseBloodPackage } from "./manifest.ts";
import { isFile, readText, writeText } from "./sys.ts";
import { MERGE_FOLDER, upgradeProject } from "./upgrade.ts";

const repository = join(import.meta.dir, "../../..");
let temp = "";
/** A framework that can be changed, standing in for a newer release. */
let framework = "";
let app = "";

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "blood-upgrade-"));
  framework = join(temp, "framework");
  app = join(temp, "app");
  for (const path of [".gitattributes", "LICENSE", "blood-toolchain.toml", "package.blood", "package.lock", "examples/counter", "examples/host", "hosts/android", "ios"]) {
    await cp(join(repository, path), join(framework, path), { recursive: true });
  }
  await scaffoldProject({ root: framework, output: app, name: "sample-app", version: "0.1.0" });
});
afterEach(() => rm(temp, { recursive: true, force: true }));

const upgrade = (version = "0.2.0", dryRun = false) => upgradeProject({ toolRoot: framework, root: app, version, dryRun });
const edit = async (root: string, path: string, line: string) => writeText(join(root, path), `${await readText(join(root, path))}${line}\n`);

test("does nothing to an app that already has these files", async () => {
  expect(await upgrade("0.1.0")).toMatchObject({ added: [], updated: [], removed: [], merge: [] });
});

test("replaces, adds and removes files nobody edited, and leaves the app's own code alone", async () => {
  await edit(framework, "ios/main.m", "// new");
  await writeText(join(framework, "ios/PhoneNew.m"), "// new\n");
  await unlink(join(framework, "ios/PhoneMotion.m"));
  await edit(framework, "examples/counter/main.blood", "// new");
  const main = await readText(join(app, "examples/sample_app/main.blood"));

  const planned = await upgrade("0.2.0", true);
  expect(planned).toMatchObject({ from: "0.1.0", to: "0.2.0", added: ["ios/PhoneNew.m"], updated: ["ios/main.m"], removed: ["ios/PhoneMotion.m"], merge: [] });
  expect(await isFile(join(app, "ios/PhoneNew.m"))).toBe(false);

  expect(await upgrade()).toEqual({ ...planned, dry_run: false });
  expect(await readText(join(app, "ios/main.m"))).toEndWith("// new\n");
  expect([await isFile(join(app, "ios/PhoneNew.m")), await isFile(join(app, "ios/PhoneMotion.m"))]).toEqual([true, false]);
  expect(await readText(join(app, "examples/sample_app/main.blood"))).toBe(main);
  expect(await upgrade()).toMatchObject({ from: "0.2.0", added: [], updated: [], removed: [], merge: [] });
});

test("never overwrites an edited file", async () => {
  await edit(app, "ios/main.m", "// mine");
  await edit(app, "ios/PhoneHttp.m", "// mine");
  await edit(app, "ios/PhoneMotion.m", "// mine");
  await unlink(join(app, "ios/PhoneSound.m"));
  await edit(framework, "ios/main.m", "// theirs");
  await unlink(join(framework, "ios/PhoneMotion.m"));

  // Only main.m changed on both sides. The deleted file stays deleted.
  expect(await upgrade()).toMatchObject({ added: [], updated: [], removed: [], merge: ["ios/main.m"] });
  for (const path of ["ios/main.m", "ios/PhoneHttp.m", "ios/PhoneMotion.m"]) expect(await readText(join(app, path))).toEndWith("// mine\n");
  expect(await readText(join(app, MERGE_FOLDER, "ios/main.m"))).toEndWith("// theirs\n");
  expect(await isFile(join(app, "ios/PhoneSound.m"))).toBe(false);
  // Told once. After merging, the next upgrade starts from the new version.
  expect(await upgrade()).toMatchObject({ merge: [] });
});

test("moves the compiler version in an edited package.blood and keeps the app's packages", async () => {
  const path = join(app, "package.blood");
  const mine = (await readText(path)).replace("deps: [", 'deps: [\n        Dep { name: "charts", source: .Path { path: "../charts" } }');
  await writeText(path, mine);
  const theirs = join(framework, "package.blood");
  await writeText(theirs, (await readText(theirs)).replace(/toolchain: "[^"]*"/, 'toolchain: "9.9.9"'));

  expect(await upgrade()).toMatchObject({ updated: ["package.blood"], merge: [] });
  const merged = parseBloodPackage(await readText(path));
  expect(merged.toolchain).toBe("9.9.9");
  expect(merged.deps).toContain("charts");
});

test("refuses to take an app back to an older framework", async () => {
  await expect(upgrade("0.0.9")).rejects.toThrow("npx venule@latest upgrade");
});

test("leaves differing files alone in an app with no record of what was written", async () => {
  await unlink(join(app, "framework.lock"));
  await edit(app, "ios/main.m", "// mine");
  expect(await upgrade()).toMatchObject({ from: null, updated: [], merge: ["ios/main.m"] });
  expect(await readText(join(app, "ios/main.m"))).toEndWith("// mine\n");
});
