/**
 * `venule guide` teaches the framework to people and coding agents. All but a few pages are read from the
 * comments and signatures of the installed code, so it can't fall behind it.
 */
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { resolveLockedUiPackage } from "./android.ts";
import { bloodFiles } from "./features.ts";
import { firstApp } from "./framework.ts";
import { LIBRARIES_GUIDE } from "./libraries.ts";
import { findModules } from "./modules.ts";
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
  \`v.screens\` and \`v.sheet\` lead from one to another.
- Everything has a look that suits light, dark, larger text and every direction of writing. \`fn look\` in the app changes
  colors and sizes everywhere.
- \`venule guide simple_view\` has all of it. \`v.ui\` is Blood's own view for the rest: \`venule guide views\`.

## Asking the phone and the internet
- While something is drawn: \`if s.loading { v.load_json(URL, Msg.Loaded) }\`, with \`Loaded(Result<Vec<Song>, str>)\` in Msg.
  It starts when it is first drawn and stops when it no longer is. So do \`v.every\`, \`v.after\` and \`v.ask\`.
- Once, because of a message: \`.Locate => phone.current_location(10_000, .Located)\`, and then
  \`.Located => match venule.location_reply(phone.reply) { ... }\`.
- Anything else: \`phone.ask(phone.raw.pick_contact(), .Picked)\`. \`phone.raw\` has every request there is.
- People are asked before the camera and the location are used. Say why in venule.toml: \`venule guide store\`.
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
1. \`venule check\` finds mistakes in a second or two, and permissions that aren't declared.
2. \`venule test\` runs the app without a phone: \`venule guide simple\` has \`try_app\`, and \`venule guide testing\` shows how to
   tap, type and answer requests.
3. \`venule dev\` runs it on a phone or simulator and reloads within seconds of a save. \`venule dev ios\` and
   \`venule dev android\` choose.
4. \`venule build ios\` or \`android\`. Add \`--release\` for the app people get.
Every \`venule\` command takes \`--json\`. Look at the app on both platforms before calling it done.
\`venule upgrade\` moves an app to the Venule that is installed.
`;

const PLATFORMS = `# Platform-specific code

Keep the app's behavior shared in \`src/main.blood\`. Put native additions in the matching folder:

    native/android/Scanner.java
    native/ios/Scanner.swift
    native/ios/Scanner.m

Venule only packages native files for the target being built. Shared Blood code calls the native capability through a
typed service, so the app does not need JavaScript checks or runtime platform strings.

Framework-level Blood entrypoints already have separate \`android.blood\` and \`ios.blood\` host files. App projects
normally leave those generated files alone. Add a native library when the platform behavior needs a real Android or iOS API.

Check both targets with:

    venule check
    venule build --platform ios
    venule build --platform android

For a shared app API, put the Android implementation under \`native/android\` and the iOS implementation under
\`native/ios\`. The app then calls one stable Blood API on both phones.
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

const firstSentence = (text: string): string => /^[\s\S]*?[.:](?=\s|$)/.exec(text)?.[0].replace(/\s+/g, " ").replace(/:$/, ".") ?? text;

/** Files that matter to the hosts but not to someone writing an app. */
const INTERNAL = new Set(["app", "touch"]);

async function hostFiles(root: string): Promise<Map<string, string>> {
  const core = join(root, "framework/core");
  const paths = [...(await bloodFiles(core)).map((name) => join(core, name)), ...(await findModules(root)).flatMap((module) => module.blood)];
  paths.sort((a, b) => (basename(a) < basename(b) ? -1 : 1));
  const files = new Map<string, string>();
  for (const path of paths) {
    const name = basename(path, ".blood");
    if (!INTERNAL.has(name)) files.set(name, await readText(path));
  }
  return files;
}

const STORE = `# Permissions, icons and builds for the stores

