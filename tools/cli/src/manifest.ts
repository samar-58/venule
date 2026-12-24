/**
 * Comment-safe structured parsers for Blood Mobile manifests:
 * `blood.mobile.toml`, `blood-toolchain.toml`, `package.blood`, and iOS host config.
 */
import { join } from "node:path";
import { readText } from "./sys.ts";

export type TomlScalar = string | number | boolean | readonly string[];
export type TomlTable = Record<string, Record<string, TomlScalar>>;

export interface MobileManifest {
  readonly app: {
    readonly name: string;
    readonly entry: string;
    readonly uiPackage: string;
  };
  readonly toolchain: {
    readonly compiler: string;
    readonly version: string;
  };
  readonly targets: {
    readonly ios: { readonly minimumOs: string };
    readonly android: { readonly minimumApi: number; readonly abi: readonly string[] };
  };
}

export interface ToolchainManifest {
  readonly blood: { readonly repository: string; readonly revision: string };
  readonly ui: { readonly package: string; readonly renderer: string };
}

export interface BloodPackageManifest {
  readonly name: string | null;
  readonly toolchain: string | null;
  readonly src: string | null;
  readonly entry: string | null;
  readonly ffiSymbols: readonly string[];
  readonly deps: readonly string[];
}

export interface IosHostConfig {
  readonly bundleIdentifier: string;
  readonly deploymentTarget: string;
  readonly sdkRoot: string;
  readonly renderer: string;
  readonly abiHeader: string;
  readonly exports: readonly string[];
}

/** Strips a `#` comment outside double-quoted strings. */
function stripTomlComment(line: string): string {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function unescapeString(raw: string): string {
  return raw
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\")
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t");
}

function parseTomlStringArray(raw: string): string[] {
  const inner = raw.slice(1, -1);
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i]!)) i += 1;
    if (i >= inner.length) break;
    if (inner[i] !== '"') throw new Error(`Expected quoted string in TOML array: ${raw}`);
    i += 1;
    let buf = "";
    let closed = false;
    while (i < inner.length) {
      const ch = inner[i]!;
      i += 1;
      if (ch === "\\" && i < inner.length) {
        buf += `\\${inner[i]!}`;
        i += 1;
      } else if (ch === '"') {
        closed = true;
        break;
      } else {
        buf += ch;
      }
    }
    if (!closed) throw new Error(`Unterminated string in TOML array: ${raw}`);
    items.push(unescapeString(buf));
  }
  return items;
}

function parseTomlValue(raw: string): TomlScalar {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return unescapeString(trimmed.slice(1, -1));
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return parseTomlStringArray(trimmed);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  throw new Error(`Unsupported TOML value: ${trimmed}`);
}

/** Parses the subset of TOML used by Blood Mobile manifests (sections, strings, ints, bools, string arrays, comments). */
export function parseToml(text: string): TomlTable {
  const table: TomlTable = {};
  let section = "";
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const clean = stripTomlComment(lines[i]!).trim();
    if (clean.length === 0) continue;

    if (clean.startsWith("[") && clean.endsWith("]")) {
      section = clean.slice(1, -1).trim();
      if (!table[section]) table[section] = {};
      continue;
    }

    const eq = clean.indexOf("=");
    if (eq < 0) throw new Error(`Invalid TOML line ${i + 1}: ${clean}`);
    const key = clean.slice(0, eq).trim();
    let value = clean.slice(eq + 1).trim();

    // Support multi-line arrays cleanly.
    while (value.startsWith("[") && !value.endsWith("]") && i + 1 < lines.length) {
      i += 1;
      value = `${value} ${stripTomlComment(lines[i]!).trim()}`;
    }

    if (!table[section]) table[section] = {};
    table[section]![key] = parseTomlValue(value);
  }
  return table;
}

function requireString(section: Record<string, TomlScalar> | undefined, key: string, label: string): string {
  const value = section?.[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`Missing or invalid string ${label}.${key}`);
  return value;
}

function requireInt(section: Record<string, TomlScalar> | undefined, key: string, label: string): number {
  const value = section?.[key];
  if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`Missing or invalid integer ${label}.${key}`);
  return value;
}

function requireStringArray(section: Record<string, TomlScalar> | undefined, key: string, label: string): readonly string[] {
  const value = section?.[key];
  if (!Array.isArray(value)) throw new Error(`Missing or invalid array ${label}.${key}`);
  return value;
}

