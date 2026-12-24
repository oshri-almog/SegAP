/*
 * The SegAP block in the tailnet policy file (HuJSON: JSON with comments and trailing commas). The block is a run
 * of grants between two comment lines inside the top-level "grants" array; everything outside it is left byte for
 * byte as it is (ACCESS-POLICY.md "The tailnet policy file").
 */
import type { TailscaleGrant } from "./compile.js";

export const MARK_BEGIN = "// >>> SegAP access policy";
export const MARK_END = "// <<< SegAP access policy";

interface Tok {
  kind: "str" | "punct" | "other";
  start: number;
  end: number;
  text: string;
}

/** The tokens of a HuJSON text, comments and whitespace left out. Throws on an unterminated string or comment. */
function tokens(text: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text.charAt(i);
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i += 1;
    } else if (c === "/" && text.charAt(i + 1) === "/") {
      const e = text.indexOf("\n", i);
      i = e < 0 ? n : e + 1;
    } else if (c === "/" && text.charAt(i + 1) === "*") {
      const e = text.indexOf("*/", i + 2);
      if (e < 0) throw new Error("an unterminated /* comment");
      i = e + 2;
    } else if (c === '"') {
      let j = i + 1;
      while (j < n && text.charAt(j) !== '"') j += text.charAt(j) === "\\" ? 2 : 1;
      if (j >= n) throw new Error("an unterminated string");
      out.push({ kind: "str", start: i, end: j + 1, text: text.slice(i, j + 1) });
      i = j + 1;
    } else if ("{}[]:,".includes(c)) {
      out.push({ kind: "punct", start: i, end: i + 1, text: c });
      i += 1;
    } else {
      let j = i;
      while (j < n && !" \t\r\n{}[]:,\"/".includes(text.charAt(j))) j += 1;
      if (j === i) j = i + 1;
      out.push({ kind: "other", start: i, end: j, text: text.slice(i, j) });
      i = j;
    }
  }
  return out;
}

export interface Located {
  /** The top-level object's "{". */
  objOpen: number;
  /** The "grants" array's "[" and "]" (null when there is no top-level "grants"). */
  grants: { open: number; close: number } | null;
}

/** Finds the top-level object and its "grants" array. Throws when the text isn't a HuJSON object. */
export function locate(text: string): Located {
  const t = tokens(text);
  const first = t[0];
  if (!first || first.text !== "{") throw new Error("the policy file isn't a JSON object");
  let depth = 0;
  let grants: Located["grants"] = null;
  for (let i = 0; i < t.length; i++) {
    const k = t[i]!;
    if (k.kind === "punct" && (k.text === "{" || k.text === "[")) {
      depth += 1;
      continue;
    }
    if (k.kind === "punct" && (k.text === "}" || k.text === "]")) {
      depth -= 1;
      if (depth < 0) throw new Error("unbalanced brackets in the policy file");
      continue;
    }
    if (depth === 1 && k.kind === "str" && t[i + 1]?.text === ":" && JSON.parse(k.text) === "grants") {
      const open = t[i + 2];
      if (!open || open.text !== "[") throw new Error('"grants" in the policy file isn\'t a list');
      let d = 0;
      for (let j = i + 2; j < t.length; j++) {
        const tj = t[j]!;
        if (tj.text === "[" || tj.text === "{") d += 1;
        else if (tj.text === "]" || tj.text === "}") {
          d -= 1;
          if (d === 0) {
            grants = { open: open.start, close: tj.start };
            break;
          }
        }
      }
      if (!grants) throw new Error('"grants" in the policy file isn\'t closed');
    }
  }
  if (depth !== 0) throw new Error("unbalanced brackets in the policy file");
  return { objOpen: first.start, grants };
}

/** The SegAP block now in [text] (from the start of its first line to the end of its last), or null. */
export function findBlock(text: string): { start: number; end: number; text: string } | null {
  const b = text.indexOf(MARK_BEGIN);
  if (b < 0) return null;
  const e = text.indexOf(MARK_END, b);
  if (e < 0) return null;
  const start = text.lastIndexOf("\n", b) + 1;
  const nl = text.indexOf("\n", e);
  const end = nl < 0 ? text.length : nl;
  return { start, end, text: text.slice(start, end) };
}

function oneLine(s: string): string {
  return s.replace(/[\r\n\u2028\u2029]+/g, " ").slice(0, 120);
}

