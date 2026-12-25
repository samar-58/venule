import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The signing functions of build.sh, with profiles that are plain plists and the signature a Mac can give without an identity.
const onMac = process.platform === "darwin";
let folder = "";
beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), "venule-signing-")); });
afterEach(() => rm(folder, { recursive: true, force: true }));

const profile = (id: string, more = "") => Bun.write(join(folder, `${id}.mobileprovision`), `<plist version="1.0"><dict><key>TeamIdentifier</key><array><string>TEAM123456</string></array>
<key>Entitlements</key><dict><key>application-identifier</key><string>TEAM123456.${id}</string><key>get-task-allow</key><false/>${more}</dict></dict></plist>`);

async function bundle(path: string, id: string, kind: string) {
  await Bun.write(join(folder, path, "Info.plist"), `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleExecutable</key><string>Run</string><key>CFBundlePackageType</key><string>${kind}</string></dict></plist>`);
  await Bun.$`cp /usr/bin/true ${join(folder, path, "Run")}`.quiet();
}

async function sign(profiles: Record<string, string>, identity = "-") {
  await bundle("Shop.app", "org.sample.shop", "APPL");
  await bundle("Shop.app/PlugIns/PushPictures.appex", "org.sample.shop.PushPictures", "XPC!");
  await Bun.write(join(folder, "stage/entitlements"), 'aps-environment\t"development"\n');
  await Bun.write(join(folder, "bin/security"), '#!/bin/sh\ncp "$4" "$6"\n'); // security cms -D -i in -o out
  await chmod(join(folder, "bin/security"), 0o755);
  const source = await readFile(join(import.meta.dir, "build.sh"), "utf8");
  const functions = ["add_entitlements", "sign_app", "sign_bundle"].map((name) => new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, "m").exec(source)![0]);
  await Bun.write(join(folder, "sign.sh"), `set -eu\nstage=$1/stage\n${functions.join("\n")}\nmkdir "$1/tmp"\nsign_app "$1/Shop.app" "$1/tmp"\n`);
  const env = { ...process.env, PATH: `${folder}/bin:${process.env.PATH}`, VENULE_IOS_SIGN_IDENTITY: identity, ...Object.fromEntries(Object.entries(profiles).map(([name, id]) => [name, join(folder, `${id}.mobileprovision`)])) };
  const done = Bun.spawnSync(["sh", join(folder, "sign.sh"), folder], { env, stdout: "pipe", stderr: "pipe" });
  return { code: done.exitCode, said: done.stdout.toString(), wrong: done.stderr.toString() };
}

const entitlements = async (path: string) =>
  (await Bun.$`codesign -d --entitlements - --xml ${join(folder, "Shop.app", path)} | plutil -convert json -o - -`.quiet()).json() as Promise<Record<string, unknown>>;

test.skipIf(!onMac)("an app that wants pushes gets the kind its profile has, and its extension a signature of its own", async () => {
  await profile("org.sample.shop", "<key>aps-environment</key><string>production</string>");
  await profile("org.sample.shop.PushPictures");
  expect((await sign({ VENULE_IOS_PROFILE: "org.sample.shop", VENULE_IOS_EXTENSION_PROFILE: "org.sample.shop.PushPictures" })).said).toBe("signed: yes\n");
  expect(await entitlements("")).toEqual({ "application-identifier": "TEAM123456.org.sample.shop", "aps-environment": "production" });
  expect(await entitlements("PlugIns/PushPictures.appex")).toEqual({ "application-identifier": "TEAM123456.org.sample.shop.PushPictures" });
});

test.skipIf(!onMac)("without a profile for it, the extension is left out", async () => {
  await profile("org.sample.shop", "<key>aps-environment</key><string>production</string>");
  expect((await sign({ VENULE_IOS_PROFILE: "org.sample.shop" })).said).toBe("left out: PushPictures\nsigned: yes\n");
  expect(await Bun.$`ls ${join(folder, "Shop.app")}`.text()).not.toContain("PlugIns");
});

test.skipIf(!onMac)("an identity that isn't there is an error", async () => {
  await profile("org.sample.shop", "<key>aps-environment</key><string>production</string>");
  const failed = await sign({ VENULE_IOS_PROFILE: "org.sample.shop" }, "Nobody: at all");
  expect(failed.code).not.toBe(0);
  expect(failed.said).not.toContain("signed: yes");
});

test.skipIf(!onMac)("a profile without pushes, or for something else, is refused", async () => {
  await profile("org.sample.shop");
  const refused = await sign({ VENULE_IOS_PROFILE: "org.sample.shop" });
  expect(refused.code).not.toBe(0);
  expect(refused.wrong).toContain("doesn't allow aps-environment");
  await rm(join(folder, "tmp"), { recursive: true });
  expect((await sign({ VENULE_IOS_PROFILE: "org.sample.shop", VENULE_IOS_EXTENSION_PROFILE: "org.sample.shop" })).wrong).toContain("does not match bundle ID");
});
