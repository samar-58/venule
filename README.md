# Venule

Write one app in [Blood](https://blood-lang.org) and run it on iPhone and Android. It draws its own interface with Metal and
Vulkan. There's no JavaScript inside.

This is a whole app. The count is saved by itself, and is there after a restart.

```blood
namespace app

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

## Start

You need Node 22 or newer and Blood 0.0.23. iPhone apps need a Mac with Xcode, and Android apps the Android SDK and NDK.

```sh
npx venule init my-app
cd my-app
npx venule doctor    # says what is missing on your computer
npx venule dev       # runs it, and reloads it whenever you save
```

Then read the [docs](https://venule.dev/docs), or run `npx venule guide`. Coding agents can start at
[venule.dev/AGENTS.md](https://venule.dev/AGENTS.md).

`examples/` has a [counter](examples/counter/src/main.blood), a [to-do list](examples/todo/src/main.blood) and a
[journal](examples/journal/src/main.blood) with photos, places, search, reminders and three languages.

## How far it is

Venule is an early pre-release, and things will still change. Apps need iOS 17.4 or Android 9, or newer. This version was
tried on the iPhone simulator and the Android emulator. Push notifications, purchases and store uploads haven't been tried with
real store accounts yet. [What's missing](https://venule.dev/docs/missing) has the whole list.

## Working on Venule itself

```sh
bun install
bun test                        # the command line tool
blood pkg fetch && blood test   # the framework
```

Licensed under the [MIT License](LICENSE).
