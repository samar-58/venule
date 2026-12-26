/**
 * Tells both systems which languages an app has, from its files in assets/languages. Without that iOS and Android
 * offer none in their settings, and their own words in the app stay in English. See framework/core/languages.blood.
 */
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { MobileManifest } from "./manifest.ts";
import { readText } from "./sys.ts";

export interface AppLanguages {
  /** Such as "pt-BR", in the order of the alphabet. */
  readonly tags: readonly string[];
  /** The one for everybody else. */
  readonly main: string;
}

const TAG = /^[a-z]{2,3}([-_][a-z]{4})?([-_]([a-z]{2}|\d{3}))?$/i;

const MAIN = /\bfn\s+main_language\s*\([^)]*\)\s*->\s*str\s*\{\s*"([^"]+)"\s*\}|\.start\s*\(\s*mut\s+[\w.]*phone\s*,\s*"([^"]+)"\s*\)/;

/** Null for an app without language files. */
export async function appLanguages(root: string, manifest: MobileManifest): Promise<AppLanguages | null> {
  const files = await readdir(join(root, "assets/languages")).catch(() => []);
  const tags = files
    .filter((name) => name.endsWith(".json") && TAG.test(name.slice(0, -5)))
    .map((name) => name.slice(0, -5).replaceAll("_", "-"))
    .sort();
  if (tags.length === 0) return null;

  // The app names its main language: fn main_language(_s: State) -> str { "en" }, or, where it looks after its
  // languages itself, s.languages.start(mut s.phone, "en").
  const app = join(root, dirname(manifest.app.entry));
  const sources = (await readdir(app, { recursive: true }).catch(() => [])).filter((name) => /(?<!_tests)\.blood$/.test(name)).sort();
  for (const name of sources) {
    const main = MAIN.exec(await readText(join(app, name)))?.slice(1).find((tag) => tag !== undefined)?.replaceAll("_", "-");
    if (main !== undefined && tags.includes(main)) return { tags, main };
  }
  return { tags, main: tags.includes("en") ? "en" : tags[0]! };
}

/** What Android lists under the app's languages: res/xml/venule_languages.xml. */
export function localeConfig({ tags }: AppLanguages): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<locale-config xmlns:android="http://schemas.android.com/apk/res/android">',
    ...tags.map((tag) => `    <locale android:name="${tag}" />`),
    "</locale-config>",
    "",
  ].join("\n");
}
