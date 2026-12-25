/** Makes a new app: its code, its settings, and nothing else. */
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { firstApp, type TemplateFile } from "./framework.ts";

export const PROJECT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;

export class InitError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "InitError";
  }
}

export interface InitOptions {
  readonly root: string;
  readonly output: string;
  readonly name?: string;
  /** The CLI's own version, noted in the app for `upgrade`. */
  readonly version: string;
}

export interface InitResult {
  readonly ok: true;
  readonly command: "init";
  readonly project: string;
  readonly path: string;
  readonly files: readonly string[];
}

function projectNameFromPath(path: string): string {
  const name = basename(path);
  // `basename("/")` is empty on POSIX. This also gives a useful validation
  // error instead of ever trying to create a project at the filesystem root.
  return name.length > 0 ? name : "";
}

function validateProjectName(name: string): void {
  if (!PROJECT_NAME_PATTERN.test(name)) {
    throw new InitError(
      "E_INIT_NAME",
      `Project name must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens (got ${JSON.stringify(name)})`,
    );
  }
}

const GITIGNORE = `.DS_Store
.env
.env.*
build/
.blood/
.idea/
.vscode/
node_modules/
*.keystore
*.jks
*.mobileprovision
`;

const settings = (name: string, version: string) => `[app]
name = "${name}"
version = "0.0.1"
# icon = "assets/icon.png"   # A square PNG, 1024 by 1024 or larger.

[venule]
version = "${version}"

# People are asked before an app may use the camera, know where they are and so on. Say why, in words for them.
# \`venule guide store\` lists the names.
[targets.ios.permissions]
# camera = "Take photos of your receipts."

[targets.ios]
build_number = 1

[targets.android]
version_code = 1
permissions = []
`;

/** The files of a new app called `name`. */
export async function newApp(root: string, name: string, version: string): Promise<TemplateFile[]> {
  return [
    { path: "src/main.blood", content: await firstApp(root) },
    { path: "venule.toml", content: settings(name, version) },
    { path: ".gitignore", content: GITIGNORE },
  ];
}

async function ensureTarget(target: string): Promise<boolean> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) throw new InitError("E_INIT_TARGET", `Refusing to initialize through a symlink: ${target}`);
    if (!info.isDirectory()) throw new InitError("E_INIT_TARGET", `Output path is not a directory: ${target}`);
    const entries = await readdir(target);
    if (entries.length > 0) throw new InitError("E_INIT_EXISTS", `Output directory is not empty: ${target}`);
    return false;
  } catch (error) {
    if (error instanceof InitError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(dirname(target), { recursive: true });
    await mkdir(target);
    return true;
  }
}

export async function scaffoldProject(options: InitOptions): Promise<InitResult> {
  const target = isAbsolute(options.output) ? resolve(options.output) : resolve(options.root, options.output);
  const name = options.name ?? projectNameFromPath(target);
  validateProjectName(name);
  if (target === "/") throw new InitError("E_INIT_TARGET", "Refusing to initialize the filesystem root");

  const files = await newApp(options.root, name, options.version);
  const createdTarget = await ensureTarget(target);
  const written: string[] = [];
  try {
    for (const file of files) {
      const path = join(target, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content, { encoding: "utf8", flag: "wx" });
      written.push(file.path);
    }
  } catch (error) {
    await Promise.all(written.map((path) => rm(join(target, path), { force: true })));
    if (createdTarget) await rm(target, { recursive: true, force: true });
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new InitError("E_INIT_EXISTS", `A scaffold file already exists in ${target}`);
    }
    throw error;
  }

  return { ok: true, command: "init", project: name, path: target, files: files.map((file) => file.path) };
}
