/**
 * `venule guide` teaches the framework to people and coding agents, without the internet. It has the website's pages
 * (see pages.ts), and every function and type from the comments and signatures of the installed code. So neither
 * can fall behind.
 */
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { resolveLockedUiPackage } from "./android.ts";
import { bloodFiles } from "./features.ts";
import { firstApp } from "./framework.ts";
import { LIBRARIES_GUIDE } from "./libraries.ts";
import { findModules } from "./modules.ts";
import { pages, pageText } from "./pages.ts";
import { readText } from "./sys.ts";

export interface GuideTopic {
  readonly name: string;
  readonly summary: string;
}

const FOLDER = `# Writing a Venule app

    src/main.blood     the app. More files beside it are part of it.
    assets/            pictures, sounds and languages/en.json, if it has any.
    venule.toml        its name, icon, permissions and the Venule version it is built with.
    native/            your own Swift, Objective-C and Java, if it has any: \`venule guide libraries\`.
    build/             what is made of it. Everything in here can be thrown away.

An app is what it remembers, what can happen, what each thing does, and what it looks like. This is a whole one:

`;

const BASICS = `
\`on\` changes the state when a message arrives, and is where the phone is asked for things that happen once.
\`draw\` turns the state into a screen after every message. Nothing else holds state, and nothing blocks.
The state is saved and put back by itself. Every field needs a default.

## Drawing
- \`v.screen("Title") { v => ... }\` gives a header, and \`v.page { v => ... }\` scrolls what is in it. \`v.card\`, \`v.row\` and
  \`v.col\` put things together, \`v.list(count, 64.0) { v, i => ... }\` draws a list of any length, and \`v.tabs\`,
  \`v.screens\` and \`v.sheet\` lead from one to another: \`venule guide layout\`, \`lists\` and \`navigation\`.
- Everything has a look that suits light, dark, larger text and every direction of writing. \`fn look\` in the app changes
  colors and sizes everywhere.
- \`venule guide simple_view\` has every function on \`v\`. \`v.ui\` is Blood's own view for the rest: \`venule guide views\`.
- Rings, charts, glows and what moves by rules of its own: \`venule guide drawing\`. Dragging: \`venule guide gestures\`.
- Say what you draw yourself is, for people who can't see it: \`venule guide accessibility\`.

## Asking the phone and the internet
- While something is drawn: \`if s.loading { v.load_json(URL, Msg.Loaded) }\`, with \`Loaded(Result<Vec<Song>, str>)\` in Msg.
  It starts when it is first drawn and stops when it no longer is. So do \`v.every\`, \`v.after\` and \`v.ask\`.
- Once, because of a message: \`.Locate => phone.current_location(10_000, .Located)\`, and then
  \`.Located => match venule.location_reply(phone.reply) { ... }\`. \`venule guide phone\` lists a topic for each feature.
- Anything else: \`phone.ask(phone.raw.pick_contact(), .Picked)\`. \`phone.raw\` has every request there is.
- People are asked before the camera and the location are used. Say why in venule.toml: \`venule guide settings\`.
- \`v.picture(.Asset("logo.png"), "Our logo", 80.0, 80.0)\`, \`.Stored(key)\` and \`.Web(url)\` load and forget pictures.
- With \`fn main_language(_s: State) -> str { "en" }\` and assets/languages/en.json, \`v.translate("title")\` is in the person's
  language.

## Things that surprise people new to Blood
- \`let\` makes a variable you can change. There is no \`let mut\`; \`mut\` marks a parameter that is changed.
- A value you only read can't be moved into something that keeps it: write \`.clone()\`.
- A top-level value is a \`const\`.
- In a struct literal, \`..base\` goes last: \`{ x: 1, ..base }\`.
- \`Vec.insert\` and \`Vec.remove\` can fail: \`let _ = try items.remove(i)\`.
- A function that draws takes \`mut v: venule.View<Msg>\` and is called with \`mut v\`.
- \`.None\` sometimes needs its type: \`let x: Option<str> = .None\`.

## Checking your work, fastest first
1. \`venule check\` finds mistakes in a second or two, and permissions that aren't declared. \`venule guide errors\` says what to
   write instead.
2. \`venule test\` runs the app without a phone. \`venule guide testing\` shows how to tap, type and answer requests.
3. \`venule dev\` runs it on a phone or simulator and reloads within seconds of a save. \`venule dev ios\` and
   \`venule dev android\` choose.
4. \`venule build ios\` or \`android\`. Add \`--release\` for the app people get.
Every \`venule\` command takes \`--json\`: \`venule guide commands\`. Look at the app on both platforms before calling it done.
When something stutters, \`venule guide speed\` says how to measure it.
\`venule upgrade\` moves an app to the Venule that is installed.
`;

