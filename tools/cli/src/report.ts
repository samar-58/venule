/** What people see. With `--json` the same results are printed as they are. */
import { relative } from "node:path";
import type { InitResult } from "./init.ts";
import { REPLACED } from "./project.ts";
import { SET_ASIDE, type UpgradeResult } from "./upgrade.ts";

interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly optional?: boolean;
  readonly detail?: string;
  readonly errors?: readonly string[];
}

interface Failure {
  readonly code?: string;
  readonly message?: string;
  readonly errors?: readonly string[];
  readonly compiler_result?: unknown;
  readonly stderr?: string | null;
}

/** The compiler's own messages. A file that can't be read makes others fail too, so only its error is shown. */
function diagnostics(result: unknown): string[] {
  if (typeof result === "string") return [result];
  const { diagnostics: all, message } = (result ?? {}) as { diagnostics?: unknown; message?: unknown };
  if (!Array.isArray(all) || all.length === 0) return typeof message === "string" ? [message] : [];
  const messages = all.map(String);
  const syntax = messages.filter((message) => message.includes("syntax_error"));
  return syntax.length > 0 ? syntax : messages;
}

function failureText(failure: Failure): string {
  const details = [...(failure.errors ?? []), ...diagnostics(failure.compiler_result), ...(failure.stderr ? [failure.stderr] : [])];
  const summary = failure.message ?? (details.length > 0 ? "It didn't work:" : "It didn't work, and gave no reason.");
  return [`error[${failure.code ?? "E_FAILED"}]: ${summary}`, ...details].join("\n\n");
}

interface Built {
  readonly artifact: string;
  readonly platform?: string;
  readonly format?: string;
  readonly target?: string;
  readonly mode?: string;
  readonly signing?: string | null;
  readonly signed?: boolean;
  readonly left_out?: readonly string[];
  readonly debug_symbols?: string | null;
  readonly dsym?: string | null;
  readonly mapping?: string;
  readonly library_permissions?: readonly string[];
}

function builtText({ artifact, platform, target, mode, signing, signed, debug_symbols, dsym, mapping, library_permissions = [], left_out = [] }: Built): string {
  const unsignedAndroid = platform === "android" && signing === null;
  const unsignedIos = platform === "ios" && target === "device" && signed === false;
  const extras = [
    ...(debug_symbols ? [`Debug symbols: ${relative(process.cwd(), debug_symbols)}`] : []),
    ...(mapping ? [`Java mapping: ${relative(process.cwd(), mapping)}`] : []),
    ...(dsym ? [`dSYM: ${relative(process.cwd(), dsym)}`] : []),
    ...(library_permissions.length > 0 ? [`Its libraries also ask for ${library_permissions.join(", ")}`] : []),
    ...left_out.map((name) => `Without ${name}, which needs a provisioning profile of its own, for the app's identifier with .${name} after it. Set VENULE_IOS_EXTENSION_PROFILE to add it.`),
    ...(unsignedAndroid ? ["It isn't signed, so a store or phone won't accept it. Add --keystore to sign it."] : []),
    ...(unsignedIos ? ["It isn't signed, so App Store Connect / TestFlight won't accept it. Set VENULE_IOS_SIGN_IDENTITY and VENULE_IOS_PROFILE to sign it."] : []),
  ];
  return [
    `Built ${relative(process.cwd(), artifact)}${mode === "release" ? ", optimized" : ""}`,
    ...extras,
  ].join("\n");
}

/** Any other command's result: its own summary when it has one, otherwise the whole thing. */
export function resultText(value: unknown): string {
  const result = value as { command?: string; ok?: boolean; artifact?: string };
  if (result.ok === false) return failureText(result as Failure);
  if (result.command === "build" && result.artifact !== undefined) return builtText(result as Built);
  if (result.command === "check") return "No mistakes found.";
  if (result.command === "test") return `${(result as { passed?: number }).passed} passed`;
  return JSON.stringify(value, null, 2);
}

export function checksText(checks: readonly Check[]): string {
  const label = (name: string) => name.replaceAll("_", " ");
  const width = Math.max(...checks.map(({ name }) => name.length));
  return checks
    .map((check) => {
      const why = [check.detail, ...(check.errors ?? [])].filter(Boolean).join("\n".padEnd(width + 5));
      return `${check.ok ? "✓" : check.optional ? "-" : "✗"} ${label(check.name).padEnd(width)}  ${why}`.trimEnd();
    })
    .join("\n");
}

/** What to type for `venule` here: without having it installed, npx runs it. */
const venule = process.env.npm_command === "exec" ? "npx venule" : "venule";

export function initText(result: InitResult, compiler: string | null): string {
  const folder = relative(process.cwd(), result.path);
  return [
    `Created ${result.project}${folder === "" ? "" : ` in ${folder}`}`,
    "",
    ...(compiler === null ? [] : ["Install the Blood compiler first:", `  ${compiler}`, ""]),
    "Run it on a phone or simulator, and see it change as you save:",
    ...(folder === "" ? [] : [`  cd ${folder}`]),
    `  ${venule} dev`,
    "",
    `The app is src/main.blood. \`${venule} test\` runs its tests, and \`${venule} guide\` explains how to write more.`,
    `For Android or iOS-specific code, run \`${venule} guide platforms\`.`,
  ].join("\n");
}

export function upgradeText(result: UpgradeResult): string {
  const { project, from, to, dry_run, moved, removed, settings, replaced, set_aside } = result;
  const list = (title: string, items: readonly string[]) => (items.length === 0 ? [] : ["", title, ...items.map((item) => `  ${item}`)]);
  const theirs = moved.filter(({ to }) => !to.startsWith(`${REPLACED}/`) && !to.startsWith(`${SET_ASIDE}/`));
  if (from === to && moved.length + removed.length === 0) {
    return [`${project} is on ${to} already.`, ...list(`It uses these files of its own in place of the framework's, from ${REPLACED}/:`, replaced)].join("\n");
  }
  return [
    `${dry_run ? "Would upgrade" : "Upgraded"} ${project}${from === null || from === to ? "" : ` from ${from}`} to ${to}`,
    ...list("Moved:", theirs.map((file) => `${file.from} -> ${file.to}`)),
    ...(removed.length === 0 ? [] : ["", `${dry_run ? "Would remove" : "Removed"} ${removed.length} files of the framework that nobody had changed. The \`venule\` command has them now.`]),
    ...list("Set in venule.toml, from files of the framework you had changed:", settings),
    ...list(`You had changed these too. They are in ${REPLACED}/, and builds use them in place of the framework's own. The fewer the better, since they don't get better with upgrades:`, replaced),
    ...list(`These are in ${SET_ASIDE}/. Nothing uses them, so look whether you had changed something in them:`, set_aside),
    "",
    dry_run ? "Nothing has been changed." : "`venule check` and `venule test` say whether all is well.",
  ].join("\n");
}
