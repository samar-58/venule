/**
 * Puts native libraries and the app's own Swift and Objective-C into an iPhone build, without an Xcode project.
 * All of it becomes one generated Swift package that xcodebuild compiles, so that every part sees the modules it
 * imports. ios/build.sh then links the object files and copies the rest into the app. An app without any of this
 * never gets here.
 */
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rename, rm, symlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  cached, cacheFolder, type LibrarySettings, loadLibraries, packageIdentity, readLock, type SwiftPin, writeLock, type XcFramework,
} from "./libraries.ts";
import { runTool } from "./android.ts";
import { missingReasons, reasonsInBinary, type ReasonUse } from "./declare_native.ts";
import { parseMobileManifest } from "./manifest.ts";
import { readJson, readText, run, writeText } from "./sys.ts";

export interface IosLibraryOptions {
  readonly root: string;
  readonly device: boolean;
  readonly release: boolean;
  /** The Info.plist the app would have without libraries. */
  readonly infoPlist: string;
}

export interface IosLibraries {
  /**
   * What ios/build.sh takes as VENULE_IOS_LIBRARIES: `link.txt` has arguments for the linker, `app` is copied into
   * the app, and `Info.plist`, if there, replaces the app's.
   */
  readonly folder: string;
  /** For the build's result. */
  readonly names: readonly string[];
}

async function must(command: string[], cwd?: string): Promise<void> {
  const error = await runTool(command, process.env, cwd);
  if (error !== null) throw new Error(error);
}

async function emptyFolder(path: string): Promise<string> {
  await rm(path, { recursive: true, force: true });
  await mkdir(path, { recursive: true });
  return path;
}

async function filesIn(folder: string, pattern: RegExp): Promise<string[]> {
  if (!existsSync(folder)) return [];
  return (await readdir(folder, { recursive: true })).filter((name) => pattern.test(name)).sort();
}

const quoted = (text: string): string => JSON.stringify(text);

// ---- The generated package ------------------------------------------------------------------------

export interface OwnCode {
  readonly name: string;
  readonly swift: readonly string[];
  readonly objc: readonly string[];
}

/** Swift and Objective-C can't share a target, so a folder with both gets two. Swift sees the Objective-C one. */
export function renderPackage(minimumOs: string, own: readonly OwnCode[], { packages, frameworks }: LibrarySettings["ios"]): string {
  const outside = [
    ...packages.flatMap(({ url, products }) => products.map((name) => `.product(name: ${quoted(name)}, package: ${quoted(packageIdentity(url))})`)),
    ...frameworks.map(({ name }) => quoted(name)),
  ];
  const targets: string[] = [
    `.target(name: "VenuleHost", path: "host")`,
    `.target(name: "Venule", dependencies: ["VenuleHost"], path: "venule")`,
    ...frameworks.map(({ name }) => `.binaryTarget(name: ${quoted(name)}, path: ${quoted(`frameworks/${name}.xcframework`)})`),
  ];
  const all = ["Venule"];
  for (const { name, swift, objc } of own) {
    const add = (target: string, dependencies: readonly string[], sources: readonly string[], more = "") => {
      all.push(target);
      targets.push(`.target(name: ${quoted(target)}, dependencies: [${dependencies.join(", ")}], path: ${quoted(`own/${name}`)}, sources: [${sources.map(quoted).join(", ")}]${more})`);
    };
    if (objc.length > 0) add(`Native_${name}_objc`, [quoted("VenuleHost"), ...outside], objc, `, publicHeadersPath: "."`);
    if (swift.length > 0) add(`Native_${name}`, [quoted("Venule"), ...(objc.length > 0 ? [quoted(`Native_${name}_objc`)] : []), ...outside], swift);
  }
  // Without code of one's own, a target still has to ask for the outside packages.
  targets.push(`.target(name: "VenuleNative", dependencies: [${[...all.map(quoted), ...outside].join(", ")}], path: "all")`);
  return `// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "VenuleNative",
    platforms: [.iOS(${quoted(minimumOs)})],
    products: [.library(name: "VenuleNative", type: .static, targets: ["VenuleNative"])],
    dependencies: [
${packages.map(({ url, version }) => `        .package(url: ${quoted(url)}, exact: ${quoted(version)}),`).join("\n")}
    ],
    targets: [
${targets.map((target) => `        ${target},`).join("\n")}
    ]
)
`;
}

/** The lines of xcodebuild's output that say what is wrong. */
export function buildErrors(output: string): string {
  const lines = output.split("\n").filter((line) => /\berror: /.test(line) && !line.startsWith("Failed frontend"));
  return lines.length > 0 ? [...new Set(lines)].join("\n") : output.trim().split("\n").slice(-20).join("\n");
}

