/* The page's package list: each package once, and none without a licence that is known, or without its text. */
// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bundled, licenceOf, packageDir, piecesIn } from "./licences";

const root = mkdtempSync(join(tmpdir(), "licences-"));
const MIT = "MIT License\n\nCopyright (c) 2020 Somebody\n\nPermission is hereby granted";

/** A package in the made-up node_modules, with an empty module; the module's path. */
function put(name: string, licence: unknown, text: string | null, file = "LICENSE"): string {
  const dir = join(root, "node_modules", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", license: licence }));
  if (text !== null) writeFileSync(join(dir, file), text);
  writeFileSync(join(dir, "index.js"), "");
  return join(dir, "index.js");
}
const none = (name: string): string => {
  throw new Error(`no helper expected: ${name}`);
};
afterEach(() => rmSync(join(root, "node_modules"), { recursive: true, force: true }));

describe("the licences of the page's packages", () => {
  it("finds the package of a file", () => {
    expect(packageDir("C:\\x\\node_modules\\react\\index.js")).toBe("C:/x/node_modules/react");
    expect(packageDir("/x/node_modules/a/node_modules/@b/c/lib/d.js")).toBe("/x/node_modules/a/node_modules/@b/c");
    expect(packageDir("/x/pi-web/src/App.tsx")).toBeNull();
  });

  it("lists each package once, by name, with its text", () => {
    const b = put("b", "MIT", MIT);
    const a = put("@x/a", "0BSD", "Copyright (c) X.\r\nPermission", "LICENSE.txt");
    writeFileSync(join(root, "own.ts"), "");
    const list = bundled([b, a, `${b}?commonjs-module`, `\0${a}`, join(root, "own.ts")], none);
    expect(list.map((p) => `${p.name} ${p.version} ${p.licence}`)).toEqual(["@x/a 1.0.0 0BSD", "b 1.0.0 MIT"]);
    expect(list[0]!.text).toBe("Copyright (c) X.\nPermission");
  });

  it("knows who made the bundler's own pieces, and refuses a module of nobody", () => {
    put("vite", "MIT", `${MIT}\n\n# Licenses of bundled dependencies\nlots`, "LICENSE.md");
    const list = bundled(["\0vite/preload-helper.js"], (name) => join(root, "node_modules", name));
    expect(list).toEqual([{ name: "vite", version: "1.0.0", licence: "MIT", text: MIT }]);
    expect(() => bundled(["\0something-new"], none)).toThrow('"\\0something-new" come from?');
  });

  it("finds a function that a package took from elsewhere, and refuses one that nobody has read about", () => {
    const file = put("b", "MIT", MIT);
    writeFileSync(file, "// License: https://github.com/adobe/react-spectrum/blob/x/y.ts\nf();");
    expect(bundled([file], none).map((p) => p.licence)).toEqual(["Apache-2.0", "MIT"]);
    expect(piecesIn("a.js", "/* under the MIT license: see LICENSE */")).toEqual([]);
    expect(() => piecesIn("a.js", "// License: https://example.com/x")).toThrow("a.js has a piece of somebody else, see https://example.com/x");
  });

  it("refuses a licence it doesn't know, a missing one, and a package without the text", () => {
    for (const [licence, text] of [["GPL-3.0-only", MIT], [undefined, MIT], [{ type: "MIT" }, MIT], ["(MIT OR GPL-2.0)", MIT], ["MIT", null], ["MIT", "See our website."]] as const) {
      const file = put("bad", licence, text);
      expect(() => licenceOf(packageDir(file)!), JSON.stringify(licence)).toThrow("bad 1.0.0");
      rmSync(join(root, "node_modules"), { recursive: true });
    }
  });
});
