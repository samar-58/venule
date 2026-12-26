/**
 * Puts the npm package together in build/npm: the CLI as one file, and the framework files that
 * apps are built with. `npm pack ./build/npm` makes the archive. Nothing here publishes it.
 */
import { chmod, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { run } from "./src/sys.ts";

const root = join(import.meta.dirname, "../..");
const out = join(root, "build/npm");

/** The first app, the framework that every build puts beside an app, and the pages `venule guide` prints. Tests, and what is written afresh for each app, stay behind. */
const SHIPPED = [
  /^(LICENSE|README\.md|\.gitattributes|blood-toolchain\.toml|package\.blood|package\.lock)$/,
  /^examples\/counter\/src\//,
  /^framework\/core\/(?!.*_tests\.blood$)/,
  /^hosts\/android\/(?!res\/|host\.json$|AndroidManifest\.xml$)/,
  /^ios\/(?!.*\.test\.ts$)/,
  /^libraries\/(?!.*(?:_tests\.blood|\.test\.ts)$)/,
  /^framework\/modules\/(?!.*_tests\.blood$)/,
  /^tools\/codegen\/module\.json$/,
  /^tools\/cli\/pages\//,
];

async function must(command: readonly string[]): Promise<string> {
  const { stdout, stderr, exitCode } = await run(command, { cwd: root });
  if (exitCode !== 0) throw new Error(`${command.join(" ")} failed\n${stderr || stdout}`);
  return stdout;
}

const { version, license } = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string; license: string };
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

// Only committed files, so nothing lying around in a working folder gets published.
const files = (await must(["git", "ls-files"])).split("\n").filter((path) => SHIPPED.some((pattern) => pattern.test(path)));
for (const path of files) {
  await mkdir(dirname(join(out, path)), { recursive: true });
  await cp(join(root, path), join(out, path));
}

const cli = join(out, "venule.js");
await must(["bun", "build", "tools/cli/src/index.ts", "--target", "node", "--outfile", cli]);
await chmod(cli, 0o755);

await writeFile(join(out, "package.json"), `${JSON.stringify({
  name: "venule",
  version,
  description: "Write iOS and Android apps in Blood, drawn with Metal and Vulkan",
  license,
  homepage: "https://venule.dev",
  repository: { type: "git", url: "git+https://github.com/samar-58/venule.git" },
  bugs: "https://github.com/samar-58/venule/issues",
  type: "module",
  bin: { venule: "venule.js" },
  engines: { node: ">=22" },
  keywords: ["blood", "ios", "android", "mobile", "native", "metal", "vulkan"],
}, null, 2)}\n`);

console.log(`Packed ${files.length + 2} files for ${version} in build/npm`);