// ---- Fetching -------------------------------------------------------------------------------------

/** A folder with an XCFramework, downloaded and unpacked unless it is in the project. */
async function fetchFramework({ name, source, checksum }: XcFramework): Promise<string> {
  if (checksum === undefined) return source;
  const folder = join(cacheFolder(), "xcframework", checksum);
  if (!existsSync(folder)) {
    const partial = await emptyFolder(`${folder}.${process.pid}.part`);
    await must(["unzip", "-q", "-o", await cached(source, checksum), "-d", partial]);
    await rename(partial, folder);
  }
  const inside = (await readdir(folder, { recursive: true })).filter((path) => path.endsWith(".xcframework") && !path.includes("__MACOSX")).sort();
  const found = inside.find((path) => basename(path, ".xcframework") === name) ?? (inside.length === 1 ? inside[0] : undefined);
  if (found === undefined) throw new Error(`${source} holds ${inside.length === 0 ? "no XCFramework" : inside.join(", ")}, and [libraries.ios.${name}] has to be named after one of them`);
  return join(folder, found);
}

const askedOf = ({ packages }: LibrarySettings["ios"]): string[] => packages.map(({ url, version }) => `${url} ${version}`);

// ---- Info.plist -----------------------------------------------------------------------------------

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** `more` under `base`: what the app says stays, lists are joined, and dictionaries are merged the same way. */
export function mergePlists(base: Json, more: Json): Json {
  if (Array.isArray(base) && Array.isArray(more)) {
    const known = new Set((base as readonly Json[]).map((item) => JSON.stringify(item)));
    return [...(base as readonly Json[]), ...(more as readonly Json[]).filter((item) => !known.has(JSON.stringify(item)))];
  }
  const isDictionary = (value: Json): value is { readonly [key: string]: Json } => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isDictionary(base) || !isDictionary(more)) return base;
  const merged: Record<string, Json> = { ...base };
  for (const [key, value] of Object.entries(more)) merged[key] = key in base ? mergePlists(base[key]!, value) : value;
  return merged;
}

async function readPlist(path: string): Promise<Json> {
  const { stdout, stderr, exitCode } = await run(["plutil", "-convert", "json", "-o", "-", path]);
  if (exitCode !== 0) throw new Error(`Can't read ${path}: ${stderr.trim() || stdout.trim()}`);
  return JSON.parse(stdout) as Json;
}

// ---- App extensions ----

/**
 * Small programs of their own that iOS starts by itself, one for each folder in `extensions`: Objective-C and an
 * Info.plist with what iOS runs it for. ios/build.sh gives them the app's version and an identifier under the app's.
 */
async function buildExtensions(folder: string, app: string, sdk: string, minimumOs: string, release: boolean): Promise<void> {
  const from = join(folder, "extensions");
  for (const name of existsSync(from) ? (await readdir(from)).filter((entry) => !entry.startsWith(".")).sort() : []) {
    const target = join(app, "PlugIns", `${name}.appex`);
    await mkdir(target, { recursive: true });
    await cp(join(from, name, "Info.plist"), join(target, "Info.plist"));
    await must([
      "xcrun", "--sdk", sdk, "clang", "-target", `arm64-apple-ios${minimumOs}${sdk === "iphoneos" ? "" : "-simulator"}`,
      "-std=c23", "-fobjc-arc", "-fmodules", "-fapplication-extension", ...(release ? ["-O2", "-DNDEBUG"] : []),
      ...(await filesIn(join(from, name), /\.m$/)).map((file) => join(from, name, file)), "-e", "_NSExtensionMain", "-o", join(target, name),
    ]);
  }
}

// ---- Putting it together --------------------------------------------------------------------------

/** Whether a framework's code is loaded when the app starts, rather than linked into it. */
async function isDynamic(framework: string): Promise<boolean> {
  const name = basename(framework, ".framework");
  const { stdout } = await run(["file", "-b", "-L", join(framework, name)]);
  return stdout.includes("dynamically linked shared library");
}

