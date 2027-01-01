/*
 * Secrets at rest (AES-256-GCM, "v1:<keyId>:<iv>:<tag>:<ciphertext>" in base64url), random tokens and their
 * hashes, and the secret fields of SegAP and HaLowRouter configs.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ESP32_SECRET_PATHS, SECRET_MASK } from "@segap/shared";

export interface KeyRing {
  current: { id: string; key: Buffer };
  old: { id: string; key: Buffer }[];
}

const b64u = (b: Buffer) => b.toString("base64url");
const unb64u = (s: string) => Buffer.from(s, "base64url");

export function encrypt(ring: KeyRing, plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", ring.current.key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:${ring.current.id}:${b64u(iv)}:${b64u(c.getAuthTag())}:${b64u(ct)}`;
}

export function decrypt(ring: KeyRing, value: string): string {
  const parts = value.split(":");
  if (parts.length !== 5 || parts[0] !== "v1") throw new Error("not an encrypted value");
  const [, id, iv, tag, ct] = parts as [string, string, string, string, string];
  const k = [ring.current, ...ring.old].find((x) => x.id === id);
  if (!k) throw new Error(`no key ${id} to decrypt with (MGMT_SECRET_KEYS_OLD?)`);
  const d = createDecipheriv("aes-256-gcm", k.key, unb64u(iv));
  d.setAuthTag(unb64u(tag));
  return Buffer.concat([d.update(unb64u(ct)), d.final()]).toString("utf8");
}

/** A random token for a device or a session (32 bytes, base64url, 43 chars). */
export const newToken = () => b64u(randomBytes(32));
export const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();
export const sha256hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

export function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/* ---------------------------------------------------------------- enrollment codes */

