import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";

const root = join(import.meta.dir, "../../..");

async function sources(folder: string, pattern: RegExp): Promise<string[]> {
  const names = (await readdir(join(root, folder), { recursive: true })).filter((name) => pattern.test(name));
  return Promise.all(names.map((name) => Bun.file(join(root, folder, name)).text()));
}

/** The core's and the modules'. */
async function javaServices(): Promise<Array<{ name: string; source: string }>> {
  const paths = ["hosts/android/java/dev/venule/services/*.java", "framework/modules/*/android/*.java"].flatMap((folder) => [...new Bun.Glob(folder).scanSync(root)]);
  return Promise.all(paths.map(async (path) => ({ name: basename(path, ".java"), source: await Bun.file(join(root, path)).text() })));
}

const camel = (name: string) => name.replace(/_(.)/g, (_, letter: string) => letter.toUpperCase());

test("every service an app can ask for exists on both platforms", async () => {
  const wanted = new Set<string>();
  for (const source of await sources("framework", /(?<!_tests)\.blood$/)) {
    for (const [, name] of source.matchAll(/\bsend\(\s*"([^"]+)"/g)) wanted.add(name!);
  }
  wanted.delete("cancel"); // Every host handles it before looking for a service.
  expect(wanted.size).toBeGreaterThan(20);

  const ios = [...(await sources("ios", /\.m$/)), ...(await sources("framework/modules", /\.m$/))].join("\n");
  const classes = new Map((await javaServices()).map(({ name, source }) => [name, source]));
  const c = (await sources("hosts/android", /^[^/]+\.c$/)).join("\n");
  const missing: string[] = [];
  for (const name of wanted) {
    const [module, method] = name.split(".") as [string, string];
    if (!ios.includes(`PhoneRegister(@"${name}"`)) missing.push(`ios ${name}`);
    const type = camel(`_${module}`);
    const inJava = classes.get(type)?.includes(`public static void ${camel(method)}(Call call)`);
    if (!inJava && !c.includes(`"${name}"`)) missing.push(`android ${name}`);
  }
  expect(missing).toEqual([]);
});

test("what opens another app's screen on Android has a method for the answer, which is found by name", async () => {
  let opened = 0;
  for (const { source } of await javaServices()) {
    const calls = source.match(/\.startForResult\(.*call, /g)?.length ?? 0;
    const done = [...source.matchAll(/public static void (\w+)Done\(Call call, String keep, int code, Intent data\)/g)].map((match) => match[1]!);
    expect(done).toHaveLength(calls);
    for (const name of done) expect(source).toContain(`public static void ${name}(Call call)`);
    opened += calls;
  }
  expect(opened).toBeGreaterThan(5);
});

test("Android hosts do not name optional services", async () => {
  const names = [
    "LiveCamera", "Codes", "Sound", "Transfers", "Background", "Location", "SignIn", "SignInActivity",
    "Socket", "Motion", "Contacts", "Calendar", "Biometrics", "Notifications", "Database", "Embeds",
  ];
  const classes = new RegExp(`\\b(?:${names.join("|")})\\b`);
  const services = /["'](?:live_camera|sound|transfers|background|location|sign_in|socket|motion|contacts|calendar|biometrics|notifications|database|embeds)\.[a-z_]+["']/;
  const files = [
    ...(await readdir(join(root, "hosts/android"))).filter((name) => name.endsWith(".c")).map((name) => join(root, "hosts/android", name)),
    ...(await readdir(join(root, "hosts/android/java/dev/venule"))).filter((name) => name.endsWith(".java"))
      .map((name) => join(root, "hosts/android/java/dev/venule", name)),
  ];
  const found: string[] = [];
  for (const file of files) {
    const source = await Bun.file(file).text();
    if (classes.test(source) || services.test(source)) found.push(file);
  }
  expect(found).toEqual([]);
});