/** The block's lines for [grants], each line starting with [indent]. */
export function renderBlock(grants: TailscaleGrant[], rev: number, indent: string): string {
  const lines = [`${indent}${MARK_BEGIN} rev ${rev} (managed by the SegAP server: changes here are replaced)`];
  for (const g of grants) {
    lines.push(`${indent}${JSON.stringify({ src: g.src, dst: g.dst, ip: g.ip })}, // ${oneLine(g.rule)}`);
  }
  if (grants.length === 0) lines.push(`${indent}// (no grants)`);
  lines.push(`${indent}${MARK_END}`);
  return lines.join("\n");
}

function lineIndent(text: string, at: number): string {
  const s = text.lastIndexOf("\n", at - 1) + 1;
  return /^[ \t]*/.exec(text.slice(s))![0];
}

function indentUnit(text: string): string {
  const m = /\n([ \t]+)\S/.exec(text);
  const lead = m?.[1];
  return lead ? (lead.startsWith("\t") ? "\t" : lead.length >= 4 ? "    " : lead) : "\t";
}

/**
 * [text] with its SegAP block replaced by [block] (lines without indentation; they get the block's indentation):
 * the existing block's place, else the start of the "grants" list, else a new "grants" list at the top of the
 * object. Everything else stays as it was.
 */
export function spliceBlock(text: string, block: (indent: string) => string): string {
  const loc = locate(text);
  const cur = findBlock(text);
  if (cur) {
    if (!loc.grants || cur.start < loc.grants.open || cur.end > loc.grants.close) {
      throw new Error("the SegAP block in the policy file isn't inside its top-level \"grants\" list: remove its marker lines first");
    }
    const indent = /^[ \t]*/.exec(cur.text)![0];
    return text.slice(0, cur.start) + block(indent) + text.slice(cur.end);
  }
  const unit = indentUnit(text);
  if (loc.grants) {
    const outer = lineIndent(text, loc.grants.open);
    const rest = text.slice(loc.grants.open + 1);
    // The block ends with a // comment: what follows "[" must start on a line of its own.
    const sep = /^[ \t]*\r?\n/.test(rest) ? "" : `\n${outer}`;
    return `${text.slice(0, loc.grants.open + 1)}\n${block(outer + unit)}${sep}${rest.replace(/^[ \t]+(?=\S)/, (m) => (sep ? "" : m))}`;
  }
  const at = loc.objOpen + 1;
  return `${text.slice(0, at)}\n${unit}"grants": [\n${block(unit + unit)}\n${unit}],${text.slice(at)}`;
}

/** [text] with the block restored from an earlier version of it ([saved]: a findBlock text, marker lines included). */
export function restoreBlock(text: string, saved: string): string {
  const lines = saved.split("\n").map((l) => l.replace(/^[ \t]*/, ""));
  return spliceBlock(text, (indent) => lines.map((l) => indent + l).join("\n"));
}

/** HuJSON to JSON (comments and trailing commas removed), for checking a text before it is sent. */
export function hujsonToJson(text: string): string {
  const t = tokens(text);
  const keep: string[] = [];
  for (let i = 0; i < t.length; i++) {
    const k = t[i]!;
    if (k.text === "," && (t[i + 1]?.text === "]" || t[i + 1]?.text === "}")) continue;
    keep.push(k.text);
  }
  return keep.join("");
}

/** [text] without its SegAP block (marker lines included); unchanged when there is none. */
export function removeBlock(text: string): string {
  const cur = findBlock(text);
  if (!cur) return text;
  const end = text.charAt(cur.end) === "\n" ? cur.end + 1 : cur.end;
  return text.slice(0, cur.start) + text.slice(end);
}

/** The policy file's top-level "groups" (group:name → members), or {} when it has none or can't be read. */
export function policyGroups(text: string): Record<string, string[]> {
  try {
    const j = JSON.parse(hujsonToJson(text)) as { groups?: unknown };
    const out: Record<string, string[]> = {};
    if (j.groups && typeof j.groups === "object" && !Array.isArray(j.groups)) {
      for (const [k, v] of Object.entries(j.groups as Record<string, unknown>)) {
        if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string");
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** The tags the policy file names (tagOwners), for the target picker. */
export function policyTags(text: string): string[] {
  try {
    const j = JSON.parse(hujsonToJson(text)) as { tagOwners?: unknown };
    return j.tagOwners && typeof j.tagOwners === "object" ? Object.keys(j.tagOwners as object).filter((k) => k.startsWith("tag:")) : [];
  } catch {
    return [];
  }
}
