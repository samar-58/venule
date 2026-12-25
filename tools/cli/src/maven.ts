/**
 * Works out which files a list of Maven libraries needs, the way Gradle does: everything they depend on when
 * running, one version of each, and the newest one anybody asks for. Reads POMs, and Gradle's own metadata
 * where a library publishes it, because only that says which file is the Android one.
 */
import { createHash } from "node:crypto";

export const GOOGLE = "https://dl.google.com/dl/android/maven2";
export const CENTRAL = "https://repo.maven.apache.org/maven2";

export interface MavenArtifact {
  /** `group:artifact` */
  readonly name: string;
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly licenses: readonly string[];
  /** What its manifest asks the phone for, when it asks for anything. */
  readonly permissions?: readonly string[];
}

/** Fetches a URL, or null when there is nothing there. */
export type Fetch = (url: string) => Promise<Uint8Array | null>;

export async function fetchUrl(url: string): Promise<Uint8Array | null> {
  const response = await fetch(url).catch((error: unknown) => {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error);
    throw new Error(`Couldn't download ${url}: ${cause}`);
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Couldn't download ${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

export const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

// ---- Versions -------------------------------------------------------------------------------------

const WORDS: Readonly<Record<string, number>> = { dev: -2, rc: 1, snapshot: 2, final: 3, ga: 4, release: 5, sp: 6 };

/** Gradle's order: numbers beat words, `1.0` beats `1.0-rc`, and `1.0.1` beats `1.0`. */
export function compareMavenVersions(a: string, b: string): number {
  const split = (version: string) => version.split(/[.\-_+]|(?<=\d)(?=[^\d.\-_+])|(?<=[^\d.\-_+])(?=\d)/);
  const [left, right] = [split(a), split(b)];
  const isNumber = (part: string) => /^\d+$/.test(part);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const [x, y] = [left[i], right[i]];
    if (x === undefined) return isNumber(y!) ? -1 : 1;
    if (y === undefined) return isNumber(x) ? 1 : -1;
    if (x === y) continue;
    if (isNumber(x) !== isNumber(y)) return isNumber(x) ? 1 : -1;
    const difference = isNumber(x)
      ? Number(x) - Number(y)
      : (WORDS[x.toLowerCase()] ?? 0) - (WORDS[y.toLowerCase()] ?? 0) || (x < y ? -1 : 1);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** What one library asks of another. */
export interface Need {
  readonly name: string;
  readonly version: string;
  /** This version and no other. */
  readonly strict?: boolean;
  /** `group:artifact` patterns this need leaves out, with `*` for any. */
  readonly exclude?: readonly string[];
}

function readVersion(text: string): { readonly version: string; readonly strict: boolean } {
  const exact = /^\[([^,\]]+)\]$/.exec(text.trim());
  if (exact) return { version: exact[1]!, strict: true };
  return { version: text.trim(), strict: false };
}

const isRange = (version: string): boolean => /[[\](),]|\+$|^latest\./.test(version);

// ---- POMs -----------------------------------------------------------------------------------------

export interface Xml {
  readonly name: string;
  readonly text: string;
  readonly children: readonly Xml[];
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Elements and their text, which is all a POM uses. */
export function parseXml(source: string): Xml {
  interface Open { name: string; text: string; children: Xml[] }
  const top: Open = { name: "", text: "", children: [] };
  const open: Open[] = [top];
  const pattern = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g;
  for (const [, cdata, closed, opened, , empty, text] of source.matchAll(pattern)) {
    const parent = open.at(-1)!;
    if (cdata !== undefined) parent.text += cdata;
    else if (text !== undefined) parent.text += text.replace(/&(\w+);/g, (all, name: string) => ENTITIES[name] ?? all);
    else if (opened !== undefined) {
      const element: Open = { name: opened, text: "", children: [] };
      parent.children.push(element);
      if (!empty) open.push(element);
    } else if (closed !== undefined && open.length > 1) {
      if (open.pop()!.name !== closed) throw new Error(`Unexpected </${closed}>`);
    }
  }
  const root = top.children[0];
  if (root === undefined || open.length !== 1) throw new Error("The XML is cut short");
  return root;
}

const child = (element: Xml | undefined, ...path: string[]): Xml | undefined =>
  path.reduce<Xml | undefined>((at, name) => at?.children.find((item) => item.name === name), element);

interface PomDependency {
  readonly name: string;
  readonly version?: string;
  readonly scope?: string;
  readonly type: string;
  readonly classifier?: string;
  readonly optional: boolean;
  readonly exclude: readonly string[];
}

interface Pom {
  readonly packaging: string;
  readonly dependencies: readonly PomDependency[];
  readonly managed: ReadonlyMap<string, PomDependency>;
  readonly licenses: readonly string[];
  readonly properties: ReadonlyMap<string, string>;
  /** The library also publishes Gradle's metadata. */
  readonly gradle: boolean;
}

// ---- Libraries ------------------------------------------------------------------------------------

interface Library {
  /** Null for a module that only points at others. */
  readonly file: string | null;
  readonly needs: readonly Need[];
  /** Versions to keep to if something else brings these in. */
  readonly limits: readonly Need[];
  readonly licenses: readonly string[];
}

interface GradleDependency {
  readonly group: string;
  readonly module: string;
  readonly version?: { readonly requires?: string; readonly strictly?: string; readonly prefers?: string };
  readonly excludes?: ReadonlyArray<{ readonly group: string; readonly module: string }>;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly thirdPartyCompatibility?: { readonly artifactSelector?: { readonly classifier?: string } };
}

interface GradleVariant {
  readonly name: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly dependencies?: readonly GradleDependency[];
  readonly dependencyConstraints?: readonly GradleDependency[];
  readonly files?: ReadonlyArray<{ readonly name: string; readonly url: string }>;
  readonly "available-at"?: { readonly group: string; readonly module: string; readonly version: string };
}

/** How well a variant suits an Android app when running, or null when it doesn't. */
function variantScore(variant: GradleVariant): number | null {
  const is = (name: string) => variant.attributes?.[name];
  if (is("org.gradle.category") !== undefined && is("org.gradle.category") !== "library") return null;
  const usage = is("org.gradle.usage"); // Some modules that only point at others don't say.
  if (usage !== undefined && usage !== "java-runtime") return null;
  const platform = is("org.jetbrains.kotlin.platform.type");
  if (platform !== undefined && platform !== "androidJvm" && platform !== "jvm") return null;
  const elements = is("org.gradle.libraryelements");
  if (elements !== undefined && elements !== "aar" && elements !== "jar") return null;
  return (usage === undefined ? 0 : 8) + (platform === "androidJvm" ? 4 : 0) + (elements === "aar" ? 2 : 0) + (is("org.gradle.jvm.environment") === "android" ? 1 : 0);
}

const platformOf = (attributes: Readonly<Record<string, unknown>> | undefined): boolean =>
  /platform$/.test(String(attributes?.["org.gradle.category"] ?? ""));

function gradleNeed(dependency: GradleDependency): Need {
  const { requires, strictly, prefers } = dependency.version ?? {};
  const read = readVersion(strictly ?? requires ?? prefers ?? "");
  return {
    name: `${dependency.group}:${dependency.module}`,
    version: read.version,
    ...(strictly !== undefined || read.strict ? { strict: true } : {}),
    ...(dependency.excludes ? { exclude: dependency.excludes.map(({ group, module }) => `${group}:${module}`) } : {}),
  };
}

const excludes = (patterns: readonly string[], name: string): boolean => {
  const [group, artifact] = name.split(":");
  return patterns.some((pattern) => {
    const [g, a] = pattern.split(":");
    return (g === "*" || g === group) && (a === "*" || a === artifact);
  });
};

class Repository {
  private readonly poms = new Map<string, Promise<{ readonly pom: Pom; readonly base: string }>>();
  private readonly libraries = new Map<string, Promise<Library>>();
  private readonly repositories: readonly string[];
  private readonly get: Fetch;

  constructor(repositories: readonly string[], get: Fetch) {
    this.repositories = repositories;
    this.get = get;
  }

  /** Google's own libraries are asked for there first, and everything else from the others first. */
  private order(name: string): readonly string[] {
    const google = /^(androidx|com\.android|com\.google\.(android|firebase|mlkit|ar))[.:]/.test(name);
    return google ? this.repositories : [...this.repositories].sort((a, b) => Number(a === GOOGLE) - Number(b === GOOGLE));
  }

  pom(name: string, version: string): Promise<{ readonly pom: Pom; readonly base: string }> {
    const key = `${name}:${version}`;
    let found = this.poms.get(key);
    if (found === undefined) this.poms.set(key, (found = this.readPom(name, version)));
    return found;
  }

  library(name: string, version: string): Promise<Library> {
    const key = `${name}:${version}`;
    let found = this.libraries.get(key);
    if (found === undefined) this.libraries.set(key, (found = this.readLibrary(name, version)));
    return found;
  }

  private async readPom(name: string, version: string): Promise<{ readonly pom: Pom; readonly base: string }> {
    const [group, artifact] = name.split(":") as [string, string];
    for (const repository of this.order(name)) {
      const base = `${repository}/${group.replaceAll(".", "/")}/${artifact}/${version}/`;
      const bytes = await this.get(`${base}${artifact}-${version}.pom`);
      if (bytes === null) continue;
      try {
        return { pom: await this.parsePom(new TextDecoder().decode(bytes), name, version), base };
      } catch (error) {
        throw new Error(`Can't read the POM of ${name}:${version}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(`${name}:${version} isn't in ${this.repositories.join(" or ")}`);
  }

  private async parsePom(source: string, name: string, version: string): Promise<Pom> {
    const project = parseXml(source);
    const value = (element: Xml | undefined, ...path: string[]): string | undefined => child(element, ...path)?.text.trim() || undefined;
    const parentAt = child(project, "parent");
    const parentVersion = value(parentAt, "version");
    const parent = parentAt === undefined || parentVersion === undefined ? null
      : (await this.pom(`${value(parentAt, "groupId")}:${value(parentAt, "artifactId")}`, parentVersion)).pom;

    const properties = new Map(parent?.properties);
    for (const { name: key, text } of child(project, "properties")?.children ?? []) properties.set(key, text.trim());
    for (const prefix of ["project.", "pom.", ""]) {
      properties.set(`${prefix}groupId`, name.split(":")[0]!);
      properties.set(`${prefix}artifactId`, name.split(":")[1]!);
      properties.set(`${prefix}version`, version);
    }
    if (parentVersion !== undefined) properties.set("project.parent.version", parentVersion);
    const fill = (text: string, depth = 0): string =>
      text.replace(/\$\{([^}]+)\}/g, (all, key: string) => {
        const found = properties.get(key);
        return found === undefined || depth > 10 ? all : fill(found, depth + 1);
      });
    const field = (element: Xml, key: string): string | undefined => {
      const text = value(element, key);
      return text === undefined ? undefined : fill(text);
    };
    const read = (element: Xml): PomDependency => {
      const [found, scope, classifier] = [field(element, "version"), field(element, "scope"), field(element, "classifier")];
      return {
        name: `${field(element, "groupId")}:${field(element, "artifactId")}`,
        ...(found === undefined ? {} : { version: found }),
        ...(scope === undefined ? {} : { scope }),
        ...(classifier === undefined ? {} : { classifier }),
        type: field(element, "type") ?? "jar",
        optional: field(element, "optional") === "true",
        exclude: (child(element, "exclusions")?.children ?? []).map((item) => `${field(item, "groupId")}:${field(item, "artifactId") ?? "*"}`),
      };
    };

    const managed = new Map(parent?.managed);
    const imported = new Map<string, PomDependency>();
    for (const element of child(project, "dependencyManagement", "dependencies")?.children ?? []) {
      const dependency = read(element);
      if (dependency.scope !== "import") managed.set(dependency.name, dependency);
      else if (dependency.version !== undefined) {
        const { pom } = await this.pom(dependency.name, dependency.version);
        for (const [key, item] of pom.managed) if (!imported.has(key)) imported.set(key, item);
      }
    }
    for (const [key, item] of imported) if (!managed.has(key)) managed.set(key, item);

    const own = (child(project, "dependencies")?.children ?? []).map(read);
    const inherited = (parent?.dependencies ?? []).filter(({ name: known }) => !own.some((item) => item.name === known));
    const licenses = (child(project, "licenses")?.children ?? [])
      .map((item) => [field(item, "name"), field(item, "url")].filter((part) => part !== undefined).join(" "));
    return {
      packaging: value(project, "packaging") ?? "jar",
      dependencies: [...inherited, ...own],
      managed,
      licenses: licenses.length > 0 ? licenses : parent?.licenses ?? [],
      properties,
      gradle: source.includes("published-with-gradle-metadata"),
    };
  }

  private async readLibrary(name: string, version: string): Promise<Library> {
    const { pom, base } = await this.pom(name, version);
    const artifact = name.split(":")[1]!;
    if (pom.gradle) {
      const bytes = await this.get(`${base}${artifact}-${version}.module`);
      if (bytes !== null) return this.readModule(name, version, new TextDecoder().decode(bytes), pom, base);
    }
    const needs: Need[] = [];
    for (const dependency of pom.dependencies) {
      const defaults = pom.managed.get(dependency.name);
      const scope = dependency.scope ?? defaults?.scope ?? "compile";
      if (dependency.optional || (scope !== "compile" && scope !== "runtime")) continue;
      if (dependency.classifier !== undefined) {
        throw new Error(`${name}:${version} needs the ${dependency.classifier} file of ${dependency.name}, which Venule can't fetch`);
      }
      const read = readVersion(dependency.version ?? defaults?.version ?? "");
      needs.push({
        name: dependency.name,
        version: read.version,
        ...(read.strict ? { strict: true } : {}),
        exclude: [...dependency.exclude, ...(defaults?.exclude ?? [])],
      });
    }
    const file = pom.packaging === "pom" ? null : `${base}${artifact}-${version}.${pom.packaging === "aar" ? "aar" : "jar"}`;
    return { file, needs, limits: [], licenses: pom.licenses };
  }

  private async readModule(name: string, version: string, source: string, pom: Pom, base: string): Promise<Library> {
    const { variants = [] } = JSON.parse(source) as { readonly variants?: readonly GradleVariant[] };
    let best: GradleVariant | null = null;
    let bestScore = -1;
    for (const variant of variants) {
      const score = variantScore(variant);
      if (score !== null && score > bestScore) [best, bestScore] = [variant, score];
    }
    if (best === null) throw new Error(`${name}:${version} has nothing for Android`);
    const elsewhere = best["available-at"];
    if (elsewhere !== undefined) {
      const target = { name: `${elsewhere.group}:${elsewhere.module}`, version: elsewhere.version };
      return { file: null, needs: [target], limits: [], licenses: pom.licenses };
    }
    const needs: Need[] = [];
    const limits = (best.dependencyConstraints ?? []).map(gradleNeed);
    for (const dependency of best.dependencies ?? []) {
      const need = gradleNeed(dependency);
      if (!platformOf(dependency.attributes)) {
        if (dependency.thirdPartyCompatibility?.artifactSelector?.classifier !== undefined) {
          throw new Error(`${name}:${version} needs a special file of ${need.name}, which Venule can't fetch`);
        }
        needs.push(need);
        continue;
      }
      // A platform brings no code, only the versions its members should have.
      const platform = await this.pom(need.name, need.version);
      for (const member of platform.pom.managed.values()) {
        if (member.version !== undefined) limits.push({ name: member.name, ...readVersion(member.version) });
      }
    }
    const file = best.files?.[0];
    return { file: file === undefined ? null : new URL(file.url, base).href, needs, limits, licenses: pom.licenses };
  }
}

export interface ResolvedLibrary {
  readonly name: string;
  readonly version: string;
  readonly url: string;
  readonly licenses: readonly string[];
}

/** Everything the `wanted` libraries need, each after what it depends on. */
export async function resolveMaven(
  wanted: readonly Need[],
  repositories: readonly string[] = [GOOGLE, CENTRAL],
  get: Fetch = fetchUrl,
): Promise<ResolvedLibrary[]> {
  const repository = new Repository(repositories, get);
  let chosen = new Map<string, string>();
  // Picking a newer version can add needs, or take some away, so go round until nothing changes.
  for (let round = 0; round < 50; round += 1) {
    const asked = new Map<string, Array<Need & { readonly by: string }>>();
    const limits: Array<Need & { readonly by: string }> = [];
    const visited = new Set<string>();
    const ask = (need: Need, by: string) => {
      const known = asked.get(need.name);
      if (known === undefined) asked.set(need.name, [{ ...need, by }]);
      else known.push({ ...need, by });
    };
    const pick = (name: string): string | undefined =>
      asked.get(name)?.map(({ version }) => version).filter((version) => version !== "" && !isRange(version)).sort(compareMavenVersions).at(-1);

    let edge: Array<{ readonly need: Need; readonly by: string; readonly without: readonly string[] }> =
      wanted.map((need) => ({ need, by: "venule.toml", without: need.exclude ?? [] }));
    while (edge.length > 0) {
      for (const { need, by } of edge) ask(need, by);
      const reached = await Promise.all(edge.map(async ({ need, without }) => {
        const version = chosen.get(need.name) ?? pick(need.name);
        const key = `${need.name}|${[...without].sort().join()}`;
        if (version === undefined || visited.has(key)) return [];
        visited.add(key);
        const library = await repository.library(need.name, version);
        const by = `${need.name}:${version}`;
        limits.push(...library.limits.map((limit) => ({ ...limit, by })));
        return library.needs.filter((next) => !excludes(without, next.name))
          .map((next) => ({ need: next, by, without: [...new Set([...without, ...(next.exclude ?? [])])] }));
      }));
      edge = reached.flat();
    }

    // Kotlin's library has had what is in these since 1.8, when they became empty. An older one would bring it twice.
    const kotlin = chosen.get("org.jetbrains.kotlin:kotlin-stdlib");
    if (kotlin !== undefined && compareMavenVersions(kotlin, "1.8.0") >= 0) {
      for (const part of ["jdk7", "jdk8"]) limits.push({ name: `org.jetbrains.kotlin:kotlin-stdlib-${part}`, version: "1.8.0", by: `org.jetbrains.kotlin:kotlin-stdlib:${kotlin}` });
    }

    const next = new Map<string, string>();
    for (const [name, needs] of asked) {
      const all = [...needs, ...limits.filter((limit) => limit.name === name)];
      const strict = all.filter((need) => need.strict);
      const versions = all.map(({ version }) => version).filter((version) => version !== "" && !isRange(version));
      const newest = versions.sort(compareMavenVersions).at(-1);
      if (newest === undefined) {
        throw new Error(`${all[0]!.by} doesn't say which version of ${name} it needs${all[0]!.version === "" ? "" : ` (${all[0]!.version})`}. Add the one you want to maven in venule.toml.`);
      }
      const clash = strict.find(({ version }) => !isRange(version) && version !== newest);
      if (clash !== undefined) {
        const other = all.find(({ version }) => version === newest)!;
        throw new Error(`${clash.by} only works with ${name} ${clash.version}, and ${other.by} needs ${newest}`);
      }
      next.set(name, newest);
    }
    const settled = next.size === chosen.size && [...next].every(([name, version]) => chosen.get(name) === version);
    chosen = next;
    if (settled) return inOrder(wanted, chosen, repository);
  }
  throw new Error("The libraries' versions never settle. Name the versions you want in venule.toml.");
}

/** Dependencies first, which is the order resources and manifests are layered in. */
async function inOrder(wanted: readonly Need[], chosen: ReadonlyMap<string, string>, repository: Repository): Promise<ResolvedLibrary[]> {
  const out: ResolvedLibrary[] = [];
  const seen = new Set<string>();
  const visit = async (name: string): Promise<void> => {
    const version = chosen.get(name);
    if (version === undefined || seen.has(name)) return;
    seen.add(name);
    const library = await repository.library(name, version);
    for (const need of [...library.needs].sort((a, b) => a.name.localeCompare(b.name))) await visit(need.name);
    if (library.file !== null) out.push({ name, version, url: library.file, licenses: library.licenses });
  };
  for (const { name } of wanted) await visit(name);
  return out;
}
