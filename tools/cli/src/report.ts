/** What people see. With `--json` the same results are printed as they are. */
import { relative } from "node:path";
import type { InitResult } from "./init.ts";
import { MERGE_FOLDER, type UpgradeResult } from "./upgrade.ts";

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
  readonly debug_symbols?: string | null;
  readonly dsym?: string | null;
  readonly mapping?: string;
  readonly library_permissions?: readonly string[];
}

function builtText({ artifact, platform, target, mode, signing, signed, debug_symbols, dsym, mapping, library_permissions = [] }: Built): string {
  const unsignedAndroid = platform === "android" && signing === null;
  const unsignedIos = platform === "ios" && target === "device" && signed === false;
  const extras = [
    ...(debug_symbols ? [`Debug symbols: ${relative(process.cwd(), debug_symbols)}`] : []),
    ...(mapping ? [`Java mapping: ${relative(process.cwd(), mapping)}`] : []),
    ...(dsym ? [`dSYM: ${relative(process.cwd(), dsym)}`] : []),
    ...(library_permissions.length > 0 ? [`Its libraries also ask for ${library_permissions.join(", ")}`] : []),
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
  return result.command === "build" && result.artifact !== undefined ? builtText(result as Built) : JSON.stringify(value, null, 2);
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

export function initText(result: InitResult, compiler: string | null): string {
  const folder = relative(process.cwd(), result.path);
  return [
    `Created ${result.project}${folder === "" ? "" : ` in ${folder}`}`,
    "",
    ...(compiler === null ? [] : ["Install the Blood compiler first:", `  ${compiler}`, ""]),
    "Run it, and see it change as you save:",
    ...(folder === "" ? [] : [`  cd ${folder}`]),
    "  venule dev --platform ios",
    "  venule dev --platform android",
    "",
    `The app is examples/${result.project.replaceAll("-", "_")}/main.blood. \`venule guide\` explains how to write one.`,
  ].join("\n");
}

export function upgradeText(result: UpgradeResult): string {
  const { added, updated, removed, merge } = result;
  const changes = [
    ...added.map((path) => `  added    ${path}`),
    ...updated.map((path) => `  updated  ${path}`),
    ...removed.map((path) => `  removed  ${path}`),
  ];
  if (changes.length === 0 && merge.length === 0) return `${result.project} already has everything in ${result.to}.`;
  const from = result.from === null || result.from === result.to ? "" : ` from ${result.from}`;
  return [
    result.dry_run ? `Upgrading ${result.project}${from} to ${result.to} would change:` : `Upgraded ${result.project}${from} to ${result.to}`,
    ...changes,
    ...(merge.length === 0 ? [] : [
      "",
      `You changed these, so they ${result.dry_run ? "would stay" : "were left"} as they are. The new versions ${result.dry_run ? "would be" : "are"} in ${MERGE_FOLDER}/ to merge by hand:`,
      ...merge.map((path) => `  ${path}`),
    ]),
  ].join("\n");
}