const PLATFORMS = `# Code that only one phone has

Most apps need none: \`src/\` is the whole app on both phones, and the framework answers for each. Write native code when the
app needs something of the phone that no topic of this guide has. There is a file for each phone, and both answer the same
name:

    native/ios/Scanner.swift         Swift. Its service answers "scanner.read".
    native/ios/Scanner.m             or Objective-C instead.
    native/android/Scanner.java      Java. The method \`read\` of the class \`Scanner\` answers "scanner.read".

The app asks by that name, and gets a message with the answer. It is the same on both phones:

    .Scan => { let _ = phone.ask(phone.raw.send("scanner.read", [], []), .Scanned) }
    .Scanned => if phone.reply.ok { s.code = phone.reply.values[0].clone() } else { s.problem = phone.reply.error() }

- A build only takes in the native files of the phone it is for.
- A name that only one phone answers fails on the other with "unknown service", so handle that.
- \`venule check\` and \`venule test\` don't look at native files. Build for both phones:

    venule build ios
    venule build android

\`venule guide native\` has a whole example with both files and its test. \`venule guide libraries\` has Maven libraries, Swift
packages and libraries to share.

## One app that differs a little
The rest of an app can know which phone it is on, for example to show a hint about the Back button:

    .Began => { let _ = phone.ask(phone.raw.device_info(), .Known) }
    .Known => if venule.device_info_reply(phone.reply) is .Ok(info) { s.android = info.platform == "android" }

Permissions, icons and versions that differ go under \`[targets.ios]\` and \`[targets.android]\` in venule.toml:
\`venule guide settings\`.
`;

const CLASSIC = `# Apps with everything in their own hands

The way every app was written before \`venule.App\`, which is made with it. It keeps working, and is for an app that
draws, saves and asks for everything itself: \`venule guide basics\` is the shorter way.

An app is one value. \`draw\` turns it into a screen, and \`on\` changes it when a message arrives.
Nothing else holds state, and nothing blocks.

    pub enum Msg { Refresh, Reply { reply: venule.Reply }, Look { dark: bool } }

    pub struct App {
        phone: venule.Phone = venule.Phone.new()
        request: u32 = 0u32
        theme: ui.tokens.Theme = .Dark
        news: str = "Nothing yet"
    }

    pub fn App.open(_saved: [u8]) -> App { App {} } // \`_saved\` is what \`save\` last returned.

    impl venule.MobileApp<Msg> for App {
        fn save(_s: App) -> Vec<u8> { [] }
        fn requests(mut s: App) -> Vec<venule.Request> { s.phone.take() }
        fn receive(_s: App, event: venule.PhoneEvent) -> Option<Msg> {
            match event {
                .Reply { reply } => .Some(.Reply { reply: reply.clone() })
                .Appearance { dark, .. } => .Some(.Look { dark })
                _ => .None
            }
        }
    }

    impl ui.App<Msg> for App {
        fn draw(s: App, mut v: ui.View<Msg>) {
            v.vstack(12.0, |mut v| {
                v.text("news", s.news, ui.StyleId.none())
                v.button("refresh", "Refresh", .Refresh)
            })
        }
        fn on(mut s: App, msg: Msg, mut _cmds: ui.Cmds<Msg>) {
            match msg {
                .Refresh => { s.request = s.phone.http_get("https://example.com") }
                .Reply { reply } => {
                    if reply.id == s.request && venule.http_reply(reply) is .Ok(r) { s.news = r.text() }
                }
                .Look { dark } => { s.theme = if dark { .Dark } else { .Light } }
            }
        }
    }

## Rules
- Give each sibling view a different key. A view keeps its place, scrolling and focus by its key.
- Ask the phone for something with a \`Phone\` method. It returns an id; track many in-flight requests with \`Pending<Tag>\` (\`s.pending.track(id, .Tag)\` and \`s.pending.take(reply)\`), or match a single one against \`Reply.id\`.
- \`watch_\` requests reply many times. Stop one with \`s.phone.cancel(id)\`.
- Ask for a permission before using the camera, microphone, location or notifications.
- Use \`rows\` for a list that can grow long, and \`feed\` when its rows differ in height, as in a chat. Draw each row with a function of its own.
- Colors and sizes go in \`v.style(ui.Style { .. })\`. Take colors from \`ui.Theme.light()\` or \`.dark()\`.
- A button's text is its name for screen readers and tests. Use \`tappable\` to name a picture or a card.
`;

