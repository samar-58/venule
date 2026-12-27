/** The public `venule` command surface: parsing, validation, and help all derive from `COMMANDS`. */

export interface OptionSpec {
  readonly name: `--${string}`;
  /** Placeholder for the option's value. Options without one are boolean flags. */
  readonly value?: string;
  readonly choices?: readonly string[];
  readonly summary: string;
}

export interface CommandSpec {
  readonly name: string;
  readonly summary: string;
  readonly options: readonly OptionSpec[];
  /** Error code for rejected arguments. Defaults to `E_USAGE`. */
  readonly usageCode?: string;
}

const JSON_OPTION: OptionSpec = { name: "--json", summary: "Print one machine-readable JSON document on stdout" };
const HELP_OPTION: OptionSpec = { name: "--help", summary: "Show help for this command" };

export const COMMANDS = [
  {
    name: "doctor",
    summary: "Check the project, pinned toolchain, and platform SDKs (default)",
    options: [
      { name: "--store", summary: "Also check Google Play and App Store submission prerequisites" },
    ],
  },
  {
    name: "init",
    summary: "Make a new app",
    usageCode: "E_INIT_INPUT",
    options: [
      { name: "--out", value: "dir", summary: "Project directory (default: current directory)" },
      { name: "--name", value: "name", summary: "Project name (defaults to the output directory name)" },
    ],
  },
  { name: "check", summary: "Find mistakes in the app's code, in a second or two", options: [] },
  {
    name: "test",
    summary: "Run the app's tests, which need no phone",
    options: [
      { name: "--only", value: "text", summary: "Only tests with this in their name, also as `venule test <text>`" },
      { name: "--timeout", value: "seconds", summary: "Stop a test after this many seconds (Blood's default is 30)" },
    ],
  },
  {
    name: "upgrade",
    summary: "Move an app to this version of the framework, keeping your changes",
    options: [{ name: "--dry-run", summary: "Show what would change without changing it" }],
  },
  {
    name: "add",
    summary: "Add a library to the app",
    options: [{ name: "--from", value: "library", summary: "github:owner/repository@v1.0.0, a folder, push, purchases or map, or one of Blood's own packages such as csv, also as `venule add <library>`" }],
  },
  {
    name: "guide",
    summary: "Explain how to write an app, one topic at a time",
    options: [{ name: "--topic", value: "name", summary: "Topic to show, also as `venule guide <topic>` (default: basics and the list)" }],
  },
  { name: "inspect", summary: "Describe the renderer, hosts, and native modules", options: [] },
  {
    name: "codegen",
    summary: "Generate native module bindings from a module schema",
    options: [
      { name: "--module", value: "path", summary: "Module schema (default: tools/codegen/module.json)" },
      { name: "--out", value: "dir", summary: "Write the generated files to this directory" },
    ],
  },
  {
    name: "build",
    summary: "Build the app with the pinned Blood compiler",
    options: [
      { name: "--platform", value: "name", choices: ["host", "android", "ios"], summary: "Target platform, also as `venule build ios` (default: host)" },
      { name: "--android", summary: "Shorthand for --platform android" },
      { name: "--format", value: "name", choices: ["apk", "aab", "app", "ipa"], summary: "Mobile output format (Android: apk, aab; iOS: app, ipa)" },
      { name: "--device", summary: "iOS only: build for a physical iPhone instead of the simulator" },
      { name: "--release", summary: "Optimize the build. Android release builds need --keystore to be signed" },
      { name: "--keystore", value: "path", summary: "Android only: sign with this keystore (password: $VENULE_ANDROID_KEYSTORE_PASSWORD)" },
      { name: "--key-alias", value: "name", summary: "Android only: key to use from --keystore" },
      { name: "--verify-host", summary: "Android only: check host packaging without compiling the app" },
      { name: "--out", value: "path", summary: "Host executable, or mobile output directory (default: under build/)" },
    ],
  },
  {
    name: "run",
    summary: "Build the app for this machine, then launch it",
    options: [{ name: "--out", value: "path", summary: "Host executable (default: build/venule-counter)" }],
  },
  {
    name: "dev",
    summary: "Run the app and reload it in place whenever its code changes",
    options: [
      { name: "--platform", value: "name", choices: ["ios", "android"], summary: "Where to run it, also as `venule dev ios` (default: the phone that is running)" },
      { name: "--target", value: "id", summary: "Simulator name or UDID, or Android serial (default: the only one running, or a simulator this starts)" },
    ],
  },
  {
    name: "bench",
    summary: "Report benchmark metrics from a trace, ingested host stream, live simulator/device capture, or artifact",
    usageCode: "E_BENCH_INPUT",
    options: [
      { name: "--trace", value: "path", summary: "Normalized protocol-1 benchmark trace JSON" },
      { name: "--ingest", value: "path", summary: "Raw host trace log (VENULE_BENCH_EVENT) or Android framestats dump" },
      {
        name: "--capture",
        value: "platform",
        choices: ["ios", "android"],
        summary: "Capture a host trace from a booted iOS simulator or connected Android emulator/device",
      },
      {
        name: "--format",
        value: "name",
        choices: ["auto", "host-jsonl", "android-framestats"],
        summary: "Host trace format for --ingest or --capture (default: auto)",
      },
      { name: "--target", value: "id", summary: "iOS simulator UDID/name or Android adb serial for --capture" },
      { name: "--host-trace-path", value: "path", summary: "Host-side trace file path to read during --capture" },
      { name: "--log-window", value: "duration", summary: "iOS simulator log show window for --capture ios (default: 5m)" },
      {
        name: "--source",
        value: "name",
        choices: ["simulator", "device"],
        summary: "Explicit non-synthetic trace provenance for --ingest or --capture",
      },
      {
        name: "--platform",
        value: "name",
        choices: ["ios", "android"],
        summary: "Host platform metadata when absent from an ingested stream",
      },
      { name: "--device", value: "name", summary: "Simulator or device model name when absent from an ingested stream" },
      { name: "--os-version", value: "version", summary: "OS version when absent from an ingested stream" },
      { name: "--app", value: "name", summary: "App identifier or bundle ID when absent from an ingested stream" },
      {
        name: "--build-mode",
        value: "mode",
        choices: ["debug", "release"],
        summary: "Build mode metadata when absent from an ingested stream",
      },
      { name: "--clock", value: "name", summary: "Monotonic host clock name when absent from an ingested stream" },
      { name: "--captured-at", value: "iso-utc", summary: "UTC ISO-8601 capture timestamp when absent from an ingested stream" },
      { name: "--frame-budget-us", value: "us", summary: "Frame budget in integer microseconds when absent from an ingested stream" },
      { name: "--launch-at-ns", value: "ns", summary: "Observed monotonic launch timestamp in ns (required for android-framestats)" },
      { name: "--meminfo", value: "path", summary: "Android dumpsys meminfo capture paired with --ingest android-framestats" },
      { name: "--trace-out", value: "path", summary: "Write the normalized protocol-1 trace JSON to this path" },
      { name: "--artifact", value: "path", summary: "Built artifact to measure" },
      { name: "--baseline", value: "path", summary: "Baseline benchmark report" },
      { name: "--thresholds", value: "path", summary: "Benchmark threshold policy" },
      { name: "--out", value: "path", summary: "Write the benchmark report to this path" },
      { name: "--fail-on-regression", summary: "Fail when the baseline regresses" },
    ],
  },
  {
    name: "signing",
    summary: "Create or inspect Android upload keystores and iOS provisioning profiles",
    options: [
      { name: "--init-android", value: "path", summary: "Create a PKCS12 Android upload keystore (password: $VENULE_ANDROID_KEYSTORE_PASSWORD)" },
      { name: "--inspect-keystore", value: "path", summary: "Inspect an Android keystore and print its SHA-256 fingerprint" },
      { name: "--alias", value: "name", summary: "Android keystore alias (default: upload)" },
      { name: "--dname", value: "dn", summary: "Certificate distinguished name for --init-android" },
      { name: "--inspect-profile", value: "path", summary: "Inspect an iOS .mobileprovision file and verify bundle ID match" },
    ],
  },
  {
    name: "publish",
    summary: "Send a release build to TestFlight or a Google Play test track",
    options: [
      { name: "--to", value: "where", choices: ["ios", "android", "setup"], summary: "Also as `venule publish ios`. setup explains the first time, and checks the files it is given" },
      { name: "--dry-run", summary: "Check everything, and ask the store, without sending anything" },
      { name: "--yes", summary: "Send without asking, for build machines" },
      { name: "--bump", summary: "Only set the next number the store has free in venule.toml, for the build after it" },
      { name: "--file", value: "path", summary: "The AAB or IPA to send (default: the release build under build/)" },
      { name: "--notes", value: "text", summary: "What's new: the text, a file, or a folder with a file for each language, such as en-US.txt" },
      { name: "--uploaded", value: "number", summary: "Send no file, use the build with this number that the store already has" },
      { name: "--track", value: "name", summary: "Android only: internal, closed, open, production, or a closed track's own name (default: internal)" },
      { name: "--rollout", value: "percent", summary: "Android only: how many people get a production release, such as 10" },
      { name: "--draft", summary: "Android only: leave the release as a draft in Play Console" },
      { name: "--cancel-review", summary: "Android only: withdraw changes Google is reviewing, and send them again with this" },
      { name: "--symbols", value: "path", summary: "Android only: native debug symbols (default: the zip beside the AAB)" },
      { name: "--mapping", value: "path", summary: "Android only: mapping.txt of shrunk Java code (default: the one beside the AAB)" },
      { name: "--service-account", value: "path", summary: "Android only: Google's JSON key file (or $VENULE_PLAY_SERVICE_ACCOUNT, a path or the JSON itself)" },
      { name: "--group", value: "name", summary: "iOS only: TestFlight group that gets the build" },
      { name: "--no-wait", summary: "iOS only: don't wait until Apple has checked the build" },
      { name: "--exempt-encryption", summary: "iOS only: you state that the app uses no encryption, or only exempt kinds such as HTTPS" },
      { name: "--api-key", value: "path", summary: "iOS only: App Store Connect .p8 key file (or $VENULE_APPSTORE_KEY, a path or the key itself)" },
      { name: "--key-id", value: "id", summary: "iOS only: the key's ID, if the file was renamed (or $VENULE_APPSTORE_KEY_ID)" },
      { name: "--issuer", value: "id", summary: "iOS only: the issuer ID of a team key (or $VENULE_APPSTORE_ISSUER_ID)" },
      { name: "--ci", summary: "With setup: print an example for GitHub Actions" },
    ],
  },
  {
    name: "release",
    summary: "Check release metadata and artifact reproducibility",
    options: [
      { name: "--dry-run", summary: "Validate release inputs without publishing" },
      { name: "--out", value: "path", summary: "Write the artifact manifest to this path" },
    ],
  },
] as const satisfies readonly CommandSpec[];

