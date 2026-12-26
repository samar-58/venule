import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseLibraryInfo, readLibraryInfo } from "./library_info.ts";

test("a library says what it is, what it answers and what it needs", () => {
  expect(parseLibraryInfo(`
[library]
name = "transfers"
services = ["transfers"]
needs = ["background"]
minimum_venule = "0.0.4"
minimum_ios = "17.4"
minimum_api = 28
`, "library.toml")).toEqual({
    name: "transfers", version: null, services: ["transfers"], needs: ["background"], minimumVenule: "0.0.4", minimumIos: "17.4", minimumApi: 28,
  });
});

test("only the name has to be there", () => {
  expect(parseLibraryInfo('[library]\nname = "qr"\nversion = "1.0.0"\n', "library.toml")).toEqual({
    name: "qr", version: "1.0.0", services: [], needs: [], minimumVenule: null, minimumIos: null, minimumApi: null,
  });
});

test("what is written wrong is said with the file's name", () => {
  const read = (line: string) => () => parseLibraryInfo(`[library]\nname = "qr"\n${line}\n`, "qr/library.toml");
  expect(() => parseLibraryInfo("", "qr/library.toml")).toThrow("qr/library.toml: [library] needs a name");
  expect(read('services = "qr"')).toThrow("services has to be a list");
  expect(read('needs = ["Not A Name"]')).toThrow("needs has to be a list");
  expect(read('minimum_venule = "new"')).toThrow('minimum_venule should be like "0.0.4"');
  expect(read('minimum_api = "28"')).toThrow("minimum_api should be a whole number");
});

test("Venule's own libraries can be read", async () => {
  const folder = join(import.meta.dir, "../../../libraries");
  for (const name of await readdir(folder)) expect((await readLibraryInfo(join(folder, name))).name).toBe(name);
});