const privacyBundlePlist = (name: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleIdentifier</key><string>dev.venule.privacy.${name.replaceAll(/[^A-Za-z0-9-]/g, "-")}</string>
    <key>CFBundleName</key><string>${name}_Privacy</string>
    <key>CFBundlePackageType</key><string>BNDL</string>
    <key>CFBundleShortVersionString</key><string>1.0</string>
    <key>CFBundleVersion</key><string>1</string>
</dict>
</plist>
`;

async function packageLicenses(pins: readonly SwiftPin[], checkouts: string): Promise<string> {
  const texts: string[] = [];
  for (const { identity, location, state } of pins) {
    const folder = join(checkouts, basename(location).replace(/\.git$/, ""));
    const files = existsSync(folder) ? (await readdir(folder)).filter((name) => /^(licen[cs]e|copying|notice)/i.test(name)).sort() : [];
    const text = (await Promise.all(files.map((name) => readText(join(folder, name))))).join("\n");
    texts.push(`${identity} ${state.version ?? state.revision}\n${location}\n\n${text.trim() || "No licence file"}\n`);
  }
  return texts.join("\n----\n\n");
}

export async function prepareIosLibraries({ root, device, release, infoPlist }: IosLibraryOptions): Promise<IosLibraries | null> {
  const settings = await loadLibraries(root);
  if (settings === null) return null;
  const { ios } = settings;
  const folders = settings.folders.map(({ name, path }) => ({ name, path: join(path, "ios") })).filter(({ path }) => existsSync(path));
  if (folders.length + ios.packages.length + ios.frameworks.length + ios.linkerFlags.length === 0) return null;

  const work = join(root, "build/libraries/ios");
  const project = join(work, "package");
  const sdk = device ? "iphoneos" : "iphonesimulator";
  const configuration = release ? "Release" : "Debug";
  const out = await emptyFolder(join(work, `${configuration}-${sdk}`));
  const app = join(out, "app");
  await mkdir(app);

  // The package is written again each time. xcodebuild's own folder stays, and knows what hasn't changed.
  await mkdir(project, { recursive: true });
  for (const name of ["host", "venule", "own", "frameworks", "all"]) await emptyFolder(join(project, name));
  await cp(join(root, "ios/PhoneServices.h"), join(project, "host/include/PhoneServices.h"));
  await cp(join(root, "ios/PhoneEmbeds.h"), join(project, "host/include/PhoneEmbeds.h")); // For views of their own in the app.
  await cp(join(root, "ios/swift/PhoneSwift.h"), join(project, "host/include/PhoneSwift.h"));
  await cp(join(root, "ios/swift/PhoneSwift.m"), join(project, "host/PhoneSwift.m"));
  await cp(join(root, "ios/swift/Venule.swift"), join(project, "venule/Venule.swift"));
  await writeText(join(project, "all/All.swift"), "");
  const own: OwnCode[] = [];
  for (const { name, path } of folders) {
    const code = { name, swift: await filesIn(path, /^(?!extensions\/).*\.swift$/), objc: await filesIn(path, /^(?!extensions\/).*\.(m|mm|c|cpp)$/) };
    if (code.swift.length + code.objc.length === 0) continue;
    await symlink(path, join(project, "own", name)); // Compiler errors then name the real files.
    own.push(code);
  }
  for (const framework of ios.frameworks) await symlink(await fetchFramework(framework), join(project, "frameworks", `${framework.name}.xcframework`));
  const { minimumOs } = parseMobileManifest(await readText(join(root, "venule.toml"))).targets.ios;
  await writeText(join(project, "Package.swift"), renderPackage(minimumOs, own, ios));

  const { ios: known } = await readLock(root);
  const asked = askedOf(ios);
  const locked = known !== undefined && known.asked.join("\n") === asked.join("\n");
  const resolved = join(project, "Package.resolved");
  if (locked && known.packages.length > 0) await writeText(resolved, `${JSON.stringify({ pins: known.packages, version: 2 }, null, 2)}\n`);
  else await rm(resolved, { force: true });

  const products = join(work, "xcode/Build/Products", `${configuration}-${sdk}`);
  await rm(products, { recursive: true, force: true }); // Or a library that was taken out would still be linked.
  if (own.length + ios.packages.length + ios.frameworks.length > 0) {
    const { stdout, stderr, exitCode } = await run([
      "xcodebuild", "-quiet", "-scheme", "VenuleNative", "-configuration", configuration,
      "-destination", `generic/platform=${device ? "iOS" : "iOS Simulator"}`, "-derivedDataPath", join(work, "xcode"),
      ...(locked ? ["-onlyUsePackageVersionsFromResolvedFile", "-skipPackageUpdates"] : []),
      "ARCHS=arm64", "ONLY_ACTIVE_ARCH=NO", "CODE_SIGNING_ALLOWED=NO", "COMPILER_INDEX_STORE_ENABLE=NO", "build",
    ], { cwd: project });
    if (exitCode !== 0) throw new Error(buildErrors(`${stdout}\n${stderr}`));
  }
  const pins = existsSync(resolved) ? ((await readJson(resolved)) as { readonly pins: readonly SwiftPin[] }).pins : [];
  if (!locked && (asked.length > 0 || known !== undefined)) await writeLock(root, { ios: asked.length > 0 ? { asked, packages: pins } : undefined });

  const link: string[] = [];
  const frameworks: string[] = [];
  for (const entry of existsSync(products) ? (await readdir(products)).sort() : []) {
    const path = join(products, entry);
    if (entry.endsWith(".bundle")) await cp(path, join(app, entry), { recursive: true });
    else if (entry.endsWith(".framework")) frameworks.push(path);
    else if (/\.(a|o)$/.test(entry)) link.push(path);
  }
  const dynamicProducts = join(products, "PackageFrameworks");
  if (existsSync(dynamicProducts)) frameworks.push(...(await readdir(dynamicProducts)).filter((name) => name.endsWith(".framework")).sort().map((name) => join(dynamicProducts, name)));

  for (const framework of frameworks) {
    const name = basename(framework, ".framework");
    link.push("-F", dirname(framework), "-framework", name);
    if (await isDynamic(framework)) {
      const target = join(app, "Frameworks", basename(framework));
      await cp(framework, target, { recursive: true, verbatimSymlinks: true });
      for (const part of ["Headers", "PrivateHeaders", "Modules"]) await rm(join(target, part), { recursive: true, force: true });
      continue;
    }
    // Its code is in the app now. What else it holds still has to come along, and Apple looks for privacy
    // manifests in bundles.
    for (const part of await readdir(framework)) if (part.endsWith(".bundle")) await cp(join(framework, part), join(app, part), { recursive: true });
    const privacy = join(framework, "PrivacyInfo.xcprivacy");
    if (existsSync(privacy)) {
      const bundle = join(app, `${name}_Privacy.bundle`);
      await cp(privacy, join(bundle, "PrivacyInfo.xcprivacy"));
      await writeText(join(bundle, "Info.plist"), privacyBundlePlist(name));
    }
  }

  const developer = (await run(["xcode-select", "-p"])).stdout.trim();
  const sdkPath = (await run(["xcrun", "--sdk", sdk, "--show-sdk-path"])).stdout.trim();
  link.push(
    "-L", join(sdkPath, "usr/lib/swift"), "-L", join(developer, "Toolchains/XcodeDefault.xctoolchain/usr/lib/swift", sdk),
    "-ObjC", // Loads categories out of static libraries, which many of them count on.
    // Swift calls objc_msgSend directly and Objective-C through stubs. In one app the linker then lists it twice, in
    // either order, and the same code makes two different files. Small stubs share the one entry.
    "-Wl,-objc_stubs_small",
    "-Wl,-rpath,@executable_path/Frameworks", ...(own.some(({ objc }) => objc.some((name) => /\.(mm|cpp)$/.test(name))) ? ["-lc++"] : []),
    ...ios.linkerFlags,
  );
  const uses: ReasonUse[] = [];
  for (const path of [...link.filter((item) => /\.(a|o)$/.test(item)), ...frameworks.map((path) => join(path, basename(path, ".framework")))]) {
    uses.push(...(await reasonsInBinary(path, basename(path).replace(/\.(a|o)$/, ""))));
  }
  await writeText(join(out, "link.txt"), `${link.map((item) => `"${item.replaceAll(/["\\]/g, "\\$&")}"`).join("\n")}\n`);

  for (const { path } of folders) {
    await buildExtensions(path, app, sdk, minimumOs, release);
    const files = join(path, "resources");
    if (existsSync(files)) await cp(files, app, { recursive: true });
    // What Xcode calls a StoreKit configuration: made-up products, for the simulator only.
    if (!device) for (const name of await filesIn(path, /^[^/]+\.storekit$/)) await cp(join(path, name), join(app, name));
  }
  const licenses = await packageLicenses(pins, join(work, "xcode/SourcePackages/checkouts"));
  if (licenses !== "") await writeText(join(app, "assets/library-licenses.txt"), licenses);

  let plist = await readPlist(infoPlist);
  const additions = folders.map(({ path }) => join(path, "Info.plist")).filter((path) => existsSync(path));
  for (const path of additions) plist = mergePlists(plist, await readPlist(path));
  // Apple turns down an app with this code and no reason for it, even if it never runs.
  const missing = missingReasons(uses, new Set(Object.keys(plist as object)));
  if (missing.length > 0) throw new Error(missing.join("\n"));
  if (additions.length > 0) {
    await writeText(join(out, "Info.plist"), JSON.stringify(plist));
    await must(["plutil", "-convert", "xml1", join(out, "Info.plist")]);
  }
  return {
    folder: out,
    names: [...folders.map(({ name }) => name), ...pins.map(({ identity, state }) => `${identity} ${state.version ?? state.revision}`), ...ios.frameworks.map(({ name }) => name)],
  };
}
