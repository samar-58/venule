import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyAndroidAppSources } from "./android.ts";
import { addLibrary, addText, cached, loadLibraries, parseOrigin, readLock, writeLock } from "./libraries.ts";
import { readLibraryInfo } from "./library_info.ts";
import { completeManifest, embeddedRules, firebaseValues, lockAndroid, parseSymbols, renderR } from "./libraries_android.ts";
import { buildErrors, mergePlists, renderPackage } from "./libraries_ios.ts";
import { CENTRAL, sha256Of } from "./maven.ts";
import { resultText } from "./report.ts";

let root = "";
let cache: string | undefined;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "venule-libraries-"));
  cache = process.env.VENULE_CACHE;
  process.env.VENULE_CACHE = join(root, "cache");
  await Bun.write(join(root, "package.blood"), 'Package {\n    name: "shop"\n    src: "examples"\n    entry: "apps.shop.main"\n}\n');
  await Bun.write(join(root, "venule.toml"), "[app]\nname = \"shop\"\n");
});
afterEach(async () => {
  if (cache === undefined) delete process.env.VENULE_CACHE;
  else process.env.VENULE_CACHE = cache;
  await rm(root, { recursive: true, force: true });
});

const settings = (text: string) => Bun.write(join(root, "venule.toml"), `[app]\nname = "shop"\n${text}`);
const bytes = (text: string) => new TextEncoder().encode(text);

describe("settings", () => {
  test("an app with nothing from outside has none", async () => {
    await Bun.write(join(root, "libraries/notes/notes.blood"), "namespace notes\n"); // Only Blood code.
    expect(await loadLibraries(root)).toBeNull();
  });

  test("reads what an app asks for", async () => {
    await Bun.write(join(root, "native/android/vendor.aar"), "aar");
    await Bun.write(join(root, "native/ios/Vendor.xcframework/Info.plist"), "");
    await settings(`[libraries.android]
maven = ["androidx.browser:browser:1.8.0"]
repositories = ["https://jitpack.io/"]
files = ["native/android/vendor.aar"]
[libraries.android.placeholders]
scheme = "shop"
[libraries.ios.ZIPFoundation]
package = "https://github.com/weichsel/ZIPFoundation"
version = "0.9.20"
[libraries.ios.Vendor]
xcframework = "native/ios/Vendor.xcframework"
[libraries.ios]
linker_flags = ["-lz"]
[libraries.ios.entitlements]
aps-environment = "development"
"com.apple.developer.healthkit" = true
`);
    expect(await loadLibraries(root)).toEqual({
      folders: [{ name: "app", path: join(root, "native") }],
      android: { maven: ["androidx.browser:browser:1.8.0"], repositories: ["https://jitpack.io"], files: [join(root, "native/android/vendor.aar")], placeholders: { scheme: "shop" } },
      ios: {
        packages: [{ url: "https://github.com/weichsel/ZIPFoundation", version: "0.9.20", products: ["ZIPFoundation"] }],
        frameworks: [{ name: "Vendor", source: join(root, "native/ios/Vendor.xcframework") }],
        linkerFlags: ["-lz"],
        entitlements: { "aps-environment": "development", "com.apple.developer.healthkit": true },
      },
    });
  });

  test.each([
    ['[libraries.android]\nmaven = ["androidx.browser:browser"]', "with an exact version"],
    ['[libraries.android]\nmaven = ["androidx.browser:browser:1.+"]', "with an exact version"],
    ['[libraries.android]\ngradle = ["x"]', "no setting called gradle"],
    ['[libraries.android]\nfiles = ["missing.aar"]', "missing.aar doesn't exist"],
    ['[libraries.ios.A]\npackage = "https://x.org/a"\nversion = "1.x"', "has to be exact"],
    ['[libraries.ios.A]\nxcframework = "https://x.org/a.zip"', "checksum in [libraries.ios.A]"],
    ["[libraries.web]\na = 1", "[libraries.web] isn't a section"],
  ])("refuses %p", async (text, message) => {
    await settings(text);
    expect(loadLibraries(root)).rejects.toThrow(message);
  });

  test("joins what the app and its libraries ask for, and stops when they disagree", async () => {
    const library = (name: string, version: string) => Bun.write(join(root, "libraries", name, "library.toml"),
      `[library]\nname = "${name}"\nversion = "1.0.0"\n[libraries.android]\nmaven = ["a:b:1"]\n[libraries.ios.${name}]\npackage = "https://x.org/Shared.git"\nversion = "${version}"\n`);
    await library("one", "1.0.0");
    await library("two", "1.0.0");
    const found = await loadLibraries(root);
    expect(found?.folders.map(({ name }) => name)).toEqual(["one", "two"]);
    expect(found?.android.maven).toEqual(["a:b:1"]);
    expect(found?.ios.packages).toEqual([{ url: "https://x.org/Shared.git", version: "1.0.0", products: ["one", "two"] }]);
    await library("two", "2.0.0");
    expect(loadLibraries(root)).rejects.toThrow("shared 1.0.0 and 2.0.0");
  });
});

