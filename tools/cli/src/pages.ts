/**
 * The pages of venule.dev/docs, for reading without the internet. The website is where they are written: its
 * `bun run docs:guide` copies them to tools/cli/pages, and its `docs:check` compiles their examples and fails when
 * these copies differ. So change a page there, never here.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readJson, readText } from "./sys.ts";

export interface Page {
  /** The last part of its address: `camera` for /docs/phone/camera. */
  readonly name: string;
  readonly summary: string;
  readonly markdown: string;
}

export const PAGES = "tools/cli/pages";
const SITE = "https://venule.dev";

/** Every page, in the website's reading order. */
export async function pages(root: string): Promise<Page[]> {
  const folder = join(root, PAGES);
  if (!existsSync(join(folder, "order.json"))) return [];
  const { pages: names } = (await readJson(join(folder, "order.json"))) as { pages: string[] };
  return Promise.all(names.map(async (name) => {
    const markdown = await readText(join(folder, `${name}.txt`));
    const summary = /^- \*\*What it's for:\*\* (.+)$/m.exec(markdown)?.[1] ?? "";
    return { name, summary: withoutLinks(summary), markdown };
  }));
}

/** Links lead to other topics, and what has no topic to its address. */
function withoutLinks(text: string): string {
  return text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, words: string, to: string) => {
    if (to.startsWith("#")) return words;
    const topic = /^\/docs\/(?:phone\/)?([a-z-]+)(?:#.*)?$/.exec(to)?.[1];
    return `${words} (${topic === undefined ? to.replace(/^(?=\/)/, SITE) : `\`venule guide ${topic}\``})`;
  });
}

/** A page as the other topics look: code is indented, below the name of the file it is. */
export function pageText(markdown: string): string {
  const out: string[] = [];
  let inside = false;
  for (const line of markdown.trim().split("\n")) {
    const fence = /^```(.*)$/.exec(line);
    if (fence === null) {
      if (inside) out.push(line === "" ? "" : `    ${line}`);
      else if (!/^!\[[^\]]*\]\([^)]*\)$/.test(line)) out.push(withoutLinks(line));
      continue;
    }
    inside = !inside;
    const file = fence[1]!.split(/\s+/).find((word) => /[./]/.test(word));
    if (inside && file !== undefined) out.push(`${file}${/\bwrong\b/.test(fence[1]!) ? ", which the compiler refuses" : ""}:`, "");
  }
  return out.join("\n");
}