/** Lists every `pub` item in a Blood source file with the comment above it. */
export function publicItems(source: string): string {
  const lines = source.split("\n");
  const out: string[] = [];
  let doc: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith("///")) { doc.push(line); continue; }
    if (line.startsWith("@")) continue;
    if (!line.startsWith("pub ")) { doc = []; continue; }
    const item: string[] = [];
    if (/^pub (struct|enum|trait|service)/.test(line)) {
      for (; i < lines.length; i += 1) {
        if (!/^\s+priv /.test(lines[i]!)) item.push(lines[i]!);
        if (lines[i] === "}" || (lines[i] === line && line.endsWith("}"))) break;
      }
    } else {
      for (; i < lines.length; i += 1) {
        const last = / \{( .*)?$/.test(lines[i]!) && !lines[i]!.trimEnd().endsWith(",");
        item.push(last ? lines[i]!.replace(/ \{( .*)?$/, "") : lines[i]!);
        if (last || line.startsWith("pub const")) break;
      }
    }
    out.push([...doc, ...item].join("\n"));
    doc = [];
  }
  return out.join("\n\n");
}

/** The comment at the top of a file, without its slashes. */
function heading(source: string): string {
  const end = source.split("\n").findIndex((line) => !line.startsWith("///"));
  return source.split("\n").slice(0, end).map((line) => line.replace(/^\/\/\/ ?/, "")).join("\n");
}

const firstSentence = (text: string): string => /^[\s\S]{10,}?[.:](?=\s|$)/.exec(text)?.[0].replace(/\s+/g, " ").replace(/:$/, ".") ?? text;

/** Says where to read on, and nothing about files that only the framework's own repository has. */
function readable(text: string, topics: ReadonlySet<string>): string {
  return text
    .replace(/(^|[ \n])Implemented in (?:[^.]|\.(?=\S))*\.(?=\s|$) ?/g, "$1")
    .replace(/ \(implemented in [^)]*\)|, implemented in [^:]*(?=:)/g, "")
    .replace(/(?<![\w/.`])(\w+)\.blood\b/g, (file, name: string) => (topics.has(name) ? `\`venule guide ${name}\`` : file))
    .replace(/\n{3,}/g, "\n\n");
}

/** Files that matter to the hosts but not to someone writing an app. */
const INTERNAL = new Set(["app", "touch"]);

/** What `venule add` puts in an app by its name alone. */
const VENULE_LIBRARIES = ["map", "purchases", "push"];

/** Which topics have the functions of a page that isn't called like them. */
const FUNCTIONS: Readonly<Record<string, readonly string[]>> = {
  "how-it-works": ["simple"],
  layout: ["simple_view", "views", "kit", "glass"],
  lists: ["rows", "feed"],
  drawing: ["views"],
  accessibility: ["accessible"],
  network: ["http"],
  files: ["transfers"],
  camera: ["live_camera", "images"],
  maps: ["map"],
  time: ["clock"],
  sensors: ["motion"],
  contacts: ["calendar"],
  web: ["embeds"],
  live: ["socket"],
  device: ["system"],
  native: ["libraries", "platforms"],
};

async function hostFiles(root: string): Promise<Map<string, string>> {
  const core = join(root, "framework/core");
  const paths = [
    ...(await bloodFiles(core)).map((name) => join(core, name)), ...(await findModules(root)).flatMap((module) => module.blood),
    ...VENULE_LIBRARIES.map((name) => join(root, "libraries", name, `${name}.blood`)).filter((path) => existsSync(path)),
  ];
  paths.sort((a, b) => (basename(a) < basename(b) ? -1 : 1));
  const files = new Map<string, string>();
  for (const path of paths) {
    const name = basename(path, ".blood");
    if (!INTERNAL.has(name)) files.set(name, await readText(path));
  }
  return files;
}

