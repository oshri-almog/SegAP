/*
 * The licences of what the built page contains: most ask that their text goes along with every copy. `npm run build` writes
 * them to licences.json, which openwrt/segapd/build-pi.sh puts into the package, and fails for a package without a known licence.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Plugin } from "vite";

/** One npm package of which the page contains at least a line. */
export interface Bundled {
  name: string;
  version: string;
  licence: string;
  text: string;
}

/** Licences whose only condition for a copy is that their text goes along. Another one has to be read before it is added. */
export const KNOWN = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "0BSD"]);

/**
 * Functions that a package took over from elsewhere, with a note "License: <address>" above them: by the beginning of that
 * address. Another note of that kind ends the build, until somebody has read what it points to.
 */
const PIECES: [string, Bundled][] = [
  [
    "https://github.com/adobe/react-spectrum/",
    {
      name: "@react-aria/utils (one function, changed, within @floating-ui/react)",
      version: "",
      licence: "Apache-2.0",
      text: `Copyright 2022 Adobe. All rights reserved.
This file is licensed to you under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License. You may obtain a copy
of the License at http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software distributed under
the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
OF ANY KIND, either express or implied. See the License for the specific language
governing permissions and limitations under the License.

Its NOTICE.txt: this codebase contains a portion of code from react, MIT License,
Copyright (c) Facebook, Inc. and its affiliates. (The MIT licence is above, with react.)`,
    },
  ],
];

/** The pieces of others that a file names. */
export function piecesIn(file: string, code: string): Bundled[] {
  return [...code.matchAll(/\blicen[cs]e:\s*(https?:\S+)/gi)].map(([, address]) => {
    const piece = PIECES.find(([start]) => address!.startsWith(start));
    if (!piece) throw new Error(`${file} has a piece of somebody else, see ${address}: read its licence and add it to PIECES in bundle/licences.ts`);
    return piece[1];
  });
}

/** Code that Vite and its bundler add by themselves: virtual modules, which have no file. */
const HELPERS: [RegExp, string][] = [
  [/^\0?vite\//, "vite"],
  [/^\0?rolldown\//, "rolldown"],
];

/** The folder of the npm package that a file belongs to; null for a file of this repository. */
export function packageDir(file: string): string | null {
  const path = file.replace(/\\/g, "/");
  const at = path.lastIndexOf("/node_modules/");
  if (at < 0) return null;
  const parts = path.slice(at + "/node_modules/".length).split("/");
  return path.slice(0, at) + "/node_modules/" + parts.slice(0, parts[0]!.startsWith("@") ? 2 : 1).join("/");
}

/** The licence of the package in a folder. It throws when there is none that is known, or no text. */
export function licenceOf(dir: string): Bundled {
  const p = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; version: string; license?: unknown };
  const licence = typeof p.license === "string" ? p.license : "";
  if (!KNOWN.has(licence)) throw new Error(`${p.name} ${p.version}: its licence "${licence}" is not one that bundle/licences.ts knows`);
  const file = readdirSync(dir).filter((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f)).sort()[0];
  // Vite's file goes on with the licences of what its own programs contain: nothing of that gets into a page
  const text = file ? readFileSync(join(dir, file), "utf8").replace(/\r/g, "").split(/^# Licenses of bundled dependencies/m)[0]!.trim() : "";
  if (!/copyright/i.test(text)) throw new Error(`${p.name} ${p.version}: no licence text with a copyright line in ${dir}`);
  return { name: p.name, version: p.version, licence, text };
}

/** The packages behind the modules of a bundle. [helper]: the folder of a package by its name. */
export function bundled(ids: Iterable<string>, helper: (name: string) => string): Bundled[] {
  const dirs = new Set<string>();
  const pieces: Bundled[] = [];
  for (const id of ids) {
    const file = id.replace(/^\0/, "").replace(/\?.*$/, "");
    const dir = packageDir(file);
    if (dir) {
      dirs.add(dir);
      pieces.push(...piecesIn(file, readFileSync(file, "utf8")));
    }
    else if (!existsSync(file)) {
      const name = HELPERS.find(([re]) => re.test(id))?.[1];
      if (!name) throw new Error(`where does the module "${id.replace("\0", "\\0")}" come from? See HELPERS in bundle/licences.ts`);
      dirs.add(helper(name));
    }
  }
  const all = [...[...dirs].map(licenceOf), ...pieces].map((b) => [`${b.name} ${b.version}`, b] as const);
  return [...new Map(all).entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, b]) => b);
}

/** Writes [file]: the licences, and the SHA-256 of the index.html they belong to. */
export function licences(file: string): Plugin {
  let root = "";
  return {
    name: "segap-licences",
    apply: "build",
    enforce: "post",
    configResolved(c) {
      root = c.root;
    },
    writeBundle(_, bundle) {
      const ids = new Set<string>();
      let index = "";
      for (const part of Object.values(bundle)) {
        if (part.type === "asset") {
          if (part.fileName === "index.html") index = createHash("sha256").update(part.source).digest("hex");
          continue;
        }
        // what was left out as unused isn't in the page
        for (const [id, m] of Object.entries(part.modules)) if (m.renderedLength > 0) ids.add(id);
      }
      // style sheets leave no JavaScript behind
      for (const id of this.getModuleIds()) if (/\.css($|\?)/.test(id)) ids.add(id);
      const find = (name: string): string => {
        for (let dir = root; ; dir = dirname(dir)) {
          const at = join(dir, "node_modules", name);
          if (existsSync(join(at, "package.json"))) return at;
          if (dir === dirname(dir)) throw new Error(`${name} is not installed`);
        }
      };
      const packages = bundled(ids, find);
      if (index === "" || packages.length === 0) throw new Error("the page has no index.html or no packages: bundle/licences.ts doesn't understand this bundle");
      writeFileSync(file, JSON.stringify({ index, packages }, null, 1) + "\n");
    },
  };
}
