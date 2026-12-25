/** Finds the phone to run on: one that is running, or a simulator or emulator that this starts. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type CommandRunner, parseAdbDevices, parseSimctlIosDevices, type SimctlDevice, spawnCommandRunner } from "./capture.ts";

export type Platform = "ios" | "android";

export interface Phone {
  readonly platform: Platform;
  readonly target: string;
}

export interface PhoneOptions {
  readonly platform?: Platform;
  readonly target?: string;
  /** Android's own tools, or null without them. */
  readonly sdk: string | null;
  readonly say: (text: string) => void;
  readonly runner?: CommandRunner;
  /** Starts an emulator that outlives this program. */
  readonly startEmulator?: (program: string, name: string) => void;
}

/** The iPhone to start when none is: of the newest iOS, and the plainest name of the newest ones. */
export function usualIphone(devices: readonly SimctlDevice[]): SimctlDevice | null {
  const number = (text: string) => text.split(".").reduce((total, part) => total * 1000 + Number(part), 0) / 1000 ** (text.split(".").length - 1);
  const model = (name: string) => Number(/^iPhone (\d+)/.exec(name)?.[1] ?? 0);
  return devices.filter(({ name }) => name.startsWith("iPhone"))
    .sort((a, b) => number(b.osVersion) - number(a.osVersion) || model(b.name) - model(a.name) || a.name.length - b.name.length)[0] ?? null;
}

const listed = (names: readonly string[]) => names.map((name) => `  ${name}`).join("\n");

export async function findPhone({ platform, target, sdk, say, runner = spawnCommandRunner, startEmulator = launch }: PhoneOptions): Promise<Phone> {
  const adb = sdk === null ? null : join(sdk, "platform-tools/adb");
  const ios = platform !== "android" && process.platform === "darwin"
    ? await runner(["xcrun", "simctl", "list", "devices", "-j"]).then(({ exitCode, stdout }) => (exitCode === 0 ? parseSimctlIosDevices(stdout) : []), () => [])
    : [];
  const android = platform !== "ios" && adb !== null && existsSync(adb) ? parseAdbDevices((await runner([adb, "devices"])).stdout) : [];
  const booted = ios.filter(({ state }) => state === "Booted");

  const named = ios.find(({ udid, name }) => udid === target || name === target);
  if (target !== undefined && platform !== "ios" && android.includes(target)) return { platform: "android", target };
  if (target !== undefined && named === undefined) {
    throw new Error(`There's no phone called ${target}. These are here:\n${listed([...ios.map(({ name, osVersion }) => `${name} (iOS ${osVersion})`), ...android])}`);
  }
  if (named === undefined) {
    const running = [...booted.map(({ name, udid }) => ({ platform: "ios" as const, target: udid, name })), ...android.map((serial) => ({ platform: "android" as const, target: serial, name: serial }))];
    if (running.length === 1) return { platform: running[0]!.platform, target: running[0]!.target };
    if (running.length > 1) {
      throw new Error(`More than one phone is running. Say which:\n${listed(running.map((phone) => `venule dev ${phone.platform} --target "${phone.name}"`))}`);
    }
  }

  const iphone = named ?? usualIphone(ios);
  if (iphone !== null) {
    if (iphone.state !== "Booted") {
      say(`Starting ${iphone.name}`);
      const started = await runner(["xcrun", "simctl", "boot", iphone.udid]);
      if (started.exitCode !== 0 && !started.stderr.includes("Booted")) throw new Error(started.stderr.trim() || `${iphone.name} didn't start`);
      await runner(["xcrun", "simctl", "bootstatus", iphone.udid, "-b"]);
    }
    await runner(["open", "-a", "Simulator"]);
    return { platform: "ios", target: iphone.udid };
  }

  const emulator = sdk === null ? null : join(sdk, "emulator/emulator");
  const phones = emulator !== null && existsSync(emulator) ? (await runner([emulator, "-list-avds"])).stdout.split("\n").map((line) => line.trim()).filter((line) => /^[\w.-]+$/.test(line)) : [];
  if (adb === null || emulator === null || phones.length === 0) {
    throw new Error(platform === "android"
      ? "No Android phone is connected, and there's no emulator to start. Make one in Android Studio's Device Manager, or connect a phone with USB debugging on."
      : "There's no phone to run on. `venule doctor` says what is missing.");
  }
  say(`Starting ${phones[0]}`);
  startEmulator(emulator, phones[0]!);
  for (let second = 0; second < 180; second += 2) {
    await sleep(2000);
    const serials = parseAdbDevices((await runner([adb, "devices"])).stdout);
    if (serials.length === 0) continue;
    const ready = await runner([adb, "-s", serials[0]!, "shell", "getprop", "sys.boot_completed"]);
    if (ready.stdout.trim() === "1") return { platform: "android", target: serials[0]! };
  }
  throw new Error(`${phones[0]} didn't start within three minutes`);
}

function launch(program: string, name: string): void {
  spawn(program, ["-avd", name], { detached: true, stdio: "ignore" }).unref();
}
