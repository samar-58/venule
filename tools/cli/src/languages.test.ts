import { afterAll, beforeAll, expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAndroidBranding, prepareIosBranding } from "./branding.ts";
import { appLanguages, localeConfig } from "./languages.ts";
import { parseMobileManifest } from "./manifest.ts";

const repoRoot = join(import.meta.dir, "../../..");
let app: string;
let settings: ReturnType<typeof parseMobileManifest>;

beforeAll(async () => {
  app = await mkdtemp(join(tmpdir(), "venule-languages-"));
  for (const path of ["hosts/android/AndroidManifest.xml", "hosts/android/host.json", "hosts/android/res", "ios/Info.plist", "venule.toml", "package.blood", "examples/counter", "framework/core/phone.blood"]) {
    await cp(join(repoRoot, path), join(app, path), { recursive: true });
  }
  settings = parseMobileManifest(await Bun.file(join(app, "venule.toml")).text());
});
afterAll(() => rm(app, { recursive: true, force: true }));

test("an app without language files is built as before", async () => {
  expect(await appLanguages(app, settings)).toBeNull();
  const android = await prepareAndroidBranding(app, settings, join(app, "build/android"));
  expect(await Bun.file(android.manifestPath).text()).not.toMatch(/localeConfig|supportsRtl/);
  const ios = await prepareIosBranding(app, settings, join(app, "build/ios"));
  expect(await Bun.file(ios.infoPlistPath).text()).not.toMatch(/CFBundleLocalizations|CFBundleDevelopmentRegion/);
});

test("both systems learn the languages from the files, and the main one from the app", async () => {
  for (const name of ["en.json", "ar.json", "pt-BR.json", "zh_Hant.json", "notes.txt", "read me.json"]) await Bun.write(join(app, "assets/languages", name), "{}");
  expect(await appLanguages(app, settings)).toEqual({ tags: ["ar", "en", "pt-BR", "zh-Hant"], main: "en" });
  await Bun.write(join(app, "framework/classic/words.blood"), 'fn a(mut s: App) { s.languages.start(mut s.phone, "pt-BR") }');
  expect((await appLanguages(app, settings))?.main).toBe("pt-BR");
  await Bun.write(join(app, "framework/classic/words.blood"), 'impl venule.App<Msg> for State {\n    fn main_language(_s: State) -> str { "ar" }\n}');
  expect((await appLanguages(app, settings))?.main).toBe("ar");
  await Bun.write(join(app, "framework/classic/words.blood"), 'fn a(mut s: App) { s.languages.start(mut s.phone, "pt-BR") }');

  const android = await prepareAndroidBranding(app, settings, join(app, "build/android"));
  const xml = await Bun.file(android.manifestPath).text();
  expect(xml).toContain('android:localeConfig="@xml/venule_languages"');
  expect(xml).toContain('android:supportsRtl="true"');
  const config = await Bun.file(join(android.resDir, "xml/venule_languages.xml")).text();
  expect(config).toBe(localeConfig({ tags: ["ar", "en", "pt-BR", "zh-Hant"], main: "pt-BR" }));
  expect(config).toContain('<locale android:name="pt-BR" />');

  const ios = await prepareIosBranding(app, settings, join(app, "build/ios"));
  const plist = await Bun.file(ios.infoPlistPath).text();
  expect(plist).toMatch(/<key>CFBundleLocalizations<\/key>\s*<array><string>ar<\/string><string>en<\/string><string>pt-BR<\/string><string>zh-Hant<\/string><\/array>/);
  expect(plist).toMatch(/<key>CFBundleDevelopmentRegion<\/key>\s*<string>pt-BR<\/string>/);
});
