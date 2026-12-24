import { mkdir, readdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseMobileManifest, parseXcconfig } from "./manifest.ts";

export interface ReleaseFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ReleaseArtifact {
  readonly name: string;
  readonly platform: "common" | "ios" | "android";
  readonly files: readonly ReleaseFile[];
}

export interface ReleaseManifest {
  readonly schema: 1;
  readonly format: "blood-mobile-release-manifest";
  readonly project: "blood-mobile";
  readonly version: string | null;
  readonly artifacts: readonly ReleaseArtifact[];
}

export interface HostContractValidation {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

const topLevelFiles = [
  ".gitattributes",
  ".gitignore",
  "LICENSE",
  "blood-toolchain.toml",
  "blood.mobile.toml",
  "bun.lock",
  "package.blood",
  "package.json",
  "package.lock",
  "tsconfig.json",
];

const sourceDirectories = [".github", "examples", "hosts", "ios", "modules", "runtime", "tools"];

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

async function collectFiles(root: string, directory: string, files: string[]): Promise<void> {
  const entries = (await readdir(join(root, directory), { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(root, path, files);
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
}

async function sha256File(path: string): Promise<string> {
  const digest = createHash("sha256");
  digest.update(new Uint8Array(await Bun.file(path).arrayBuffer()));
  return digest.digest("hex");
}

async function existingFiles(root: string, excluded: ReadonlySet<string>): Promise<string[]> {
  const files: string[] = [];
  for (const path of topLevelFiles) {
    if (!excluded.has(path) && await Bun.file(join(root, path)).exists()) files.push(path);
  }
  for (const directory of sourceDirectories) {
    if (excluded.has(directory)) continue;
    try {
      await collectFiles(root, directory, files);
    } catch {
      // A source directory is optional for consumers embedding the CLI. The
      // release manifest still records every directory that is present.
    }
  }
  return files.filter((path) => !excluded.has(path)).sort();
}

export async function createReleaseManifest(
  root: string,
  version: string | null,
  excludedPaths: readonly string[] = [],
): Promise<ReleaseManifest> {
  const excluded = new Set(excludedPaths.map((path) => toPosix(relative(root, resolve(root, path)))));
  const paths = await existingFiles(root, excluded);
  const files = await Promise.all(
    paths.map(async (path): Promise<ReleaseFile> => ({
      path: toPosix(path),
      bytes: (await stat(join(root, path))).size,
      sha256: await sha256File(join(root, path)),
    })),
  );
  const iosFiles = files.filter((file) => file.path.startsWith("ios/"));
  const androidFiles = files.filter((file) => file.path.startsWith("hosts/android/"));
  return {
    schema: 1,
    format: "blood-mobile-release-manifest",
    project: "blood-mobile",
    version,
    artifacts: [
      { name: "blood-mobile-source", platform: "common", files },
      { name: "blood-mobile-ios-host", platform: "ios", files: iosFiles },
      { name: "blood-mobile-android-host", platform: "android", files: androidFiles },
    ],
  };
}

export async function writeReleaseManifest(path: string, manifest: ReleaseManifest): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

export async function validateIosHost(root: string): Promise<HostContractValidation> {
  const errors: string[] = [];
  const requiredFiles = ["ios/BloodViewController.h", "ios/BloodViewController.m", "ios/build.sh", "ios/host.xcconfig"];
  for (const path of requiredFiles) {
    if (!await Bun.file(join(root, path)).exists()) errors.push(`missing iOS host input ${path}`);
  }
  if (errors.length > 0) return { ok: false, errors };

  const [source, build, config, mobileText] = await Promise.all([
    Bun.file(join(root, "ios/BloodViewController.m")).text(),
    Bun.file(join(root, "ios/build.sh")).text(),
    Bun.file(join(root, "ios/host.xcconfig")).text(),
    Bun.file(join(root, "blood.mobile.toml")).text(),
  ]);
  const sourceRequirements = ["#import \"ui_abi.h\"", "ui_metal_create", "ui_metal_render_frame", "blood_ui_present_frame"];
  for (const requirement of sourceRequirements) {
    if (!source.includes(requirement)) errors.push(`iOS host source is missing ${requirement}`);
  }
  for (const requirement of ["ios/surface.blood", "mac/metal_mac.m"]) {
    if (!build.includes(requirement)) errors.push(`iOS build does not pin ${requirement}`);
  }
  const xcconfig = parseXcconfig(config);
  const mobile = parseMobileManifest(mobileText);
  if (xcconfig["IPHONEOS_DEPLOYMENT_TARGET"] !== mobile.targets.ios.minimumOs) {
    errors.push(
      `iOS host deployment target (${xcconfig["IPHONEOS_DEPLOYMENT_TARGET"] ?? "missing"}) does not match blood.mobile.toml minimum_os (${mobile.targets.ios.minimumOs})`,
    );
  }
  return { ok: errors.length === 0, errors };
}