export type CommandName = (typeof COMMANDS)[number]["name"];

export class UsageError extends Error {
  readonly code: string;
  readonly command: CommandName | null;

  constructor(code: string, message: string, command: CommandName | null = null) {
    super(message);
    this.code = code;
    this.command = command;
    this.name = "UsageError";
  }
}

export interface ParsedOptions {
  readonly flags: ReadonlySet<string>;
  readonly values: ReadonlyMap<string, string>;
}

export type Invocation =
  | { readonly kind: "command"; readonly command: CommandName; readonly options: ParsedOptions }
  | { readonly kind: "help"; readonly command: CommandName | null }
  | { readonly kind: "version" };

function findCommand(name: string): (CommandSpec & { readonly name: CommandName }) | undefined {
  return COMMANDS.find((command) => command.name === name);
}

function requireCommand(name: string): CommandSpec & { readonly name: CommandName } {
  const spec = findCommand(name);
  if (spec === undefined) throw new UsageError("E_COMMAND", `Unknown command: ${name}`);
  return spec;
}

function parseOptions(spec: CommandSpec & { readonly name: CommandName }, args: readonly string[]): ParsedOptions {
  const fail = (message: string): never => {
    throw new UsageError(spec.usageCode ?? "E_USAGE", message, spec.name);
  };
  const available = [...spec.options, JSON_OPTION];
  const flags = new Set<string>();
  const values = new Map<string, string>();

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (!arg.startsWith("-")) {
      // `venule init my-app` and `venule guide http` are shorthands. Other commands take options only.
      const shorthand = { init: "--out", guide: "--topic", add: "--from", publish: "--to", test: "--only", dev: "--platform", build: "--platform" }[spec.name as string];
      if (shorthand !== undefined && !values.has(shorthand)) {
        const { choices } = available.find(({ name }) => name === shorthand) ?? {};
        if (spec.name !== "publish" && choices !== undefined && !choices.includes(arg)) return fail(`Unexpected argument for ${spec.name}: ${arg}`);
        values.set(shorthand, arg);
        continue;
      }
      return fail(`Unexpected argument for ${spec.name}: ${arg}`);
    }

    const equals = arg.indexOf("=");
    const name = equals < 0 ? arg : arg.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : arg.slice(equals + 1);
    const option = available.find((candidate) => candidate.name === name);
    if (option === undefined) return fail(`Unknown option for ${spec.name}: ${name}`);

    if (option.value === undefined) {
      if (inlineValue !== undefined) return fail(`${name} does not take a value`);
      flags.add(name);
      continue;
    }

    // A following option is never a value: `--out --json` must not write to a path named "--json".
    const next = args[index + 1];
    const value = inlineValue ?? (next?.startsWith("--") ? undefined : next);
    if (value === undefined || value.length === 0) return fail(`${name} requires a ${option.value}`);
    if (option.choices !== undefined && !option.choices.includes(value)) {
      return fail(`${name} must be one of: ${option.choices.join(", ")} (got ${value})`);
    }
    if (values.has(name)) return fail(`${name} was given more than once`);
    values.set(name, value);
    if (inlineValue === undefined) index += 1;
  }

  return { flags, values };
}