// Crockford base32 without I, L, O, U: easy to read aloud and type
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** "K7Q2-M9XD-4H": 10 characters, 50 bits. */
export function newEnrollmentCode(): string {
  const bytes = randomBytes(10);
  let s = "";
  for (const b of bytes) s += CODE_ALPHABET[b & 31];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

/** What is hashed: upper case, no spaces or dashes; confusable letters mapped like Crockford. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}

/* ---------------------------------------------------------------- secrets inside configs */

/** A path step: an object key, or "*" for every element of an array. */
export type SecretPath = string[];

/**
 * SegAP config.json: the networks' Wi-Fi passwords, and an ESP32 device's for the networks it joins and for its boards'
 * HaLow. Those the device keeps to itself: it sends the mask, and takes it back as "the one I have".
 */
export const SEGAP_SECRET_PATHS: SecretPath[] = [["groups", "*", "password"], ...ESP32_SECRET_PATHS];
const KEPT_BY_DEVICE = new RegExp(`^(${ESP32_SECRET_PATHS.map((p) => p.map((x) => (x === "*" ? "\\d+" : x)).join("\\.")).join("|")})$`);

/**
 * HaLowRouter config: admin, HaLow, Wi-Fi AP / client passwords and the LoRa link key (`lora.link.key`, which
 * signs the link packets, remote commands included; `lora.key` in early firmware).
 */
export const NODE_SECRET_PATHS: SecretPath[] = [
  ["sys", "admin_pass"],
  ["halow", "pass"],
  ["wifi", "ap_pass"],
  ["wifi", "sta_pass"],
  ["lora", "link", "key"],
  ["lora", "key"],
];

export const ENC_KEY = "$enc";
type Json = unknown;

function mapAtPaths(value: Json, paths: SecretPath[], fn: (v: Json, path: string) => Json): Json {
  const clone = structuredClone(value);
  const walk = (node: Json, path: SecretPath, at: string[]): void => {
    if (node === null || typeof node !== "object") return;
    const [head, ...rest] = path;
    if (head === undefined) return;
    if (head === "*") {
      if (Array.isArray(node)) node.forEach((el, i) => (rest.length ? walk(el, rest, [...at, String(i)]) : undefined));
      return;
    }
    const obj = node as Record<string, Json>;
    if (!(head in obj)) return;
    if (rest.length === 0) obj[head] = fn(obj[head], [...at, head].join("."));
    else walk(obj[head], rest, [...at, head]);
  };
  for (const p of paths) walk(clone, p, []);
  return clone;
}

const isEnc = (v: Json): v is { [ENC_KEY]: string } =>
  !!v && typeof v === "object" && !Array.isArray(v) && typeof (v as Record<string, unknown>)[ENC_KEY] === "string";

/**
 * Secrets in clear → `{"$enc": "…"}`. Empty strings stay empty ("no password" is not a secret), and so does the mask of what
 * an ESP32 device keeps to itself: an older server, which doesn't know these places, hands a stored value back as it is.
 */
export function encryptSecrets(ring: KeyRing, config: Json, paths: SecretPath[]): Json {
  return mapAtPaths(config, paths, (v) => (typeof v === "string" && v !== "" && v !== SECRET_MASK ? { [ENC_KEY]: encrypt(ring, v) } : v));
}

export function decryptSecrets(ring: KeyRing, config: Json, paths: SecretPath[]): Json {
  return mapAtPaths(config, paths, (v) => (isEnc(v) ? decrypt(ring, v[ENC_KEY]) : v));
}

/** For the UI without `secrets=1`: every non-empty secret becomes [SECRET_MASK]. */
export function maskSecrets(config: Json, paths: SecretPath[]): Json {
  return mapAtPaths(config, paths, (v) => (isEnc(v) || (typeof v === "string" && v !== "") ? SECRET_MASK : v));
}

/**
 * A config from the UI where masked secrets mean "unchanged": each [SECRET_MASK] is replaced by the value at
 * the same place in [previous] (clear text). In lists the place is matched by the entry's id (its `ssid` without one: a
 * Wi-Fi network to join), not the array index, so reordering or deleting networks keeps each password with its network.
 * A mask without a stored value stays for what the device itself keeps (it answers when it has none either), else throws.
 */
export function unmaskSecrets(config: Json, previous: Json, paths: SecretPath[]): Json {
  const prevValue = (path: string): Json => {
    const steps = path.split(".");
    let node: Json = previous;
    const cur = config;
    let curNode: Json = cur;
    for (const s of steps) {
      if (node === null || typeof node !== "object") return undefined;
      if (Array.isArray(node) && Array.isArray(curNode)) {
        const el = curNode[Number(s)] as Record<string, unknown> | undefined;
        const key = el && typeof el === "object" ? ["id", "ssid"].find((k) => el[k] !== undefined) : undefined;
        const match = key ? node.find((x) => x && typeof x === "object" && (x as Record<string, unknown>)[key] === el![key]) : node[Number(s)];
        node = match;
        curNode = el;
      } else {
        node = (node as Record<string, Json>)[s];
        curNode = curNode && typeof curNode === "object" ? (curNode as Record<string, Json>)[s] : undefined;
      }
    }
    return node;
  };
  return mapAtPaths(config, paths, (v, path) => {
    if (v !== SECRET_MASK) return v;
    const p = prevValue(path);
    if (typeof p === "string") return p;
    if (KEPT_BY_DEVICE.test(path)) return v;
    throw Object.assign(new Error(`no stored value for the masked secret at ${path}`), { code: "invalid" });
  });
}

/**
 * SQL (over the jsonb column [col]) that is true when a row holds a secret of [paths] in clear: a non-empty
 * string where encryptSecrets would put `{"$enc": …}`. One "*" (array) step per path at most.
 */
export function clearSecretsSql(col: string, paths: SecretPath[]): string {
  const lit = (steps: string[]) => {
    for (const st of steps) if (!/^[A-Za-z0-9_]+$/.test(st)) throw new Error(`bad secret path step ${st}`);
    return `'{${steps.join(",")}}'`;
  };
  const isClear = (expr: string, steps: string[]) =>
    `(jsonb_typeof(${expr} #> ${lit(steps)}) = 'string' AND ${expr} #>> ${lit(steps)} <> '')`;
  return paths.map((p) => {
    const star = p.indexOf("*");
    if (star < 0) return isClear(col, p);
    const arr = `${col} #> ${lit(p.slice(0, star))}`;
    return `EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${arr}) = 'array' THEN ${arr} ELSE '[]'::jsonb END) e
                     WHERE ${isClear("e", p.slice(star + 1))})`;
  }).join(" OR ");
}

/* ---------------------------------------------------------------- revision ids */

/**
 * An opaque revision id for the API: HMAC-SHA256 of [material] under a key derived from the current
 * MGMT_SECRET_KEY, hex. A plain hash of a config would let anyone who sees it test guessed passwords offline
 * (the rest of the config is shown to viewers). After a key rotation the same content gets a new id.
 */
export function revisionId(ring: KeyRing, kind: "device" | "node", material: string): string {
  const key = createHmac("sha256", ring.current.key).update("segap revision ids v1").digest();
  return createHmac("sha256", key).update(`${kind}\n${material}`).digest("hex");
}

/** A HaLowRouter config's revision (secrets in clear in [config]): its own id, as the server makes it. */
export const nodeRevision = (ring: KeyRing, config: Json): string => revisionId(ring, "node", canonicalJson(config));

/** The API id of a phone's own revision (the app's SHA-256 of its config.json, which is never shown). */
export const deviceRevisionId = (ring: KeyRing, phoneRev: string): string => revisionId(ring, "device", phoneRev);

/** Canonical JSON (sorted keys) for hashing node configs. */
export function canonicalJson(v: Json): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, Json>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}
