import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyAndroidAppSources, validateAndroidHost } from "./android.ts";
import { changeOf } from "./dev.ts";
import { type SimctlDevice, parseSimctlIosDevices } from "./capture.ts";
import { findPhone, usualIphone } from "./devices.ts";
import { usedFeatures } from "./features.ts";
import { loadLibraries } from "./libraries.ts";
import { newApp } from "./init.ts";
import { parseBloodPackage, parseMobileManifest } from "./manifest.ts";
import { ownPackages } from "./packages.ts";
import { findStart, isAppFolder, mergePackages, openProject, ProjectError } from "./project.ts";
import { isFile, readText, writeText } from "./sys.ts";
import { readTests } from "./commands/check.ts";

const framework = join(import.meta.dir, "../../..");
let home = "";
const at = (path: string) => join(home, path);
const open = () => openProject(home, framework, "0.0.1");

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "venule-project-"));
  for (const { path, content } of await newApp(framework, "my-shop", "0.0.1")) await writeText(at(path), content);
});
afterEach(() => rm(home, { recursive: true, force: true }));

test("a new app is three files, and a whole project is made from them", async () => {
  expect(isAppFolder(home)).toBe(true);
  expect(isAppFolder(framework)).toBe(false);
  const { root } = await open();
  expect(root).toBe(at("build/venule"));
  const start = await readText(join(root, "framework/my_shop/venule_start.blood"));
  expect(start).toContain("venule.open_app<venule.Simple<app.State, app.Msg>, app.Msg>(venule.Simple.open<app.State, app.Msg>(saved, app.State {}))");
  expect(start).toContain("pub fn main() -> u8");
  expect(await validateAndroidHost(root)).toMatchObject({ ok: true, errors: [], config: { applicationId: "dev.venule.my_shop" } });
  expect((await stat(join(root, "ios/build.sh"))).mode & 0o100).toBe(0o100);
  expect(await copyAndroidAppSources(root, join(home, "stage"))).toMatchObject({ entry: "apps.my_shop.main" });
  expect(await isFile(join(home, "stage/src/my_shop/ios.blood"))).toBe(false);
});

test("the project follows the app", async () => {
  await writeText(at("assets/words.txt"), "one");
  await writeText(at("src/parts/row.blood"), "namespace app.parts\n");
  await writeText(at("native/ios/Scan.m"), "// scan\n");
  await writeText(at("google-services.json"), "{}");
  const project = await open();
  const inside = (path: string) => join(project.root, path);
  await writeText(inside("build/left.txt"), "kept for the next build");
  expect(await readText(inside("assets/words.txt"))).toBe("one");
  expect(await readText(inside("google-services.json"))).toBe("{}");
  expect(await isFile(inside("framework/my_shop/parts/row.blood"))).toBe(true);

  await writeText(at("assets/words.txt"), "two");
  await rm(at("src/parts"), { recursive: true });
  await project.sync();
  expect(await readText(inside("assets/words.txt"))).toBe("two");
  expect(await isFile(inside("framework/my_shop/parts/row.blood"))).toBe(false);
  expect(await isFile(inside("build/left.txt"))).toBe(true);
  expect(await isFile(inside("native/ios/Scan.m"))).toBe(true);

  await writeText(at("libraries/qr/library.toml"), '[library]\nname = "qr"\nversion = "1.0.0"\n');
  await project.sync();
  expect((await loadLibraries(project.root))?.folders.map(({ name }) => name)).toEqual(["app", "qr"]);

  await writeText(inside("libraries.lock"), "{}\n");
  await project.finish();
  expect(await readText(at("libraries.lock"))).toBe("{}\n");
});