describe("libraries.lock", () => {
  test("is worked out once, and again when the settings change", async () => {
    const asked: string[] = [];
    const pom = (artifact: string, deps = "") => `<project><groupId>a</groupId><artifactId>${artifact}</artifactId><version>1</version>
      <licenses><license><name>MIT</name></license></licenses><dependencies>${deps}</dependencies></project>`;
    const files: Record<string, string> = {
      "a/app/1/app-1.pom": pom("app", "<dependency><groupId>a</groupId><artifactId>base</artifactId><version>1</version></dependency>"),
      "a/app/1/app-1.jar": "app", "a/base/1/base-1.pom": pom("base"), "a/base/1/base-1.jar": "base",
    };
    const get = async (url: string) => {
      asked.push(url);
      const file = files[url.replace(`${CENTRAL}/`, "")];
      return file === undefined ? null : bytes(file);
    };
    await settings('[libraries.android]\nmaven = ["a:app:1"]\n');
    const first = await lockAndroid(root, (await loadLibraries(root))!, get);
    expect(first).toEqual(["base", "app"].map((name) => ({
      name: `a:${name}`, version: "1", url: `${CENTRAL}/a/${name}/1/${name}-1.jar`, sha256: sha256Of(bytes(name)), licenses: ["MIT"],
    })));

    // The files are here now, so neither the next look nor the build needs a network.
    const before = asked.length;
    expect(await lockAndroid(root, (await loadLibraries(root))!, get)).toEqual(first);
    for (const { url, sha256 } of first) expect(await Bun.file(await cached(url, sha256, get)).exists()).toBe(true);
    expect(asked.length).toBe(before);

    await settings('[libraries.android]\nmaven = ["a:base:1"]\n');
    expect((await lockAndroid(root, (await loadLibraries(root))!, get)).map(({ name }) => name)).toEqual(["a:base"]);
  });

  test("a download that isn't the agreed file is refused, and not kept", async () => {
    const sha256 = sha256Of(bytes("good"));
    expect(cached("https://x.org/a.jar", sha256, async () => bytes("bad"))).rejects.toThrow("isn't the file that was agreed on");
    expect(await Bun.file(await cached("https://x.org/a.jar", sha256, async () => bytes("good"))).text()).toBe("good");
  });

  test("keeps its other parts when one changes", async () => {
    await writeLock(root, { added: { qr: { from: "../qr", sha256: "1" } } });
    await writeLock(root, { ios: { asked: ["x 1.0.0"], packages: [] } });
    await writeLock(root, { ios: undefined });
    expect(await readLock(root)).toEqual({ added: { qr: { from: "../qr", sha256: "1" } } });
  });
});

