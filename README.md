<a href="https://venule.dev"><img src=".github/banner.png" alt="Venule: write one app in Blood, run it on iPhone and Android. The same to-do app is shown on both phones."></a>

[![npm](https://img.shields.io/npm/v/venule?color=dc1f3a&label=npm)](https://www.npmjs.com/package/venule)
[![CI](https://github.com/samar-58/venule/actions/workflows/ci.yml/badge.svg)](https://github.com/samar-58/venule/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-dc1f3a)](LICENSE)

Venule is a framework for phone apps. You write one app in [Blood](https://blood-lang.org), and it's compiled to native code for
iPhone and Android. It draws its own interface with Metal and Vulkan, and there's no JavaScript inside.

- **Small:** about 2 MB for a small Android release build.[^size]
- **Quick to start:** 82 ms to the first frame on an iPhone 15 Plus.[^start]
- **Quick to change:** `venule dev` reloads the app when you save, and the app keeps its state. Not on a real iPhone yet.

**[Website](https://venule.dev)** · **[Docs](https://venule.dev/docs)** · **[Tutorial](https://venule.dev/docs/tutorial)** · **[What's missing](https://venule.dev/docs/missing)**

## Try it

```sh
npx venule init my-app
cd my-app
npx venule doctor    # says what is missing on your computer
npx venule dev       # runs the app, and reloads it when you save
```

You need Node 22.18 or newer and Blood 0.0.23, and the tools for the phones you build for: a Mac with Xcode for iPhone, the
Android SDK, NDK and JDK 17 or newer for Android. `doctor` says how to get each one, and [Start](https://venule.dev/docs/start) goes
through it step by step.

## A whole app

```rust
namespace counter

@derive(std.Json)
pub struct State { count: u64 = 0 }

pub enum Msg { Add }

impl venule.App<Msg> for State {
    fn on(mut s: State, move msg: Msg, mut phone: venule.Cmds<Msg>) {
        match move msg {
            .Add => { s.count += 1; phone.haptic(.ImpactLight) }
        }
    }

    fn draw(s: State, mut v: venule.View<Msg>) {
        v.center { v =>
            v.title("${s.count}")
            v.button("Add", .Add)
        }
    }
}
```

`State` is everything the app knows. `on` changes it when something happens, and `draw` turns it into a screen. Venule saves the
state by itself, so the count is still there after a restart.

Tests tap buttons by name and look at the screen. They run on your computer with `npx venule test`, without a phone:

```rust
test "adding counts, and the count is there after a restart" {
    let phone = venule.try_app<State, Msg>(State {})
    assert phone.tap("Add") && phone.tap("Add")
    assert phone.shows("2")
    phone.restart(State {})
    assert phone.shows("2")
}
```

## What an app can use

| | |
|---|---|
| **Screens** | [Layout](https://venule.dev/docs/layout), [long lists](https://venule.dev/docs/lists), [stacks, tabs and sheets](https://venule.dev/docs/navigation), [gestures](https://venule.dev/docs/gestures), light and dark mode |
| **Camera and places** | [Photos, video and code scanning](https://venule.dev/docs/phone/camera), [location](https://venule.dev/docs/phone/location), [maps](https://venule.dev/docs/phone/maps) |
| **Data** | [SQLite](https://venule.dev/docs/phone/database), [secure storage](https://venule.dev/docs/phone/storage), [files](https://venule.dev/docs/phone/files), [web requests](https://venule.dev/docs/phone/network), [live connections](https://venule.dev/docs/phone/live) |
| **People** | [Sign-in](https://venule.dev/docs/phone/signin), [Face ID and fingerprint](https://venule.dev/docs/phone/biometrics), [contacts and calendar](https://venule.dev/docs/phone/contacts) |
| **Reaching them** | [Notifications](https://venule.dev/docs/phone/notifications), [push](https://venule.dev/docs/phone/push), [purchases](https://venule.dev/docs/phone/purchases) |
| **The rest of the phone** | [Sound](https://venule.dev/docs/phone/sound), [sensors](https://venule.dev/docs/phone/sensors), [web pages and video](https://venule.dev/docs/phone/web), [work in the background](https://venule.dev/docs/phone/background) |
| **Everyone** | Screen readers, larger text, and [the person's own language](https://venule.dev/docs/languages), also from right to left |

Maps, push and purchases are libraries: `npx venule add map`. For anything that isn't here, an app can have
[native code of its own](https://venule.dev/docs/native).

## Examples

- [Counter](examples/counter/src/main.blood): the app above.
- [To-do list](examples/todo/src/main.blood): the app in the picture, in one file with its test.
- [Journal](examples/journal/src/main.blood): photos, places, search, reminders and three languages.

## With a coding agent

Point it at [venule.dev/AGENTS.md](https://venule.dev/AGENTS.md), or let it run `npx venule guide`, which explains the installed
version one topic at a time. `npx venule check` finds mistakes in a second or two.

## How far it is

Venule is young, and things will still change between versions. Apps need iOS 17.4 or Android 9, or newer.

Most of this version was tried on the iPhone simulator and the Android emulator, and one small app on a real iPhone. Push,
purchases and store uploads haven't been tried with real store accounts yet. [What's missing](https://venule.dev/docs/missing) has
the whole list.

Something broke? [Open an issue](https://github.com/samar-58/venule/issues) with what you did and what `npx venule doctor` says.

## Working on Venule itself

You need [Bun](https://bun.sh) and Blood 0.0.23.

```sh
bun install
bun test                        # the command line tool
bun run check                   # types, and what may be in the repository
blood pkg fetch && blood test   # the framework
```

Commit messages look like `fix(android): what changed`. CI checks them in pull requests.

## License

[MIT](LICENSE)

[^size]: Our own test. It's the to-do example, built for arm64 and not yet signed.
[^start]: Our own test, on one phone, with a journal app and an earlier version. It starts counting when the app starts, so it
    leaves out the time iOS takes to open it.