export function parseInvocation(argv: readonly string[]): Invocation {
  const [first = "doctor", ...rest] = argv;
  if (first === "--version" || first === "-v") return { kind: "version" };
  if (first === "help" || first === "--help" || first === "-h") {
    const topic = rest.find((arg) => !arg.startsWith("-"));
    return { kind: "help", command: topic === undefined ? null : requireCommand(topic).name };
  }

  const spec = requireCommand(first);
  if (rest.includes("--help") || rest.includes("-h")) return { kind: "help", command: spec.name };
  return { kind: "command", command: spec.name, options: parseOptions(spec, rest) };
}

function table(rows: ReadonlyArray<readonly [string, string]>): string[] {
  const width = Math.max(...rows.map(([label]) => label.length));
  return rows.map(([label, summary]) => `  ${label.padEnd(width)}  ${summary}`);
}

function optionLabel(option: OptionSpec): string {
  if (option.value === undefined) return option.name;
  return `${option.name} <${option.choices?.join("|") ?? option.value}>`;
}

export function helpText(name: CommandName | null): string {
  const spec = name === null ? undefined : findCommand(name);
  if (spec === undefined) {
    return [
      "Usage: venule <command> [options]",
      "",
      "Commands:",
      ...table(COMMANDS.map((command) => [command.name, command.summary] as const)),
      "",
      "Options:",
      ...table([
        [JSON_OPTION.name, JSON_OPTION.summary],
        [HELP_OPTION.name, "Show help, or help for one command: venule <command> --help"],
        ["--version", "Print the venule version"],
      ]),
      "",
      "Relative paths start in the app's folder.",
      "Exit codes: 0 success, 1 failed check or build, 2 invalid usage or missing toolchain.",
      "Failed compiler processes and apps launched by run pass their own exit code through.",
    ].join("\n");
  }
  return [
    `Usage: venule ${spec.name} [options]`,
    "",
    spec.summary,
    "",
    "Options:",
    ...table([...spec.options, JSON_OPTION, HELP_OPTION].map((option) => [optionLabel(option), option.summary] as const)),
  ].join("\n");
}

export function helpData(name: CommandName | null): readonly CommandSpec[] {
  return COMMANDS.filter((command) => name === null || command.name === name).map((command: CommandSpec) => ({
    name: command.name,
    summary: command.summary,
    options: [...command.options, JSON_OPTION],
  }));
}