describe("venule add", () => {
  const library = async (folder: string, version: string) => {
    await Bun.write(join(folder, "library.toml"), `[library]\nname = "qr"\nversion = "${version}"\n`);
    await Bun.write(join(folder, "qr.blood"), `namespace qr\n// ${version}\n`);
    await Bun.write(join(folder, "ios/Qr.swift"), "import Venule\n");
    for (const left of ["qr_tests.blood", "example/main.blood", "build/x.o", ".git/config"]) await Bun.write(join(folder, left), "");
  };

  test("copies a library in, replaces it with a newer one, and keeps edits", async () => {
    const source = join(root, "../", `${root.split("/").pop()}-qr`);
    try {
      await library(source, "1.0.0");
      expect(await addLibrary(root, source)).toEqual({
        ok: true, command: "add", library: "qr", version: "1.0.0", path: "libraries/qr", files: ["ios/Qr.swift", "library.toml", "qr.blood"],
        also: [],
      });
      expect((await loadLibraries(root))?.folders).toEqual([{ name: "qr", path: join(root, "libraries/qr") }]);

      await library(source, "1.1.0");
      expect((await addLibrary(root, source)).version).toBe("1.1.0");
      expect(await Bun.file(join(root, "libraries/qr/qr.blood")).text()).toContain("1.1.0");

      await Bun.write(join(root, "libraries/qr/qr.blood"), "mine");
      expect(addLibrary(root, source)).rejects.toThrow("has been edited");
      expect(await Bun.file(join(root, "libraries/qr/qr.blood")).text()).toBe("mine");
    } finally {
      await rm(source, { recursive: true, force: true });
    }
  });

  const ours = join(import.meta.dir, "../../../libraries");

  test.each(["push", "purchases", "map"])("knows Venule's own %s by its name", async (name) => {
    const { library, path, files } = await addLibrary(root, name, ours);
    expect({ library, path }).toEqual({ library: name, path: `libraries/${name}` });
    expect(files).toContain(`${name}.blood`);
    expect(files.filter((file) => /_tests\.blood$|\.test\.ts$/.test(file))).toEqual([]);
    expect((await readLock(root)).added?.[name]?.from).toBe(name);
  });

  test("a folder of the app's comes before a library of Venule's", async () => {
    await library(join(root, "push"), "3.0.0");
    expect((await addLibrary(root, "push", ours)).library).toBe("qr");
  });

  test("its Blood code is part of the Android build", async () => {
    for (const path of ["shop/main.blood", "shop/android.blood", "host/app.blood", "libraries/qr/qr.blood"]) await Bun.write(join(root, "examples", path), "");
    await copyAndroidAppSources(root, join(root, "stage"));
    expect(await readdir(join(root, "stage/src/libraries/qr"))).toEqual(["qr.blood"]);
  });

  test("fetches one version from git, and records the commit", async () => {
    const source = join(root, "repository");
    await library(join(source, "packages/qr"), "2.0.0");
    await Bun.$`git init -q && git add -A && git -c user.name=t -c user.email=t commit -qm one && git tag v2.0.0`.cwd(source).quiet();
    const commit = (await Bun.$`git rev-parse HEAD`.cwd(source).text()).trim();
    const github = `url.${source}.insteadOf`;
    const before = { ...process.env };
    Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: github, GIT_CONFIG_VALUE_0: "https://github.com/a/tools" });
    try {
      await addLibrary(root, "github:a/tools/packages/qr@v2.0.0");
    } finally {
      for (const key of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
    }
    expect((await readLock(root)).added?.["qr"]).toMatchObject({ from: "github:a/tools/packages/qr@v2.0.0", commit });
  });

  test("wants a version, and a library", async () => {
    expect(() => parseOrigin("github:a/b")).toThrow("github:a/b@v1.0.0");
    expect(() => parseOrigin("github:a/b@--upload-pack=x")).toThrow();
    expect(parseOrigin("https://x.org/a.git@v1")).toEqual({ url: "https://x.org/a.git", ref: "v1", folder: "" });
    expect(addLibrary(root, ".")).rejects.toThrow("isn't a Venule library");
  });

  const named = (name: string, lines: string) =>
    Bun.write(join(root, name, "library.toml"), `[library]\nname = "${name}"\nversion = "1.0.0"\n${lines}\n`);
  const inApp = () => readdir(join(root, "libraries")).catch(() => []);

  test("brings what a library needs, or nothing at all", async () => {
    const own = join(root, "venule/libraries");
    await named("chat", 'needs = ["alerts", "missing"]');
    await Bun.write(join(own, "alerts/library.toml"), '[library]\nname = "alerts"\nversion = "1.0.0"\nneeds = ["badges", "sound"]\n');
    await Bun.write(join(own, "badges/library.toml"), '[library]\nname = "badges"\nversion = "1.0.0"\nneeds = ["alerts"]\n'); // Each needs the other.
    await Bun.write(join(root, "venule/modules/sound/library.toml"), '[library]\nname = "sound"\n');
    await expect(addLibrary(root, "./chat", own)).rejects.toThrow("chat needs a library called missing. Add that first.");
    expect(await inApp()).toEqual([]);

    await named("chat", 'needs = ["alerts"]');
    const added = await addLibrary(root, "./chat", own);
    expect(added.also).toEqual([{ library: "alerts", why: "needed by chat" }, { library: "badges", why: "needed by alerts" }]);
    expect(addText(added)).toContain("Added badges too, needed by alerts.");
    expect((await inApp()).sort()).toEqual(["alerts", "badges", "chat"]);
    expect(Object.keys((await readLock(root)).added ?? {})).toEqual(["alerts", "badges", "chat"]);
  });

  test("refuses what doesn't fit the app, and builds do too", async () => {
    const app = (text: string) => settings(`[venule]\nversion = "0.0.4"\n${text}`);
    await app("");
    for (const [lines, why] of [
      ['minimum_venule = "0.0.10"', "chat needs Venule 0.0.10, and this app is on 0.0.4"],
      ['minimum_ios = "18.0"', "chat needs iOS 18.0, and this app runs from 17.4"],
      ["minimum_api = 35", "chat needs Android API 35, and this app runs from 28"],
    ] as const) {
      await named("chat", lines);
      await expect(addLibrary(root, "./chat")).rejects.toThrow(why);
      expect(await inApp()).toEqual([]);
    }
    await named("chat", 'minimum_venule = "0.0.4"\nminimum_ios = "18"\nservices = ["chat"]');
    await app('[targets.ios]\nminimum_os = "18.0"\n');
    await addLibrary(root, "./chat");
    await named("talk", 'services = ["talk", "chat"]');
    await expect(addLibrary(root, "./talk")).rejects.toThrow("chat and talk both answer chat, so an app can only have one of them.");
    expect(await inApp()).toEqual(["chat"]);
    await app(""); // Back to 17.4.
    await expect(loadLibraries(root)).rejects.toThrow("chat needs iOS 18");
  });
});

