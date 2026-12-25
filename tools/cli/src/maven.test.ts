import { describe, expect, test } from "bun:test";
import { CENTRAL, compareMavenVersions, GOOGLE, parseXml, resolveMaven, type Need } from "./maven.ts";

interface Fake {
  readonly deps?: string;
  readonly rest?: string;
  readonly packaging?: string;
  readonly module?: unknown;
}

/** `group:artifact:version` to what its POM says. */
function repository(libraries: Readonly<Record<string, Fake>>, base = CENTRAL) {
  const files = new Map<string, string>();
  for (const [coordinates, { deps = "", rest = "", packaging = "jar", module }] of Object.entries(libraries)) {
    const [group, artifact, version] = coordinates.split(":") as [string, string, string];
    const path = `${base}/${group.replaceAll(".", "/")}/${artifact}/${version}/${artifact}-${version}`;
    files.set(`${path}.pom`, `<?xml version="1.0"?><!-- ${module ? "published-with-gradle-metadata" : ""} -->
      <project><groupId>${group}</groupId><artifactId>${artifact}</artifactId><version>${version}</version>
      <packaging>${packaging}</packaging>${rest}<dependencies>${deps}</dependencies></project>`);
    if (module) files.set(`${path}.module`, JSON.stringify(module));
  }
  return async (url: string) => (files.has(url) ? new TextEncoder().encode(files.get(url)) : null);
}

const dep = (coordinates: string, extra = ""): string => {
  const [group, artifact, version] = coordinates.split(":");
  return `<dependency><groupId>${group}</groupId><artifactId>${artifact}</artifactId>${version ? `<version>${version}</version>` : ""}${extra}</dependency>`;
};
const want = (...all: string[]): Need[] => all.map((item) => {
  const at = item.lastIndexOf(":");
  return { name: item.slice(0, at), version: item.slice(at + 1) };
});
const resolve = async (wanted: Need[], libraries: Readonly<Record<string, Fake>>) =>
  (await resolveMaven(wanted, [GOOGLE, CENTRAL], repository(libraries))).map(({ name, version }) => `${name}:${version}`);

test("orders versions as Gradle does", () => {
  const sorted = ["1.0-dev", "1.0-alpha01", "1.0-beta1", "1.0-rc1", "1.0-SNAPSHOT", "1.0", "1.0.1", "1.9", "1.10", "9999.0-empty-to-avoid-conflict-with-guava"];
  expect([...sorted].reverse().sort(compareMavenVersions)).toEqual(sorted);
});

test("reads the XML that POMs use", () => {
  const xml = parseXml(`<?xml version="1.0"?><!DOCTYPE a><a b="x>y"><!-- <no/> --><c/><d>1 &amp; 2</d><e><![CDATA[<3]]></e></a>`);
  expect(xml.children.map(({ name, text }) => [name, text])).toEqual([["c", ""], ["d", "1 & 2"], ["e", "<3"]]);
  expect(() => parseXml("<a><b></a>")).toThrow();
});