export function parseMobileManifest(text: string): MobileManifest {
  const data = parseToml(text);
  return {
    app: {
      name: requireString(data["app"], "name", "app"),
      entry: requireString(data["app"], "entry", "app"),
      uiPackage: requireString(data["app"], "ui_package", "app"),
    },
    toolchain: {
      compiler: requireString(data["toolchain"], "compiler", "toolchain"),
      version: requireString(data["toolchain"], "version", "toolchain"),
    },
    targets: {
      ios: {
        minimumOs: requireString(data["targets.ios"], "minimum_os", "targets.ios"),
      },
      android: {
        minimumApi: requireInt(data["targets.android"], "minimum_api", "targets.android"),
        abi: requireStringArray(data["targets.android"], "abi", "targets.android"),
      },
    },
  };
}

export function parseToolchainManifest(text: string): ToolchainManifest {
  const data = parseToml(text);
  return {
    blood: {
      repository: requireString(data["blood"], "repository", "blood"),
      revision: requireString(data["blood"], "revision", "blood"),
    },
    ui: {
      package: requireString(data["ui"], "package", "ui"),
      renderer: requireString(data["ui"], "renderer", "ui"),
    },
  };
}

/** Strips `//` line comments outside double-quoted strings in Blood manifest syntax. */
function stripBloodComments(text: string): string {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    let inString = false;
    let escaped = false;
    let cut = line.length;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "/" && line[i + 1] === "/") {
        cut = i;
        break;
      }
    }
    out.push(line.slice(0, cut));
  }
  return out.join("\n");
}

function extractBalancedBlock(text: string, startIndex: number, open: string, close: string): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let begin = -1;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      if (depth === 0) begin = i + 1;
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) return text.slice(begin, i);
    }
  }
  return null;
}

/** Parses `package.blood` ignoring comments and nested dep fields. */
export function parseBloodPackage(text: string): BloodPackageManifest {
  const clean = stripBloodComments(text);
  const pkgIndex = clean.search(/\bPackage\s*\{/);
  const body = pkgIndex >= 0 ? extractBalancedBlock(clean, pkgIndex, "{", "}") : clean;
  if (body === null) throw new Error("Unterminated Package { ... } block in package.blood");

  // Read top-level string fields by masking nested `{ ... }` and `[ ... ]` blocks.
  let topLevel = "";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (inString) {
      if (depth === 0) topLevel += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      if (depth === 0) topLevel += ch;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
    } else if (depth === 0) {
      topLevel += ch;
    }
  }

  const field = (name: string): string | null => {
    const match = new RegExp(`\\b${name}\\s*:\\s*"([^"]*)"`).exec(topLevel);
    return match?.[1] ?? null;
  };

  const symbolsPos = body.search(/\bsymbols\s*:\s*\[/);
  const symbolsBlock = symbolsPos >= 0 ? extractBalancedBlock(body, symbolsPos, "[", "]") : null;
  const ffiSymbols = symbolsBlock
    ? [...symbolsBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]!)
    : [];

  const depsPos = body.search(/\bdeps\s*:\s*\[/);
  const depsBlock = depsPos >= 0 ? extractBalancedBlock(body, depsPos, "[", "]") : null;
  const deps = depsBlock
    ? [...depsBlock.matchAll(/\bDep\s*\{[\s\S]*?\bname\s*:\s*"([^"]+)"/g)].map((m) => m[1]!)
    : [];

  return {
    name: field("name"),
    toolchain: field("toolchain"),
    src: field("src"),
    entry: field("entry"),
    ffiSymbols,
    deps,
  };
}

export function parseXcconfig(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.replace(/\/\/.*$/, "").trim();
    if (trimmed.length === 0) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    result[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return result;
}

export async function loadIosHostConfig(root: string): Promise<IosHostConfig> {
  const [xcconfigText, plistText, pkgText] = await Promise.all([
    readText(join(root, "ios/host.xcconfig")),
    readText(join(root, "ios/Info.plist")),
    readText(join(root, "package.blood")),
  ]);
  const xcconfig = parseXcconfig(xcconfigText);
  const pkg = parseBloodPackage(pkgText);
  const bundleId =
    /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plistText)?.[1] ?? "dev.bloodmobile.app";
  const deploymentTarget = xcconfig["IPHONEOS_DEPLOYMENT_TARGET"] ?? "17.0";
  const sdkRoot = xcconfig["SDKROOT"] ?? "iphonesimulator";
  const exports = pkg.ffiSymbols.filter((sym) => sym.startsWith("blood_ios_") || sym === "blood_mobile_request");

  return {
    bundleIdentifier: bundleId,
    deploymentTarget,
    sdkRoot,
    renderer: "blood.pkg.ui.ios.metal",
    abiHeader: "mac/ui_abi.h",
    exports,
  };
}
