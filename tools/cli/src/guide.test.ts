import { expect, test } from "bun:test";
import { join } from "node:path";
import { guide, guideTopics, publicItems } from "./guide.ts";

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

test("the basics begin with the app that init writes", async () => {
  const basics = (await guide(root, "basics"))!;
  expect(basics).toContain("    namespace app\n");
  expect(basics).toContain("    impl venule.App<Msg> for State {");
  expect(basics).toContain("venule check");
  expect(await guide(root, "classic")).toContain("impl venule.MobileApp<Msg> for App {");
  expect(await guide(root, "platforms")).toContain("native/android");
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