All of it is in \`venule.toml\`. Everything here is optional until you publish:

    [app]
    name = "todo"
    display_name = "Todo"
    version = "1.0.0"
    icon = "assets/icon.png"           # a square PNG, 1024x1024 or larger
    orientation = "portrait"           # default | portrait | landscape. Tablets with Android 16 ignore it.
    schemes = ["todo"]                 # todo:// links open the app

    [app.splash]
    background = "#0c0c0e"
    image = "assets/splash.png"

    [targets.ios]
    bundle_id = "com.yourname.todo"    # yours for good once published
    build_number = 1                   # higher for every upload
    uses_non_exempt_encryption = false # if HTTPS is all the app does

    [targets.ios.permissions]
    camera = "Take photos of your receipts."

    [targets.android]
    application_id = "com.yourname.todo"
    version_code = 1                   # higher for every upload
    adaptive_icon_background = "#0c0c0e"
    permissions = ["camera"]

## Permissions
Declare what people are asked for. A build stops when the app's code uses something that isn't declared, and
says what to add. On iPhone you write the reason people read when they are asked, so say what it's for.

| Used for | Android \`permissions\` | iPhone reason |
| --- | --- | --- |
| \`take_photo\`, \`open_camera\` | camera | camera |
| \`current_location\`, \`watch_location\` | location | location |
| \`watch_motion(.Heading)\` | | location |
| \`record_sound\`, \`record_video\` | microphone | microphone |
| \`schedule_notification\` and the like | notifications | |
| \`authenticate\` | | face_id |
| \`save_photo\` | | photos |
| \`add_calendar_event\` | | calendars |

Full names such as \`android.permission.READ_CONTACTS\` and \`NSContactsUsageDescription\` work too. The build adds
what is given without asking, such as the internet and vibration, when the app's code uses it.

Sound, location, sign-in and other features are only in apps that use them: a build finds that out from the code, and
\`venule doctor\` says which and where. When it misses one, a call fails with "isn't in this build". Name it then:

    [app]
    modules = ["sound"]

Work in the background is declared the same way. Only when a package you added does the work, name it:

    [app]
    background = ["sound", "location", "refresh", "transfers"]

Signing in needs the address the provider sends people back to, for Android, and a yes for Sign in with Apple:

    [app.sign_in]
    redirects = ["com.yourname.todo.signin:/google"]
    apple = true

An \`AndroidManifest.xml\` or \`Info.plist\` with permissions of its own keeps working. Once \`venule.toml\` lists
some, that list counts for everything named above.

## Check before you upload
    venule doctor --store

## Google Play
    export VENULE_ANDROID_KEYSTORE_PASSWORD=...
    venule signing --init-android upload.keystore   # once. Keep it safe, and out of git.
    venule build --platform android --release --format aab --keystore upload.keystore

    venule publish android                          # to your internal testers. It asks before it sends anything.

The \`native-debug-symbols.zip\` beside the \`.aab\`, and the \`mapping.txt\` of an app with Android libraries, go along so
that crash reports have names in them. \`venule publish setup\` explains the first time.

## App Store and TestFlight
    venule signing --inspect-profile AppStore.mobileprovision
    VENULE_IOS_SIGN_IDENTITY="Apple Distribution: ..." \\
      VENULE_IOS_PROFILE=AppStore.mobileprovision \\
      venule build --platform ios --release --format ipa
    venule publish ios                              # to TestFlight

Keep the \`.dSYM\` of every build you upload, to put names in its crash reports.
`;

export async function guideTopics(root: string): Promise<GuideTopic[]> {
  return [
    { name: "basics", summary: "How an app is put together, rules, and how to check your work." },
    { name: "platforms", summary: "How to add Android or iOS-specific native code behind one shared app API." },
    { name: "classic", summary: "An app that draws, saves and asks for everything itself, as all were written before." },
    { name: "store", summary: "What an app declares, icons, splash screens, signing, and builds for both stores." },
    { name: "libraries", summary: "Your own Swift and Java, Maven libraries, Swift packages, and libraries to share." },
    { name: "views", summary: "Everything `v.` can draw, and every field of a style." },
    { name: "kit", summary: "Ready-made controls: switches, sliders, dialogs, menus and more." },
    ...[...(await hostFiles(root))].map(([name, source]) => ({ name, summary: firstSentence(heading(source)) })),
  ];
}

/** The text for a topic, or null when there is none by that name. */
export async function guide(root: string, topic: string): Promise<string | null> {
  if (topic === "basics") return `${FOLDER}${(await firstApp(root)).trimEnd().replace(/^(?=.)/gm, "    ")}\n${BASICS}`;
  if (topic === "platforms") return PLATFORMS;
  if (topic === "classic") return CLASSIC;
  if (topic === "store") return STORE;
  if (topic === "libraries") return LIBRARIES_GUIDE;
  if (topic === "views" || topic === "kit") {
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
  const source = (await hostFiles(root)).get(topic);
  return source === undefined ? null : `# ${topic}\n\n${heading(source)}\n\n${publicItems(source.slice(source.indexOf("\nnamespace")))}\n`;
}
