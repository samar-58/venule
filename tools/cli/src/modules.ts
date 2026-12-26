/**
 * The features that come with Venule and are only in an app that uses them: a folder each in framework/modules, laid out
 * like a library. Their Blood code is always there. This finds out whose native code a build needs.
 */
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { appSources, bloodFiles, sourcesFolder, withoutComments } from "./features.ts";
import { coreFolder, SOURCES } from "./framework.ts";
import { LIBRARY, nativeFolders } from "./libraries.ts";
import { readLibraryInfo } from "./library_info.ts";
import type { MobileManifest } from "./manifest.ts";
import { readText, writeText } from "./sys.ts";

export interface Module {
  readonly name: string;
  readonly services: readonly string[];
  readonly needs: readonly string[];
  /** Full paths, without tests. */
  readonly blood: readonly string[];
  readonly java: readonly string[];
}

/** Which modules go into a build. */
export interface Picked {
  readonly included: readonly Module[];
  readonly leftOut: readonly Module[];
  /** By module, where the app uses it, such as `src/main.blood:12`. */
  readonly because: ReadonlyMap<string, string>;
}

/** All there are. None in an app that has an older framework in its folder. */
export async function findModules(root: string): Promise<Module[]> {
  const folder = join(root, SOURCES, "modules");
  if (!existsSync(folder)) return [];
  return Promise.all((await readdir(folder)).filter((name) => existsSync(join(folder, name, LIBRARY))).sort().map(async (name) => {
    const inside = (await readdir(join(folder, name), { recursive: true })).sort().map((path) => join(folder, name, path));
    const { services, needs } = await readLibraryInfo(join(folder, name));
    return {
      name, services, needs,
      blood: inside.filter((path) => path.endsWith(".blood") && !path.endsWith("_tests.blood")),
      java: inside.filter((path) => path.endsWith(".java")),
    };
  }));
}

const functionsIn = (code: string) => code.split(/^(?=(?:pub |priv )?fn )/m)
  .flatMap((body) => { const name = /^(?:pub |priv )?fn (\w+)\.(\w+)/.exec(body); return name === null ? [] : [{ of: name[1]!, name: name[2]!, body }]; });
const anyOf = (names: Iterable<string>) => [...names].join("|") || "(?!)";

/** What Blood code has in it when it uses `module`: there is no other way to reach one. */
async function signs({ blood, services }: Module, core: readonly { name: string; body: string }[]): Promise<RegExp> {
  const code = (await Promise.all(blood.map(readText))).map(withoutComments).join("\n");
  const asked = `"(?:${anyOf(services)})\\.[a-z_]`;
  const methods = new Set(functionsIn(code).filter((one) => one.of === "Phone").map((one) => one.name));
  // The framework's short forms, such as `Cmds.current_location`, which call one of those.
  for (let before = -1; before < methods.size;) {
    before = methods.size;
    const reaches = new RegExp(`\\.(?:${anyOf(methods)})\\s*\\(|${asked}`);
    for (const { name, body } of core) if (reaches.test(body)) methods.add(name);
  }
  const names = [...code.matchAll(/^pub (?:struct|enum|trait|const|fn) (\w+)(?![\w.])/gm)].map((found) => found[1]!);
  return new RegExp(`\\.(?:${anyOf(methods)})\\s*\\(|\\bvenule\\.(?:${anyOf(names)})\\b|${asked}`);
}

/** What venule.toml says of work that an app's packages do, and whose it is. */
const BACKGROUND = { sound: "sound", location: "location", refresh: "background", transfers: "transfers" } as const;

/** Picks the modules an app uses. `everything` is for `venule dev`: the app installed first runs code written later. */
export async function pickModules(root: string, manifest: MobileManifest, everything = false): Promise<Picked> {
  const all = await findModules(root);
  const because = new Map<string, string>();
  const use = (name: string, at: string) => { if (!because.has(name)) because.set(name, at); };

  for (const name of manifest.app.modules ?? []) {
    if (!all.some((module) => module.name === name)) {
      throw new Error(`venule.toml: there is no module called ${name}. There are ${all.map((module) => module.name).join(", ")}.`);
    }
    use(name, "venule.toml");
  }
  for (const name of manifest.app.background ?? []) use(BACKGROUND[name], "venule.toml");
  if (manifest.app.signIn !== undefined) use("sign_in", "venule.toml");

  const sources = await sourcesFolder(root, manifest);
  const libraries = join(sources, "libraries");
  const core = await Promise.all((await bloodFiles(coreFolder(sources))).map((path) => readText(join(coreFolder(sources), path))));
  const functions = core.map(withoutComments).flatMap(functionsIn);
  const blood = await appSources(root, manifest);
  const native = await Promise.all((await nativeFolders(root)).map(async ({ path }) => {
    const names = (await readdir(join(path, "android"), { recursive: true }).catch(() => [])).filter((name) => name.endsWith(".java"));
    return Promise.all(names.map(async (name) => ({ path: `${basename(path)}/android/${name}`, source: withoutComments(await readText(join(path, "android", name))) })));
  }));
  for (const module of all) {
    const search = (files: readonly { path: string; source: string }[], sign: RegExp) => {
      for (const { path, source } of files) {
        const at = source.search(sign);
        if (at >= 0) use(module.name, `${path}:${source.slice(0, at).split("\n").length}`);
      }
    };
    search(blood, await signs(module, functions));
    search(native.flat(), new RegExp(`\\b(?:${anyOf(module.java.map((path) => basename(path, ".java")))})\\s*\\.`));
  }

  if (existsSync(libraries)) {
    for (const name of await readdir(libraries)) {
      if (!existsSync(join(libraries, name, LIBRARY))) continue;
      for (const need of (await readLibraryInfo(join(libraries, name))).needs) use(need, `libraries/${name}`);
    }
  }
  // Maps go on with what is added while they are looked through.
  for (const name of because.keys()) for (const need of all.find((module) => module.name === name)?.needs ?? []) use(need, name);

  const isIn = ({ name }: Module) => everything || because.has(name);
  return { included: all.filter(isIn), leftOut: all.filter((module) => !isIn(module)), because };
}

/** `dev.venule.LeftOut`, by which the host tells that a service's module isn't there, and which one that is. */
export async function writeLeftOutJava(path: string, leftOut: readonly Module[]): Promise<string> {
  const cases = leftOut.flatMap(({ name, services }) => services.map((service) => `            case "${service}": return "${name}";\n`));
  await writeText(path, `package dev.venule;

final class LeftOut {
    static String module(String service) {
        switch (service) {
${cases.join("")}            default: return null;
        }
    }
}
`);
  return path;
}

/** The same for iPhones. */
export const leftOutObjectiveC = (leftOut: readonly Module[]): string => `#import "PhoneServices.h"
__attribute__((constructor)) static void sayWhatIsLeftOut(void) {
${leftOut.flatMap(({ name, services }) => services.map((service) => `    PhoneLeftOut(@"${name}", @"${service}");\n`)).join("")}}
`;
