import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import { guide, guideTopics, publicItems } from "./guide.ts";
import { pages, pageText } from "./pages.ts";

const root = join(import.meta.dir, "../../..");

test("every topic has a summary and some text", async () => {
  const topics = await guideTopics(root);
  expect(topics.map(({ name }) => name)).toContain("database");
  for (const { name, summary } of topics) {
    expect(summary.length).toBeGreaterThan(10);
    expect((await guide(root, name))!.length).toBeGreaterThan(60);
  }
  expect(await guide(root, "nonsense")).toBeNull();
});

test("the website's pages are topics, and lead to topics that exist", async () => {
  const names = new Set((await guideTopics(root)).map(({ name }) => name));
  for (const name of ["drawing", "accessibility", "speed", "settings", "gestures", "testing", "errors"]) expect(names).toContain(name);
  expect((await guideTopics(root)).length).toBe(names.size);
  const texts = await Promise.all([...names].filter((name) => name !== "views" && name !== "kit").map(async (name) => [name, (await guide(root, name))!] as const));
  for (const [name, text] of texts) {
    // Some code says \`venule guide <topic>\`, which is no topic.
    for (const [, to] of text.matchAll(/`venule guide ([\w-]+)`/g)) expect(names, `${name} leads to ${to}`).toContain(to!);
    expect(text, name).not.toMatch(/\]\(\/|^```|[Ii]mplemented in/m);
    for (const [, file] of text.matchAll(/(?<![\w/.`])(\w+)\.blood\b/g)) expect(names, `${name} leads to the source of ${file}`).not.toContain(file!);
  }
  expect((await pages(root)).length).toBeGreaterThan(40);
  expect(await guide(root, "store")).toContain("version_code");
});

test("a page and the functions of the same name are one topic", async () => {
  const camera = (await guide(root, "camera"))!;
  expect(camera).toContain("- **What it's for:**");
  expect(camera).toContain("pub fn Phone.take_photo(");
  expect(await guide(root, "network")).toContain("Every function and type: `venule guide http`");
});

test("a page loses its links and fences, and nothing else", () => {
  const page = ["# Page", "", "See [Lists](/docs/lists#rows), [here](#below), [Device](/docs/phone/device) and [Node](https://nodejs.org).", "", "```blood src/main.blood", "let a = b[0](c)", "", "```", "", "```sh", "venule check", "```"].join("\n");
  expect(pageText(page)).toBe(["# Page", "", "See Lists (`venule guide lists`), here, Device (`venule guide device`) and Node (https://nodejs.org).", "",
    "src/main.blood:", "", "    let a = b[0](c)", "", "", "    venule check"].join("\n"));
});

test("every request a topic can make is described in it, for tests that answer it", async () => {
  // Sent by the host, by the framework itself, or a whole family that one line describes.
  const OWN = new Set(["cancel", "accessible.elements"]);
  for (const path of [...new Bun.Glob("framework/{core,modules/*}/*.blood").scanSync(root), ...new Bun.Glob("libraries/*/*.blood").scanSync(root)]) {
    const topic = basename(path, ".blood");
    if (/_tests$/.test(topic) || ["app", "touch"].includes(topic)) continue;
    const sent = [...(await Bun.file(join(root, path)).text()).matchAll(/\b(?:p|phone)\.send\(\s*"([\w.]+)"/g)].map((match) => match[1]!).filter((name) => !OWN.has(name));
    const text = sent.length === 0 ? "" : (await guide(root, topic))!;
    if (sent.length > 0) expect(text, topic).toContain("Wire format");
    for (const name of sent) expect(text, `${topic} describes ${name}`).toMatch(new RegExp(`^- .*\`${name.replaceAll(".", "\\.")}\`.*: `, "m"));
  }
});

test("the basics begin with the app that init writes", async () => {
  const basics = (await guide(root, "basics"))!;
  expect(basics).toContain("    namespace app\n");
  expect(basics).toContain("    impl venule.App<Msg> for State {");
  expect(basics).toContain("venule check");
  expect(await guide(root, "classic")).toContain("impl venule.MobileApp<Msg> for App {");
  expect(await guide(root, "platforms")).toContain("native/android/Scanner.java");
});

test("a topic shows what an app can call, not how it works inside", async () => {
  const location = (await guide(root, "location"))!;
  expect(location).toContain("pub fn Phone.watch_location(mut p: Phone, meters: u32) -> u32");
  expect(location).toContain("pub latitude: f64");
  expect(location).not.toContain("p.send(");
});

test("signatures keep their comment and lose their body", () => {
  const source = ["/// Adds one.", "@inline", "pub fn add(", "    a: u32,", ") -> u32 {", "    a + 1u32", "}", "", "fn hidden() {}", "pub const TOP: f32 = 4.0"].join("\n");
  expect(publicItems(source)).toBe("/// Adds one.\npub fn add(\n    a: u32,\n) -> u32\n\npub const TOP: f32 = 4.0");
});