test("what is found is said of the app's own files", async () => {
  const { explain, root } = await open();
  expect(explain(`bad at ${root}/framework/my_shop/main.blood:3:4 (expr 9)`)).toBe("bad at src/main.blood:3:4");
  expect(explain("bad at src/my_shop/parts/row.blood:3:4")).toBe("bad at src/parts/row.blood:3:4");
  expect(explain("bad at framework/libraries/qr/qr.blood:1:1")).toBe("bad at libraries/qr/qr.blood:1:1");
  expect(explain("/home/ada/framework/my_shop/build/ios/Venule.app")).toBe("/home/ada/framework/my_shop/build/ios/Venule.app");
  const said = explain([
    "[check] rejected missing_struct_field: name (apps.my_shop.app_open) at framework/my_shop/venule_start.blood:4:200 (expr 2)",
    "  --> framework/my_shop/venule_start.blood:4:200",
    "   |",
    " 4 | pub fn app_open(saved: [u8]) -> u64 { .. }",
    "  hint: something",
  ].join("\n"));
  expect(said).toBe("[check] rejected every field of the state needs a default, and `name` has none, such as `name: u64 = 0` at src/main.blood:4\n  --> src/main.blood:4\n  hint: something");

  const uses = await usedFeatures(root, parseMobileManifest(await readText(join(root, "venule.toml"))));
  expect(explain(uses.find(({ feature }) => feature === "haptics")!.at)).toBe("src/main.blood:11");
});

test("an app that can't start says why", async () => {
  await writeText(at("src/main.blood"), "namespace app\npub fn a() {}\n");
  await expect(open()).rejects.toThrow("Nothing in src/ says what the app is");
  await rm(at("src/main.blood"));
  await expect(open()).rejects.toThrow(ProjectError);
  await writeText(at("venule.toml"), '[app]\nname = "my-shop"\n\n[venule]\nversion = "9.9.9"\n');
  await expect(open()).rejects.toThrow("npx venule@9.9.9");
});

test("finds where an app starts, however it is written", () => {
  expect(findStart("a", "// impl venule.App<X> for Y {\nnamespace app\n\npub struct Shop {}\nimpl venule.App<Msg> for Shop {\n"))
    .toEqual({ file: "a", line: 4, state: "app.Shop", message: "app.Msg", simple: true });
  expect(findStart("a", "namespace one\nnamespace apps.shop\nimpl venule.MobileApp<Msg> for App {")).toMatchObject({ state: "apps.shop.App", simple: false });
  expect(findStart("a", "namespace app\nimpl other.App<Msg> for Shop {")).toBeNull();
});

test("the app's packages join the framework's, and can be told apart again", () => {
  const ours = 'Package {\n    name: "a"\n    toolchain: "1"\n    deps: [\n        Dep { name: "ui", source: .Blood }\n    ]\n}\n';
  const own = 'Package { name: "app", deps: [Dep { name: "ui" }, Dep { name: "http", source: .Blood, caps: [.Net] }], grants: [Grant { via: ["http"], caps: [.Fs] }] }';
  const merged = mergePackages(ours, own);
  expect(parseBloodPackage(merged).deps).toEqual(["ui", "http"]);
  expect(merged).toContain('grants: [\n        Grant { via: ["http"], caps: [.Fs] }');
  const { content } = ownPackages(merged, ours, "1");
  expect(parseBloodPackage(content!).deps).toEqual(["http"]);
  expect(mergePackages(ours, content!)).toBe(merged);
  expect(ownPackages(ours, ours, "1")).toEqual({ content: null, complete: true });
});

test("a changed file asks for new code or a new app", () => {
  const folders = { code: ["src", "libraries"], native: ["native", "libraries"] };
  const changes = { "src/main.blood": "code", "src/main_tests.blood": null, "assets/a.png": "app", "venule.toml": "app", "google-services.json": "app", "native/ios/A.m": "app", "native/ios/A.txt": null, "libraries/qr/android/Qr.java": "app", "build/venule/framework/my_shop/main.blood": null, "notes.blood": null };
  for (const [path, change] of Object.entries(changes)) expect([path, changeOf(path, folders)]).toEqual([path, change as "code" | "app" | null]);
});