describe("POMs", () => {
  test("takes everything needed when running, dependencies first, and leaves the rest", async () => {
    expect(await resolve(want("a:app:1"), {
      "a:app:1": { deps: dep("a:api:1") + dep("a:run:1", "<scope>runtime</scope>") + dep("a:test:1", "<scope>test</scope>") + dep("a:maybe:1", "<optional>true</optional>") },
      "a:api:1": { deps: dep("a:base:1") }, "a:run:1": {}, "a:base:1": {},
    })).toEqual(["a:base:1", "a:api:1", "a:run:1", "a:app:1"]);
  });

  test("uses the newest version asked for, and drops what only the older one needed", async () => {
    expect(await resolve(want("a:one:1", "a:two:1"), {
      "a:one:1": { deps: dep("a:shared:1.9") }, "a:two:1": { deps: dep("a:shared:1.10") },
      "a:shared:1.9": { deps: dep("a:old:1") }, "a:shared:1.10": {}, "a:old:1": {},
    })).toEqual(["a:shared:1.10", "a:one:1", "a:two:1"]);
  });

  test("fills in versions from parents, properties and imported lists", async () => {
    const managed = (inner: string) => `<dependencyManagement><dependencies>${inner}</dependencies></dependencyManagement>`;
    expect(await resolve(want("a:app:1"), {
      "a:app:1": { rest: `<parent><groupId>a</groupId><artifactId>parent</artifactId><version>7</version></parent>`, deps: dep("a:x") + dep("a:y") + dep("a:z:${z.version}") },
      "a:parent:7": { packaging: "pom", rest: `<properties><z.version>\${zz}</z.version><zz>3</zz></properties>${managed(dep("a:x:2") + dep("a:bom:1", "<type>pom</type><scope>import</scope>"))}` },
      "a:bom:1": { packaging: "pom", rest: managed(dep("a:x:9") + dep("a:y:5")) },
      "a:x:2": {}, "a:y:5": {}, "a:z:3": {},
    })).toEqual(["a:x:2", "a:y:5", "a:z:3", "a:app:1"]);
  });

  test("leaves out what a dependency excludes, unless something else needs it", async () => {
    const without = "<exclusions><exclusion><groupId>a</groupId><artifactId>c</artifactId></exclusion></exclusions>";
    const libraries = { "a:app:1": { deps: dep("a:b:1", without) }, "a:b:1": { deps: dep("a:c:1") }, "a:c:1": {}, "a:other:1": { deps: dep("a:c:1") } };
    expect(await resolve(want("a:app:1"), libraries)).toEqual(["a:b:1", "a:app:1"]);
    expect(await resolve(want("a:app:1", "a:other:1"), libraries)).toContain("a:c:1");
  });

  test("says who disagrees about a version that has to match exactly", async () => {
    const libraries = { "a:one:1": { deps: dep("a:s:[1.0]") }, "a:two:1": { deps: dep("a:s:2.0") }, "a:s:1.0": {}, "a:s:2.0": {} };
    expect(await resolve(want("a:one:1"), libraries)).toEqual(["a:s:1.0", "a:one:1"]);
    expect(resolve(want("a:one:1", "a:two:1"), libraries)).rejects.toThrow("a:one:1 only works with a:s 1.0, and a:two:1 needs 2.0");
  });

  test("doesn't bring Kotlin's older parts twice", async () => {
    const k = "org.jetbrains.kotlin:kotlin-stdlib";
    const libraries = { "a:one:1": { deps: dep(`${k}:1.8.22`) }, "a:two:1": { deps: dep(`${k}-jdk7:1.6.21`) }, "a:old:1": { deps: dep(`${k}:1.6.21`) }, [`${k}:1.6.21`]: {}, [`${k}:1.8.22`]: {}, [`${k}-jdk7:1.6.21`]: {}, [`${k}-jdk7:1.8.0`]: {} };
    expect(await resolve(want("a:one:1", "a:two:1"), libraries)).toEqual([`${k}:1.8.22`, "a:one:1", `${k}-jdk7:1.8.0`, "a:two:1"]);
    expect(await resolve(want("a:old:1", "a:two:1"), libraries)).toContain(`${k}-jdk7:1.6.21`);
    expect(await resolve(want("a:one:1"), libraries)).toEqual([`${k}:1.8.22`, "a:one:1"]);
  });

  test("asks for a version instead of guessing one from a range", async () => {
    const libraries = { "a:one:1": { deps: dep("a:s:[1.0,2.0)") }, "a:s:1.5": {} };
    expect(resolve(want("a:one:1"), libraries)).rejects.toThrow("Add the one you want");
    expect(await resolve(want("a:one:1", "a:s:1.5"), libraries)).toEqual(["a:s:1.5", "a:one:1"]);
  });

  test("names a library that isn't there", () => {
    expect(resolve(want("a:typo:1"), {})).rejects.toThrow("a:typo:1 isn't in");
  });
});

describe("Gradle metadata", () => {
  const variant = (attributes: Record<string, string>, more: Record<string, unknown> = {}) => ({
    name: "v", attributes: { "org.gradle.category": "library", "org.gradle.usage": "java-runtime", ...attributes }, files: [{ name: "f", url: "f.jar" }], ...more,
  });

  test("follows a module to its Android file, and picks Android over plain Java", async () => {
    const kotlin = "org.jetbrains.kotlin.platform.type";
    const found = await resolveMaven(want("a:lib:1"), [CENTRAL], repository({
      "a:lib:1": { module: { variants: [
        variant({ [kotlin]: "native" }),
        variant({ [kotlin]: "jvm" }, { "available-at": { group: "a", module: "lib-jvm", version: "1" } }),
        variant({ [kotlin]: "androidJvm" }, { "available-at": { group: "a", module: "lib-android", version: "1" } }),
      ] } },
      "a:lib-android:1": { packaging: "aar", module: { variants: [
        variant({ "org.gradle.usage": "java-api" }, { files: [{ name: "f", url: "api.aar" }] }),
        variant({ "org.gradle.libraryelements": "aar" }, { files: [{ name: "f", url: "lib-android-1.aar" }] }),
      ] } },
    }));
    expect(found.map(({ url }) => url)).toEqual([`${CENTRAL}/a/lib-android/1/lib-android-1.aar`]);
  });

  test("keeps to the versions a module or its platform lists, without adding them", async () => {
    const need = (module: string, requires: string, more = {}) => ({ group: "a", module, version: { requires }, ...more });
    expect(await resolve(want("a:lib:1", "a:x:1", "a:y:1"), {
      "a:lib:1": { module: { variants: [variant({}, {
        dependencies: [need("bom", "1", { attributes: { "org.gradle.category": "platform" } })],
        dependencyConstraints: [need("x", "2"), need("unused", "2")],
      })] } },
      "a:bom:1": { packaging: "pom", rest: `<dependencyManagement><dependencies>${dep("a:y:3")}</dependencies></dependencyManagement>` },
      "a:x:1": {}, "a:x:2": {}, "a:y:1": {}, "a:y:3": {},
    })).toEqual(["a:lib:1", "a:x:2", "a:y:3"]);
  });
});
