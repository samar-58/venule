import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateAndroidHost } from "./android.ts";
import { scaffoldProject } from "./init.ts";
import { parseBloodPackage } from "./manifest.ts";
import { sha256 } from "./record.ts";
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

test("asks to merge an edited package.blood that links nothing into tests yet", async () => {
  const path = join(app, "package.blood");
  const before = (await readText(path)).replace(/^ *macos: Link .*\n/m, "");
  const record = JSON.parse(await readText(join(app, "framework.lock"))) as { files: Record<string, string> };
  record.files["package.blood"] = sha256(before);
  await writeText(join(app, "framework.lock"), JSON.stringify(record));
  await writeText(path, `${before}// mine\n`);
  expect(await upgrade()).toMatchObject({ merge: ["package.blood"] });
  expect(await readText(join(app, MERGE_FOLDER, "package.blood"))).toContain("without_phone.c");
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

/** Gives the app the framework's manifests as they were when permissions still lived there. */
async function beforeVenuleToml(change: (xml: string) => string = (xml) => xml) {
  const manifest = join(app, "hosts/android/AndroidManifest.xml");
  const plist = join(app, "ios/Info.plist");
  const xml = (await readText(manifest)).replace(/<uses-sdk[^>]*>\n/, (sdk) => `${sdk.replace("36", "35")}
    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.VIBRATE" />
    <!-- Uncomment what the app uses. Without these, requests for the camera, location or microphone are denied.
    <uses-permission android:name="android.permission.CAMERA" />
    -->
`);
  const info = (await readText(plist)).replace("</dict>\n</plist>", "    <key>NSCameraUsageDescription</key><string>This app uses the camera to take photos.</string>\n</dict>\n</plist>");
  const record = JSON.parse(await readText(join(app, "framework.lock"))) as { files: Record<string, string> };
  record.files["hosts/android/AndroidManifest.xml"] = sha256(xml);
  record.files["ios/Info.plist"] = sha256(info);
  await writeText(join(app, "framework.lock"), JSON.stringify(record));
  await writeText(manifest, change(xml));
  await writeText(plist, info);
  await writeText(join(app, "venule.toml"), (await readText(join(app, "venule.toml"))).replace(/^permissions = .*\n/m, "").replace("[targets.ios.permissions]\n", ""));
  return { manifest, plist };
}

test("an app from before venule.toml had permissions keeps the ones it has, and no others", async () => {
  const { manifest, plist } = await beforeVenuleToml();
  expect(await upgrade()).toMatchObject({ updated: ["hosts/android/AndroidManifest.xml"], merge: [] });
  const xml = await readText(manifest);
  expect([...xml.matchAll(/<uses-permission android:name="([^"]+)"/g)].map((match) => match[1])).toEqual(["android.permission.INTERNET", "android.permission.VIBRATE"]);
  expect(xml).toContain('android:targetSdkVersion="36"');
  expect(await readText(plist)).toContain("<key>NSCameraUsageDescription</key>");
  expect(await upgrade()).toMatchObject({ updated: [], merge: [] });

  // Once venule.toml has a list, the framework's files go back to having none.
  await writeText(join(app, "venule.toml"), `${await readText(join(app, "venule.toml"))}permissions = ["camera"]\n`);
  expect(await upgrade()).toMatchObject({ updated: ["hosts/android/AndroidManifest.xml"] });
  expect(await readText(manifest)).not.toContain("<uses-permission");
});

test("an app with a manifest of its own still builds after the upgrade", async () => {
  const { manifest } = await beforeVenuleToml((xml) => xml.replace("</manifest>", "    <!-- mine -->\n</manifest>"));
  expect(await upgrade()).toMatchObject({ merge: ["hosts/android/AndroidManifest.xml"] });
  expect(await readText(manifest)).toContain("<!-- mine -->");
  expect((await validateAndroidHost(app)).errors).toEqual([]);
  expect(await readText(join(app, MERGE_FOLDER, "hosts/android/AndroidManifest.xml"))).toContain("android.permission.INTERNET");
});

test("moves the compiler's version in the workspace, for an app that has one", async () => {
  const own = await readText(join(app, "package.blood"));
  await writeText(join(app, "package.blood"), own.replace(/^\s*toolchain:.*\n/m, ""));
  await writeText(join(app, "workspace.blood"), '// toolchain: "1"\nWorkspace { toolchain: "0.0.19", members: [".", "packages/*"] }\n');
  await edit(framework, "ios/main.m", "// new");
  const { updated, merge } = await upgrade();
  expect(updated).toContain("workspace.blood");
  expect(merge).toEqual([]);
  expect(await readText(join(app, "workspace.blood"))).toBe(`// toolchain: "1"\nWorkspace { toolchain: "${parseBloodPackage(own).toolchain}", members: [".", "packages/*"] }\n`);
  expect(await readText(join(app, "package.blood"))).not.toContain("toolchain");
});