test("a source save during the first build is a code change", () => {
  const folders = { code: ["src"], native: ["native"] };
  expect(changeOf("src/main.blood", folders)).toBe("code");
});

const devices = (state: string) => JSON.stringify({ devices: {
  "com.apple.CoreSimulator.SimRuntime.iOS-18-4": [{ udid: "OLD", name: "iPhone 17", state: "Shutdown" }],
  "com.apple.CoreSimulator.SimRuntime.iOS-26-2": [
    { udid: "PRO", name: "iPhone 17 Pro Max", state: "Shutdown" }, { udid: "NEW", name: "iPhone 17", state }, { udid: "PAD", name: "iPad Air", state: "Shutdown" },
  ],
} });

test("runs on the phone that is there, or starts the usual one", async () => {
  expect(usualIphone(parseSimctlIosDevices(devices("Shutdown")) as SimctlDevice[])?.udid).toBe("NEW");
  if (process.platform !== "darwin") return;
  const asked: string[] = [];
  const find = (state: string, more = {}) => findPhone({ sdk: null, say: () => {}, runner: async (cmd) => {
    asked.push(cmd.join(" "));
    return { exitCode: 0, stdout: cmd.includes("list") ? devices(state) : "", stderr: "" };
  }, ...more });
  expect(await find("Booted")).toEqual({ platform: "ios", target: "NEW" });
  expect(asked).toHaveLength(1);
  expect(await find("Shutdown")).toEqual({ platform: "ios", target: "NEW" });
  expect(asked).toContain("xcrun simctl boot NEW");
  expect(await find("Booted", { target: "iPhone 17 Pro Max" })).toEqual({ platform: "ios", target: "PRO" });
  await expect(find("Booted", { target: "Pixel" })).rejects.toThrow("iPhone 17 (iOS 26.2)");
});

test("reads what blood test prints", () => {
  const text = `query-v2 test scope=workspace
app.adding counts (depth 0, Direct) native
  pass cases=1
()

app.it breaks (depth 0, Direct) native
  fail cases=1: blood failure: assert failed in my:app.it breaks#0123456789ab (framework/my_shop/main.blood:9)
  backtrace:
  #0 0x1041

  rerun: blood test 'app.it breaks' --engine native
listed=0 picked=2 executed=2 passed=1 failed=1 skipped=0 refused=0
`;
  const result = readTests(text)!;
  expect(result).toMatchObject({ passed: 1, failed: 1 });
  expect(result.failures).toEqual(["it breaks\n  fail cases=1: blood failure: assert failed in my:app.it breaks (framework/my_shop/main.blood:9)"]);
  expect(readTests("error: broken")).toBeNull();
});

test("keeps a timed out test's name and reason", () => {
  const text = `query-v2 test scope=workspace
app.slow (depth 0, Direct) native
  timeout cases=1: case timed out after 30000 ms
listed=0 picked=1 executed=1 passed=0 failed=1 skipped=0 refused=0
`;
  const result = readTests(text)!;
  expect(result).toMatchObject({ passed: 0, failed: 1 });
  expect(result.failures).toEqual(["slow\n  timeout cases=1: case timed out after 30000 ms"]);
});

test("never returns an empty failure list", () => {
  const result = readTests(`query-v2 test scope=workspace
app.crashed (depth 0, Direct) native
listed=0 picked=1 executed=1 passed=0 failed=1 skipped=0 refused=0
`)!;
  expect(result.failures).toEqual(["crashed\n  blood test failed without a diagnostic."]);
});

test("a test that only prints the word timeout didn't fail", () => {
  const result = readTests(`query-v2 test scope=workspace
app.shows a timeout (depth 0, Direct) native
  pass cases=1
  the request ended with a timeout
app.breaks (depth 0, Direct) native
  fail cases=1: blood failure: assert failed
listed=0 picked=2 executed=2 passed=1 failed=1 skipped=0 refused=0
`)!;
  expect(result.failures).toEqual(["breaks\n  fail cases=1: blood failure: assert failed"]);
});
