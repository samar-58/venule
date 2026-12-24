/**
 * `venule guide` teaches the framework to people and coding agents. Everything but the basics is read from the
 * comments and signatures of the installed code, so it can't fall behind it.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { resolveLockedUiPackage } from "./android.ts";
import { LIBRARIES_GUIDE } from "./libraries.ts";
import { readText } from "./sys.ts";

export interface GuideTopic {
  readonly name: string;
  readonly summary: string;
}

const BASICS = `# Writing a Venule app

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
- Use \`rows\` for a list that can grow long. Draw each row with a function of its own.
- Colors and sizes go in \`v.style(ui.Style { .. })\`. Take colors from \`ui.Theme.light()\` or \`.dark()\`.
- A button's text is its name for screen readers and tests. Use \`tappable\` to name a picture or a card.

## Things that surprise people new to Blood
- \`let\` makes a variable you can change. There is no \`let mut\`; \`mut\` marks a parameter that is changed.
- A top-level value is a \`const\`.
- In a struct literal, \`..base\` goes last: \`{ x: 1, ..base }\`.
- \`Vec.insert\` and \`Vec.remove\` can fail with \`NotFound\`.
- A closure can't be stored, and can't hold rows and columns when it is itself passed on. Use a function.
- Sizes are \`.Fill\`, \`.Hug\` or \`.Fixed(40.0)\`.
- \`.None\` sometimes needs its type: \`let x: Option<str> = .None\`.

## Checking your work, fastest first
1. \`blood check --all-errors\` finds mistakes in a second or two.
2. \`blood test\` runs the app without a phone. \`venule guide testing\` shows how to tap, type and answer requests.
3. \`venule dev --platform ios\` or \`android\` runs it and reloads within seconds of a save.
4. \`venule build --platform ios\` or \`android\`. Add \`--release\` for the app people get.
Every \`venule\` command takes \`--json\`. Look at the app on both platforms before calling it done.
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
  const folder = join(root, "examples/host");
  const names = (await readdir(folder)).filter((name) => name.endsWith(".blood") && !name.endsWith("_tests.blood")).sort();
  const files = new Map<string, string>();
  for (const file of names) {
    const name = file.replace(/\.blood$/, "");
    if (!INTERNAL.has(name)) files.set(name, await readText(join(folder, file)));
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
    { name: "store", summary: "What an app declares, icons, splash screens, signing, and builds for both stores." },
    { name: "libraries", summary: "Your own Swift and Java, Maven libraries, Swift packages, and libraries to share." },
    { name: "views", summary: "Everything `v.` can draw, and every field of a style." },
    { name: "kit", summary: "Ready-made controls: switches, sliders, dialogs, menus and more." },
    ...[...(await hostFiles(root))].map(([name, source]) => ({ name, summary: firstSentence(heading(source)) })),
  ];
}

/** The text for a topic, or null when there is none by that name. */
export async function guide(root: string, topic: string): Promise<string | null> {
  if (topic === "basics") return BASICS;
  if (topic === "store") return STORE;
  if (topic === "libraries") return LIBRARIES_GUIDE;
  if (topic === "views" || topic === "kit") {
    const ui = await resolveLockedUiPackage(root);
    if (ui === null) return "The ui package isn't downloaded yet. Run `blood check` once, then ask again.\n";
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
