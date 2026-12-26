import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frameworkFiles } from "./framework.ts";
import { parseMobileManifest } from "./manifest.ts";
import { openProject } from "./project.ts";
import { RECORD, sha256 } from "./record.ts";
import { isFile, readText, writeText } from "./sys.ts";
import { movedManifest, SET_ASIDE, UpgradeError, upgradeProject } from "./upgrade.ts";

const framework = join(import.meta.dir, "../../..");
let app = "";
const at = (path: string) => join(app, path);
const upgrade = (version = "0.0.2", dryRun = false) => upgradeProject({ toolRoot: framework, root: app, version, dryRun });
const edit = async (path: string, change: (text: string) => string) => writeText(at(path), change(await readText(at(path))));
const files = async () => (await readdir(app, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name).slice(app.length + 1)).sort();

const STARTS = "namespace apps.my_shop\n// starts it\n";
const MANIFEST = `# My shop
[app]
name = "my-shop"
entry = "examples/my_shop/main.blood"
ui_package = "ui"
version = "1.2.0" # as in the store

[toolchain]
compiler = "blood"
version = "pinned-by-project"

[targets.ios]
minimum_os = "17.0"

[targets.android]
minimum_api = 28
abi = ["arm64-v8a"]
`;

/** An app as `venule init` made them once, with the framework in its folder, and the Blood code of that in examples/host. */
beforeEach(async () => {
  app = await mkdtemp(join(tmpdir(), "venule-upgrade-"));
  const written = [
    ...(await frameworkFiles(framework, "my-shop")).map(({ path, content }) => ({
      path: path.replace(/^framework\/core\//, "examples/host/"),
      content: path === "package.blood" ? content.replace('src: "framework"', 'src: "examples"').replace("framework/core/", "examples/host/") : content,
    })),
    { path: "examples/my_shop/android.blood", content: STARTS },
    { path: "examples/my_shop/ios.blood", content: STARTS },
  ];
  for (const { path, content } of written) await writeText(at(path), content);
  await writeText(at(RECORD), JSON.stringify({ version: "0.0.1", files: Object.fromEntries(written.map(({ path, content }) => [path, sha256(content)])) }));
  await writeText(at("venule.toml"), MANIFEST);
  await writeText(at("examples/my_shop/main.blood"), (await readText(join(framework, "framework/classic/main.blood"))).replaceAll("apps.classic", "apps.my_shop"));
  await writeText(at("examples/my_shop/my_shop_tests.blood"), "namespace apps.my_shop_tests\n");
  await writeText(at("examples/my_shop/parts/price.blood"), "namespace apps.my_shop.parts\n");
  await writeText(at("assets/icon.png"), "png");
  await writeText(at("LICENSE"), "mine");
});
afterEach(() => rm(app, { recursive: true, force: true }));

test("an app nobody changed the framework in is only the app afterwards, and builds from it", async () => {
  const result = await upgrade();
  expect(await files()).toEqual([".gitignore", "LICENSE", "assets/icon.png", "src/main.blood", "src/my_shop_tests.blood", "src/parts/price.blood", "venule.toml"]);
  expect(result).toMatchObject({ from: "0.0.1", to: "0.0.2", replaced: [], set_aside: [], settings: [] });
  const toml = await readText(at("venule.toml"));
  expect(toml).toContain('version = "1.2.0" # as in the store\n\n[venule]\nversion = "0.0.2"\n\n[targets.ios]');
  expect(toml).toStartWith("# My shop\n");
  expect(toml).not.toMatch(/toolchain|minimum_os/);

  // The older way to write an app is started as before.
  const project = await openProject(app, framework, "0.0.2");
  const start = await readText(join(project.root, "framework/my_shop/venule_start.blood"));
  expect(start).toContain("venule.open_app<apps.my_shop.Counter, apps.my_shop.Msg>(apps.my_shop.Counter.open(saved))");
  expect(start).not.toContain("pub fn main"); // The app has one.
  expect(await upgrade()).toMatchObject({ from: "0.0.2", moved: [], removed: [] });
});

test("a dry run says the same and changes nothing", async () => {
  const before = await files();
  const planned = await upgrade("0.0.2", true);
  expect(await files()).toEqual(before);
  expect(await readText(at("venule.toml"))).toBe(MANIFEST);
  expect({ ...(await upgrade()), dry_run: true }).toEqual(planned);
});

test("settings made in the framework's files move to venule.toml", async () => {
  await edit("hosts/android/AndroidManifest.xml", (xml) => xml.replace('package="dev.venule.my_shop"', 'package="com.mine.shop"')
    .replace("dev.venule.my_shop.files", "com.mine.shop.files")
    .replace("    <uses-feature", '    <uses-permission android:name="android.permission.CAMERA" />\n    <!-- <uses-permission android:name="android.permission.READ_SMS" /> -->\n    <uses-feature'));
  await edit("hosts/android/host.json", (json) => json.replace("dev.venule.my_shop", "com.mine.shop"));
  await edit("hosts/android/res/values/strings.xml", (xml) => xml.replace("My Shop", "Shop &amp; Go"));
  await edit("ios/Info.plist", (plist) => plist.replace("dev.venule.my-shop", "com.mine.shop").replace("</dict>\n</plist>", "    <key>NSCameraUsageDescription</key>\n    <string>Scan \"prices\"</string>\n</dict>\n</plist>"));
  const result = await upgrade();
  expect(result.replaced).toEqual([]);
  const { app: settings, targets } = parseMobileManifest(await readText(at("venule.toml")));
  expect(settings.displayName).toBe("Shop & Go");
  expect(targets.android).toMatchObject({ applicationId: "com.mine.shop", permissions: ["android.permission.CAMERA"] });
  expect(targets.ios).toMatchObject({ bundleId: "com.mine.shop", permissions: { NSCameraUsageDescription: 'Scan "prices"' } });
  expect(await isFile(at("framework/ios/Info.plist"))).toBe(false);
});

test("other edits are kept, named, and used", async () => {
  await edit("ios/PhoneHttp.m", (code) => `${code}// mine\n`);
  await edit("examples/host/http.blood", (code) => `${code}// mine too\n`);
  await edit("examples/my_shop/ios.blood", (code) => `${code}// my own start\n`);
  await writeText(at("hosts/android/java/dev/venule/services/Scanner.java"), "class Scanner {}");
  await writeText(at("examples/libraries/qr/library.toml"), '[library]\nname = "qr"\nversion = "1.0.0"\n');
  await writeText(at("examples/shared/words.blood"), "namespace shared\n");
  const result = await upgrade();
  expect(result.replaced).toEqual(["examples/host/http.blood", "hosts/android/java/dev/venule/services/Scanner.java", "ios/PhoneHttp.m"]);
  for (const path of ["framework/ios/PhoneHttp.m", "libraries/qr/library.toml", "src/shared/words.blood", "src/ios.blood"]) expect(await isFile(at(path))).toBe(true);

  const { root } = await openProject(app, framework, "0.0.2");
  expect(await readText(join(root, "ios/PhoneHttp.m"))).toEndWith("// mine\n");
  expect(await readText(join(root, "framework/core/http.blood"))).toEndWith("// mine too\n"); // Where that file is now.
  expect(await readText(join(root, "framework/my_shop/ios.blood"))).toEndWith("// my own start\n");
  expect(await isFile(join(root, "hosts/android/java/dev/venule/services/Scanner.java"))).toBe(true);
  expect(await isFile(join(root, "framework/libraries/qr/library.toml"))).toBe(true);
});

test("the app's packages of Blood code stay, without the framework's", async () => {
  await edit("package.blood", (text) => text.replace("    deps: [\n", '    deps: [\n        Dep { name: "csv", source: .Blood }\n'));
  await edit("package.lock", (text) => `${text}// csv\n`);
  const result = await upgradeProject({ toolRoot: framework, root: app, version: "0.0.2", dryRun: true });
  expect(result.set_aside).toEqual([]);
  expect(result.removed).not.toContain("package.lock");
  // From before tests were linked with something.
  await edit("package.blood", (text) => text.replace(/^ *macos: Link .*\n/m, ""));
  expect((await upgrade("0.0.2", true)).set_aside).toEqual([]);
});

test("without a record, files that aren't the framework's as it is now are set aside", async () => {
  await rm(at(RECORD));
  await edit("ios/PhoneHttp.m", (code) => `${code}// old, or mine?\n`);
  const result = await upgrade();
  expect(result).toMatchObject({ from: null, replaced: [], set_aside: ["ios/PhoneHttp.m"] });
  expect(await isFile(at(`${SET_ASIDE}/ios/PhoneHttp.m`))).toBe(true);
});

test("refuses to go back, or over a file that is there", async () => {
  await expect(upgrade("0.0.0")).rejects.toThrow(UpgradeError);
  await writeText(at("src/main.blood"), "something else");
  await expect(upgrade()).rejects.toThrow("already");
  expect(await isFile(at("examples/my_shop/main.blood"))).toBe(true);
});

test("an app in the clean folder only changes its version", async () => {
  await upgrade();
  const before = await readText(at("venule.toml"));
  await upgrade("0.1.0");
  expect(await readText(at("venule.toml"))).toBe(before.replace('version = "0.0.2"', 'version = "0.1.0"'));
  await expect(openProject(app, framework, "0.0.9")).rejects.toThrow("written for Venule 0.1.0");
});

test("venule.toml keeps its comments and order", () => {
  expect(movedManifest('[app]\nname = "a"\nentry = "x"\n', "1.0.0")).toBe('[app]\nname = "a"\n\n[venule]\nversion = "1.0.0"\n');
  expect(movedManifest('[toolchain]\ncompiler = "blood"\n\n[app]\nname = "a"\n\n# phones\n[targets.ios]\n', "1.0.0")).toContain("# phones");
});
