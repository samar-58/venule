/**
 * What `[library]` in a library.toml says about the library itself. Venule's own modules in modules/ have the same file as
 * libraries from outside. What a library brings along, such as Maven libraries, is read in libraries.ts.
 */
import { join } from "node:path";
import { parseToml, type TomlScalar } from "./manifest.ts";
import { readText } from "./sys.ts";

export interface LibraryInfo {
  /** Small letters, digits and underscores. */
  readonly name: string;
  /** Venule's own modules have none: they come with the framework, in its version. */
  readonly version: string | null;
  /** The first part of the services it answers: `sound` for `sound.play` and `sound.stop`. */
  readonly services: readonly string[];
  /** Other modules or libraries it can't work without, by name. */
  readonly needs: readonly string[];
  readonly minimumVenule: string | null;
  readonly minimumIos: string | null;
  readonly minimumApi: number | null;
}

const NAME = /^[a-z][a-z0-9_]*$/;

/** Reads the text of a library.toml. `file` is what to call it when something in it is wrong. */
export function parseLibraryInfo(text: string, file: string): LibraryInfo {
  const fail = (message: string): never => { throw new Error(`${file}: ${message}`); };
  const settings = parseToml(text)["library"] ?? {};
  const names = (key: string): readonly string[] => {
    const value: TomlScalar | undefined = settings[key];
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && NAME.test(item))) {
      return fail(`${key} has to be a list of names of small letters, digits and underscores`);
    }
    return value as readonly string[];
  };
  const version = (key: string, pattern: RegExp, example: string): string | null => {
    const value = settings[key];
    if (value === undefined) return null;
    return typeof value === "string" && pattern.test(value) ? value : fail(`${key} should be like "${example}"`);
  };
  const { name, minimum_api: api } = settings;
  if (typeof name !== "string" || !NAME.test(name)) return fail("[library] needs a name of small letters, digits and underscores");
  if (api !== undefined && (typeof api !== "number" || !Number.isInteger(api) || api < 1)) return fail("minimum_api should be a whole number, such as 28");
  return {
    name,
    version: version("version", /./, "1.0.0"),
    services: names("services"),
    needs: names("needs"),
    minimumVenule: version("minimum_venule", /^\d+\.\d+\.\d+$/, "0.0.4"),
    minimumIos: version("minimum_ios", /^\d+(\.\d+)*$/, "17.4"),
    minimumApi: typeof api === "number" ? api : null,
  };
}

export const readLibraryInfo = async (folder: string, file = join(folder, "library.toml")): Promise<LibraryInfo> =>
  parseLibraryInfo(await readText(join(folder, "library.toml")), file);