test("built-in libraries declare exactly their Android, iPhone and Blood services", async () => {
  const ours = join(import.meta.dir, "../../../libraries");
  for (const name of ["push", "purchases", "map"]) {
    const folder = join(ours, name);
    const capitalized = `${name[0]!.toUpperCase()}${name.slice(1)}`;
    const info = await readLibraryInfo(folder);
    const blood = await Bun.file(join(folder, `${name}.blood`)).text();
    const sent = [...blood.matchAll(new RegExp(`phone\\.send\\(\\"${name}\\.([a-z_]+)`, "g"))].map(([, operation]) => operation!);
    const java = await Bun.file(join(folder, `android/${capitalized}.java`)).text();
    const javaOperations = [...java.matchAll(/public static void (\w+)\(Call/g)].map(([, operation]) => operation!.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`));
    const ios = await Bun.file(join(folder, `ios/${capitalized}.${name === "purchases" ? "swift" : "m"}`)).text();
    const iosOperations = sent.filter((operation) => ios.includes(`${name}.${operation}`));
    expect([...new Set(info.services)]).toEqual([name]);
    expect([...new Set(javaOperations)].sort()).toEqual([...new Set(sent)].sort());
    expect([...new Set(iosOperations)].sort()).toEqual([...new Set(sent)].sort());
  }
});

describe("Android", () => {
  test("gives a library's code the ids its resources got in the app", () => {
    const ids = parseSymbols("int attr foo 0x7f010000\nint string app_name 0x7f020000\nint[] styleable Bar { 0x7f010000 }\nint styleable Bar_foo 0\n");
    const wanted = parseSymbols("int attr foo 0x0\nint string gone 0x0\nint[] styleable Bar { 0x0 }\nint styleable Bar_foo 0\n");
    expect(renderR("com.lib", wanted.keys(), ids)).toBe(`package com.lib;

public final class R {
    public static final class attr {
        public static final int foo = 0x7f010000;
    }
    public static final class string {
        public static final int gone = 0;
    }
    public static final class styleable {
        public static final int[] Bar = { 0x7f010000 };
        public static final int Bar_foo = 0;
    }
}
`);
  });

  test("says which Android the app's own manifest is for, so that merging adds no old permissions", () => {
    const sdk = '<uses-sdk android:minSdkVersion="28" android:targetSdkVersion="28" />';
    const space = 'xmlns:android="http://schemas.android.com/apk/res/android"';
    expect(completeManifest(`<?xml version="1.0"?>\n<manifest ${space}>\n<application/></manifest>`, "app", 28))
      .toBe(`<?xml version="1.0"?>\n<manifest package="dev.venule.app" ${space}>${sdk}\n<application/></manifest>`);
    expect(completeManifest("<manifest/>", "qr", 28)).toBe(`<manifest ${space} package="dev.venule.qr">${sdk}</manifest>`);
    const complete = `<manifest ${space} package="a.b"><uses-sdk android:minSdkVersion="30"/></manifest>`;
    expect(completeManifest(complete, "app", 28)).toBe(complete);
  });

  test("finds an app's values in google-services.json", () => {
    const client = (name: string, id: string) => ({ client_info: { mobilesdk_app_id: id, android_client_info: { package_name: name } }, api_key: [{ current_key: `key-${id}` }] });
    const text = JSON.stringify({ project_info: { project_id: "shop-1" }, client: [client("org.other", "1:1:android:a"), client("org.shop", "1:1:android:b")] });
    expect(firebaseValues(text, "org.shop")).toEqual({ firebase_app_id: "1:1:android:b", firebase_api_key: "key-1:1:android:b", firebase_project_id: "shop-1" });
    expect(firebaseValues(text, "org.shop.dev")).toEqual({});
  });

  test("uses the shrinking rules meant for this R8, or the general ones", () => {
    const general = "META-INF/proguard/okhttp3.pro";
    const newer = "META-INF/com.android.tools/r8-from-8.0.0/a.pro";
    const older = "META-INF/com.android.tools/r8-upto-8.0.0/a.pro";
    const always = "META-INF/com.android.tools/r8/b.pro";
    expect(embeddedRules([general, newer, older, always], "8.10.9")).toEqual([newer, always]);
    expect(embeddedRules([general, newer, older], "7.4.0")).toEqual([older]);
    expect(embeddedRules([general, "META-INF/proguard/"], "8.10.9")).toEqual([general]);
  });
});

describe("iPhone", () => {
  test("puts Swift and Objective-C in targets of their own, which see the outside packages", () => {
    const text = renderPackage("17.0", [{ name: "app", swift: ["A.swift"], objc: ["B.m"] }], {
      packages: [{ url: "https://x.org/Swift-Zip.git", version: "1.2.3", products: ["Zip"] }], frameworks: [{ name: "Vendor", source: "/v" }], linkerFlags: [], entitlements: {},
    });
    expect(text).toContain('.package(url: "https://x.org/Swift-Zip.git", exact: "1.2.3")');
    expect(text).toContain('.binaryTarget(name: "Vendor", path: "frameworks/Vendor.xcframework")');
    const outside = '.product(name: "Zip", package: "swift-zip"), "Vendor"';
    expect(text).toContain(`.target(name: "Native_app_objc", dependencies: ["VenuleHost", ${outside}], path: "own/app", sources: ["B.m"], publicHeadersPath: ".")`);
    expect(text).toContain(`.target(name: "Native_app", dependencies: ["Venule", "Native_app_objc", ${outside}], path: "own/app", sources: ["A.swift"])`);
  });

  test("adds to the app's Info.plist without changing what it says", () => {
    expect(mergePlists(
      { CFBundleName: "Shop", UIBackgroundModes: ["audio"], NSAppTransportSecurity: { A: true } },
      { CFBundleName: "Lib", UIBackgroundModes: ["audio", "fetch"], NSAppTransportSecurity: { A: false, B: true }, New: 1 },
    )).toEqual({ CFBundleName: "Shop", UIBackgroundModes: ["audio", "fetch"], NSAppTransportSecurity: { A: true, B: true }, New: 1 });
  });

  test("says what a signed app had to leave out", () => {
    const text = resultText({ command: "build", ok: true, platform: "ios", target: "device", mode: "release", artifact: "/a/Shop.ipa", signed: true, left_out: ["PushPictures"] });
    expect(text).toContain("Without PushPictures");
    expect(text).toContain("VENULE_IOS_EXTENSION_PROFILE");
  });

  test("shows only the errors of a failed build", () => {
    expect(buildErrors("note: x\nFailed frontend command: -error: y\n/a/B.swift:4:28: error: cannot find type 'X'\n/a/B.swift:4:28: error: cannot find type 'X'\n"))
      .toBe("/a/B.swift:4:28: error: cannot find type 'X'");
  });
});
