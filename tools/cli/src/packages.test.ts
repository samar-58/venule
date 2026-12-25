import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyAndroidAppSources } from "./android.ts";
import { fetchPackages } from "./blood.ts";
import { appToolchain, packageLists, workspacePackages } from "./packages.ts";

let app = "";
beforeEach(async () => { app = await mkdtemp(join(tmpdir(), "venule-packages-")); });
afterEach(() => rm(app, { recursive: true, force: true }));
const file = (path: string, text = "") => Bun.write(join(app, path), text);

const PACKAGE = `Package {
    name: "shop"
    src: "examples"
    entry: "apps.shop.main"
    // deps: [Dep { name: "old" }]
    deps: [
        Dep { name: "ui", source: .Blood, allow_ffi: true, allow_callbacks: ["cb"] }
        Dep { name: "http", source: .Blood, caps: [.Net, .Clock] }
        Dep { name: "shared", source: .Path { path: "./packages/shared" } }
    ]
    grants: [Grant { via: ["http", "tls"], caps: [.Fs] }]
}
`;

test("an Android build asks for the packages the app asks for, with what they may do", () => {
  const lists = packageLists(PACKAGE).join("\n");
  expect(lists).toContain('Dep { name: "http", source: .Blood, caps: [.Net, .Clock] }');
  expect(lists).toContain('allow_callbacks: ["cb"]');
  expect(lists).toContain('    grants: [Grant { via: ["http", "tls"], caps: [.Fs] }]');
  expect(lists).not.toContain("old");
  expect(lists).not.toContain("test_deps");
});

test("packages in the app's workspace go along, where they were", async () => {
  await file("package.blood", PACKAGE);
  for (const name of ["main", "android"]) await file(`examples/shop/${name}.blood`);
  await file("examples/host/app.blood");
  await file("workspace.blood", '// toolchain: "1"\nWorkspace { toolchain: "0.0.20", members: [".", "packages/*", "tools/**"] }\n');
  await file("packages/shared/package.blood", 'Package { name: "shared" }');
  for (const path of ["src/shared.blood", "src/shared_tests.blood", "build/left.blood", ".blood/store"]) await file(join("packages/shared", path));
  await file("packages/notes.txt");
  await file("packages/shared/deep/package.blood", 'Package { name: "deep" }'); // One level down is not this deep.
  await file("tools/a/b/package.blood", 'Package { name: "b" }');

  expect(await workspacePackages(app)).toEqual(["packages/shared", "tools/a/b"]);
  expect(await appToolchain(app)).toBe("0.0.20");
  const stage = join(app, "build/stage");
  expect(await copyAndroidAppSources(app, stage)).toEqual({ entry: "apps.shop.main", toolchain: "0.0.20" });
  expect(await Bun.file(join(stage, "workspace.blood")).text())
    .toBe('Workspace {\n    toolchain: "0.0.20"\n    members: [".", "packages/shared", "tools/a/b"]\n}\n');
  const copied = (await readdir(join(stage, "packages/shared"), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map(({ name }) => name);
  expect(copied.sort()).toEqual(["package.blood", "package.blood", "shared.blood"]);
});

test("an app without a workspace gets none", async () => {
  await file("package.blood", PACKAGE.replace('    name: "shop"', '    name: "shop"\n    toolchain: "0.0.19"'));
  for (const name of ["main", "android"]) await file(`examples/shop/${name}.blood`);
  await file("examples/host/app.blood");
  expect(await copyAndroidAppSources(app, join(app, "stage"))).toEqual({ entry: "apps.shop.main", toolchain: "0.0.19" });
  expect(await Bun.file(join(app, "stage/workspace.blood")).exists()).toBe(false);
});

test("packages are downloaded when any of them is missing, not just ui", async () => {
  await file("package.lock", `Lock {\n  deps: [\n    LockedDep {\n      name: "csv"\n      commit: "c"\n      hash: "blake3:${"0".repeat(64)}"\n      path: "pkg/csv"\n    }\n  ]\n}\n`);
  await file("blood", `#!/bin/sh\necho "$@" >> "${app}/asked"\n`);
  await chmod(join(app, "blood"), 0o755);
  const before = process.env.BLOOD_CACHE_DIR;
  process.env.BLOOD_CACHE_DIR = join(app, "cache");
  try {
    await fetchPackages(app, join(app, "blood"));
    expect(await Bun.file(join(app, "asked")).text()).toBe("pkg fetch\n");
    await file(`cache/v1/pkgs/${"0".repeat(64)}/csv.blood`);
    await fetchPackages(app, join(app, "blood"));
  } finally {
    if (before === undefined) delete process.env.BLOOD_CACHE_DIR;
    else process.env.BLOOD_CACHE_DIR = before;
  }
  expect(await Bun.file(join(app, "asked")).text()).toBe("pkg fetch\n");
});
