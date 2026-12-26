import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMobileManifest } from "./manifest.ts";
import { findModules, leftOutObjectiveC, pickModules, writeLeftOutJava } from "./modules.ts";
import { readText, writeText } from "./sys.ts";

const root = join(import.meta.dir, "../../..");
let app = "";
beforeAll(async () => {
  app = await mkdtemp(join(tmpdir(), "venule-modules-"));
  for (const path of ["framework/core", "framework/modules", "package.blood"]) await cp(join(root, path), join(app, path), { recursive: true });
});
afterAll(() => rm(app, { recursive: true, force: true }));
beforeEach(async () => {
  for (const path of ["framework/shop", "framework/libraries", "native"]) await rm(join(app, path), { recursive: true, force: true });
});

const file = (path: string, text: string) => writeText(join(app, path), text);
const manifest = (settings = "") => parseMobileManifest(`[app]\nname = "shop"\nentry = "framework/shop/main.blood"\n${settings}`);
async function picked(code: string, settings = ""): Promise<string[]> {
  await file("framework/shop/main.blood", code);
  return (await pickModules(app, manifest(settings))).included.map(({ name }) => name);
}

describe("an app's modules", () => {
  test("are none when it uses none, whatever it calls that sounds like one", async () => {
    expect(await picked(await readText(join(root, "examples/counter/src/main.blood")))).toEqual([]);
    expect(await picked(`
      // s.phone.play_sound_file("ding", false, 1.0) and venule.SignIn are only talked about here.
      fn a(mut s: App) {
          s.phone.cancel(s.request); s.game.start(); s.list.refresh(); s.db = s.phone.db_open("sound")
          let _ = s.phone.take_photo(0u32); let _ = s.phone.http(s.request); s.note = "sound. motion! location?"
      }`)).toEqual([]);
    await file("framework/shop/main_tests.blood", 'test "it" { phone.pick_contact() }');
    expect(await picked("")).toEqual([]);
  });

  test("are found by every function that reaches one", async () => {
    let tried = 0;
    for (const { name, blood } of await findModules(root)) {
      const code = (await Promise.all(blood.map(readText))).join("\n");
      for (const [, method] of code.matchAll(/^pub fn Phone\.(\w+)/gm)) {
        expect([method, await picked(`fn a(mut s: App) { let _ = s.phone.${method}(x) }`)]).toEqual([method, [name]]);
        tried += 1;
      }
    }
    expect(tried).toBeGreaterThan(50);
  });

  test("are found when the framework makes the call", async () => {
    expect(await picked("fn on(mut phone: venule.Cmds<Msg>) { phone.current_location(10_000, .Located) }")).toEqual(["location"]);
    expect(await picked("pub struct State { sign_in: venule.SignIn = venule.SignIn.new() }")).toEqual(["sign_in"]);
    expect(await picked("fn a(mut s: App) { s.go(mut s.phone, venule.google(\"1\", \"2\")) }")).toEqual(["sign_in"]);
    expect(await picked('fn a(mut s: App) { let _ = s.phone.send("motion.watch", ["heading", "100"], []) }')).toEqual(["motion"]);
  });

  test("are taken in when it can't be told whose function is called", async () => {
    expect(await picked("fn Till.authenticate(t: Till) {}\nfn a(t: Till) { t.authenticate() }")).toEqual(["biometrics"]);
  });

  test("are those of its libraries too, by their code or what they say they need", async () => {
    await file("framework/libraries/places/places.blood", "namespace places\npub fn here(mut phone: venule.Phone) -> u32 { phone.current_location(1u64) }\n");
    await file("framework/libraries/player/library.toml", '[library]\nname = "player"\nversion = "1.0.0"\nneeds = ["sound", "push"]\n');
    await file("native/android/Steps.java", "package dev.venule.services;\npublic final class Steps { public static void count(Call call) { Motion.watch(call); } }\n");
    expect(await picked("")).toEqual(["location", "motion", "sound"]);
    const { because } = await pickModules(app, manifest());
    expect(because.get("location")).toBe("framework/libraries/places/places.blood:2");
    expect(because.get("sound")).toBe("libraries/player");
    expect(because.get("motion")).toBe("native/android/Steps.java:2");
  });

  test("are those venule.toml names, or has settings for", async () => {
    expect(await picked("", 'modules = ["sound", "calendar"]\n')).toEqual(["calendar", "sound"]);
    expect(await picked("", 'background = ["refresh"]\n')).toEqual(["background"]);
    expect(await picked("", '[app.sign_in]\nredirects = ["com.shop:/back"]\n')).toEqual(["sign_in"]);
    await expect(picked("", 'modules = ["sounds"]\n')).rejects.toThrow("there is no module called sounds. There are background, biometrics, calendar,");
  });

  test("bring what they need", async () => {
    await file("framework/modules/radio/library.toml", '[library]\nname = "radio"\nservices = ["radio"]\nneeds = ["player"]\n');
    await file("framework/modules/player/library.toml", '[library]\nname = "player"\nservices = ["player"]\nneeds = ["radio", "sound"]\n');
    try {
      expect(await picked("", 'modules = ["radio"]\n')).toEqual(["player", "radio", "sound"]);
    } finally {
      for (const name of ["radio", "player"]) await rm(join(app, "framework/modules", name), { recursive: true });
    }
  });

  test("are all of them for venule dev, and none in an app with an older framework in its folder", async () => {
    await file("framework/shop/main.blood", "");
    expect((await pickModules(app, manifest(), true)).leftOut).toEqual([]);
    expect(await findModules(join(app, "framework/shop"))).toEqual([]);
  });
});

test("the hosts are told what was left out", async () => {
  const left = (await findModules(root)).filter(({ name }) => name === "sound" || name === "sign_in");
  expect(await readText(await writeLeftOutJava(join(app, "LeftOut.java"), left))).toContain('case "sign_in": return "sign_in";\n            case "sound": return "sound";');
  expect(leftOutObjectiveC(left)).toContain('PhoneLeftOut(@"sound", @"sound");');
});

test("no module needs another one's code, or is needed by the framework's own", async () => {
  const modules = await findModules(root);
  const classes = new Map(modules.flatMap(({ name, java }) => java.map((path) => [path.split("/").pop()!.replace(".java", ""), name])));
  const found: string[] = [];
  for (const path of ["hosts/android/java/**/*.java", "framework/modules/*/android/*.java"].flatMap((where) => [...new Bun.Glob(where).scanSync(root)])) {
    const mine = /^framework\/modules\/(\w+)/.exec(path)?.[1];
    const needs = modules.find(({ name }) => name === mine)?.needs ?? [];
    const code = (await readText(join(root, path))).replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
    for (const [name, owner] of classes) {
      const another = new RegExp(`^import (?:android|java)\\.[\\w.]*\\b${name};`, "m").test(code); // Such as Java's own Calendar.
      if (owner !== mine && !needs.includes(owner) && !another && new RegExp(`\\b${name}\\.[a-z]\\w*\\(`).test(code)) found.push(`${path} uses ${name}`);
    }
  }
  expect(found).toEqual([]);
});