/** Topics written here, and those read from Blood's own `ui` package. */
const WRITTEN: readonly GuideTopic[] = [
  { name: "basics", summary: "How an app is put together, rules, and how to check your work." },
  { name: "platforms", summary: "Code that only one phone has, behind a name that both answer." },
  { name: "classic", summary: "An app that draws, saves and asks for everything itself, as all were written before." },
  { name: "store", summary: "What an app declares, icons, splash screens, signing, and builds for both stores: `settings` and `shipping` together." },
  { name: "libraries", summary: "Your own Swift and Java, Maven libraries, Swift packages, and libraries to share." },
  { name: "views", summary: "Everything `v.ui` can draw, and every field of a style." },
  { name: "kit", summary: "Ready-made controls: switches, sliders, dialogs, menus and more." },
];

/**
 * Every topic. `root` has the framework's code, and `installed` the pages: an app of the older kind has code of its own,
 * but no pages. A page and a file of the same name are one topic, with the page's summary.
 */
export async function guideTopics(root: string, installed = root): Promise<GuideTopic[]> {
  const written = [...WRITTEN, ...(await pages(installed)).map(({ name, summary }) => ({ name, summary }))];
  const names = new Set(written.map(({ name }) => name));
  const files = [...(await hostFiles(root))].filter(([name]) => !names.has(name));
  for (const [name] of files) names.add(name);
  return [...written, ...files.map(([name, source]) => ({ name, summary: firstSentence(readable(heading(source), names)) }))];
}

/** The pages that `store` is, a name from before there were any. */
const STORE = ["settings", "shipping"];

/** What the `ui` package has for `views` and `kit`. */
async function drawing(root: string, topic: "views" | "kit"): Promise<string> {
  const ui = await resolveLockedUiPackage(root);
  if (ui === null) return "The ui package isn't downloaded yet. Run `venule check` once, then ask again.\n";
  if (topic === "views") {
    const views = publicItems(await readText(join(ui.dir, "view.blood")))
      .split("\n\n").filter((item) => /^pub fn View\./m.test(item) && !/^\/\/\/ Internal/m.test(item));
    const slab = await readText(join(ui.dir, "slab/slab.blood"));
    const style = publicItems(slab).split("\n\n").filter((item) => /^pub struct (Style|Box|Font|Insets) /m.test(item));
    return `# Styles and boxes\n\n${style.join("\n\n")}\n\n# Views\n\n${views.join("\n\n")}\n`;
  }
  const names = (await readdir(join(ui.dir, "kit"))).filter((name) => name.endsWith(".blood") && !name.endsWith("_tests.blood")).sort();
  const parts = await Promise.all(names.map(async (name) =>
    `# ${name.replace(/\.blood$/, "")}\n\n${publicItems(await readText(join(ui.dir, "kit", name)))}`));
  return `Call these as \`ui.kit.name(mut v, ..)\`. They were made for desktop apps too, so check sizes on a phone.\n\n${parts.join("\n\n")}\n`;
}

/** The text for a topic, or null when there is none by that name. */
export async function guide(root: string, topic: string, installed = root): Promise<string | null> {
  if (topic === "basics") return `${FOLDER}${(await firstApp(root)).trimEnd().replace(/^(?=.)/gm, "    ")}\n${BASICS}`;
  if (topic === "platforms") return PLATFORMS;
  if (topic === "classic") return CLASSIC;
  if (topic === "store") return (await pages(installed)).filter(({ name }) => STORE.includes(name)).map(({ markdown }) => `${pageText(markdown)}\n`).join("\n");
  if (topic === "libraries") return LIBRARIES_GUIDE;
  if (topic === "views" || topic === "kit") return drawing(root, topic);
  const files = await hostFiles(root);
  const page = (await pages(installed)).find(({ name }) => name === topic);
  const source = files.get(topic);
  const parts: string[] = [];
  if (page !== undefined) {
    parts.push(pageText(page.markdown));
    const more = FUNCTIONS[topic] ?? [];
    if (more.length > 0) parts.push(`Every function and type: ${more.map((name) => `\`venule guide ${name}\``).join(", ")}`);
  }
  if (source !== undefined) {
    const text = `${heading(source)}\n\n${publicItems(source.slice(source.indexOf("\nnamespace")))}`;
    parts.push(`# ${page === undefined ? topic : "Every function and type"}\n\n${readable(text, new Set(files.keys()))}`);
  }
  return parts.length === 0 ? null : `${parts.join("\n\n")}\n`;
}
