/*
 * HaLowRouter signed management, api 1 (the HaLowRouter repository's docs/MGMT.md, reference implementation
 * firmware/tools/mgmt_ref.py): the canonical request string, request and reply signatures, key ids, X25519 pairing
 * and AES-256-GCM secret fields.
 *
 * Node only (node:crypto). Imported as "@segap/shared/mgmt" by the server and by the agent simulator (its simulated
 * units verify what the server signs), never by the web UI, which imports "@segap/shared" only.
 *
 * Every function here reproduces the shared vectors (firmware/tests/mgmt_vectors.json, copied to
 * api/test/fixtures/mgmt_vectors.json) byte for byte: api/test/mgmt.vectors.test.ts. Do not change the wire format
 * here: change MGMT.md and the vectors first.
 */
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const MGMT_API = 1;
export const NONCE_RE = /^[0-9a-f]{24}$/;
export const KID_RE = /^[0-9a-f]{16}$/;
export const HEX64_RE = /^[0-9a-f]{64}$/;
/** A factory MAC as the protocol writes it: 12 upper-case hex digits, no separators. */
export const FM_RE = /^[0-9A-F]{12}$/;
/** A signable path: the request path without the query, exactly as sent. */
export const PATH_RE = /^\/[A-Za-z0-9/_.-]*$/;
/** A challenge for GET /api/mgmt?c=: 16-64 hex digits. */
export const CHALLENGE_RE = /^[0-9a-f]{16,64}$/;

/**
 * The secret fields a signed POST to /api/config or /api/config/check may carry as `{"enc": …}` (MGMT.md §7), by
 * dotted path. The path is also the AAD.
 */
export const MGMT_SECRET_PATHS = ["sys.admin_pass", "halow.pass", "wifi.ap_pass", "wifi.sta_pass", "lora.link.key"] as const;
export type MgmtSecretPath = (typeof MGMT_SECRET_PATHS)[number];

/** Request headers and the reply headers the relaying agents pass through (MGMT.md §11). */
export const HDR_AUTH = "X-HLR-Auth";
export const HDR_NEXT = "X-HLR-Next";
export const HDR_RSIG = "X-HLR-RSig";

const utf8 = (s: string) => Buffer.from(s, "utf8");

export const sha256Hex = (b: Buffer | string): string => createHash("sha256").update(typeof b === "string" ? utf8(b) : b).digest("hex");
export const hmac = (key: Buffer, msg: Buffer | string): Buffer => createHmac("sha256", key).update(typeof msg === "string" ? utf8(msg) : msg).digest();
export const hmacHex = (key: Buffer, msg: Buffer | string): string => hmac(key, msg).toString("hex");

/** Compares two lowercase hex strings in constant time (false when their lengths differ or either is not hex). */
export function hexEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || !/^[0-9a-f]*$/.test(a) || !/^[0-9a-f]*$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/** Key id: the first 8 bytes of SHA-256("HLR1 kid" || key), as 16 lowercase hex digits. */
export function kidOf(key: Buffer): string {
  return createHash("sha256").update(Buffer.concat([utf8("HLR1 kid"), key])).digest("hex").slice(0, 16);
}

/** "28:5E:A1:00:DD:EC" (any separators, any case) → "285EA100DDEC"; null when it is not a MAC. */
export function fmOf(mac: string | null | undefined): string | null {
  if (!mac) return null;
  const hex = mac.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  return hex.length === 12 && !/^0+$/.test(hex) ? hex : null;
}

/** One query argument, decoded: [key, value]. */
export type MgmtArg = [string, string];

/** Why [args] cannot be signed (duplicate, empty or "plain" key), or null. */
export function argsProblem(args: readonly MgmtArg[]): string | null {
  const keys = args.map(([k]) => k);
  if (keys.some((k) => k === "")) return "empty argument name";
  if (keys.includes("plain")) return "an argument named plain";
  if (new Set(keys).size !== keys.length) return "duplicate argument";
  return null;
}

/** Field 4: each argument as "<len>:<key><len>:<value>", lengths in UTF-8 bytes of the decoded strings. */
export function canonArgs(args: readonly MgmtArg[]): string {
  return args.map(([k, v]) => `${Buffer.byteLength(k, "utf8")}:${k}${Buffer.byteLength(v, "utf8")}:${v}`).join("");
}

export interface MgmtRequest {
  method: string;
  /** Without the query, exactly as sent. */
  path: string;
  /** The query arguments in the order sent. */
  args: readonly MgmtArg[];
  /** The Content-Type header verbatim, "" when absent. */
  contentType: string;
  body: Buffer | string;
  nonce: string;
  /** The unit's factory MAC (FM_RE). */
  fm: string;
  /**
   * A signed upload (MGMT.md §12, `POST /api/ota?size=&sha256=`): the image's SHA-256 (the `sha256` argument). Fields 5-7
   * are then fixed: content type [UPLOAD_CONTENT_TYPE] (the header's value before any `;`: the boundary is not signed),
   * length `0`, body hash = this; `contentType` and `body` are not used.
   */
  uploadSha256?: string;
}

/** Field 5 of a signed upload's canonical request (MGMT.md §12). */
export const UPLOAD_CONTENT_TYPE = "multipart/form-data";

/** The bytes a request signature covers (MGMT.md §3): ten fields joined by "\n". Throws on what cannot be signed. */
export function canonical(r: MgmtRequest & { kid: string }): Buffer {
  if (!PATH_RE.test(r.path)) throw new Error("path not signable");
  if (!NONCE_RE.test(r.nonce) || !FM_RE.test(r.fm) || !KID_RE.test(r.kid)) throw new Error("bad nonce, fm or kid");
  const problem = argsProblem(r.args);
  if (problem) throw new Error(problem);
  let fields: [string, string, string];
  if (r.uploadSha256 !== undefined) {
    if (!HEX64_RE.test(r.uploadSha256)) throw new Error("an upload's SHA-256 is 64 lowercase hex digits");
    fields = [UPLOAD_CONTENT_TYPE, "0", r.uploadSha256];
  } else {
    const body = typeof r.body === "string" ? utf8(r.body) : r.body;
    fields = [r.contentType ?? "", String(body.length), sha256Hex(body)];
  }
  return utf8(["HLR1", r.method.toUpperCase(), r.path, canonArgs(r.args), ...fields, r.nonce, r.fm, r.kid].join("\n"));
}

/** The X-HLR-Auth header value for [r] under [key]. */
export function signRequest(key: Buffer, r: MgmtRequest): string {
  const kid = kidOf(key);
  return `v1 kid=${kid} nonce=${r.nonce} sig=${hmacHex(key, canonical({ ...r, kid }))}`;
}

export function parseAuth(value: string | null | undefined): { kid: string; nonce: string; sig: string } | null {
  const m = /^v1 kid=([0-9a-f]{16}) nonce=([0-9a-f]{24}) sig=([0-9a-f]{64})$/.exec(value ?? "");
  return m ? { kid: m[1]!, nonce: m[2]!, sig: m[3]! } : null;
}

/** Whether [auth] is a valid signature of [r] under [key] (a unit's check, after its own nonce check). */
export function verifyRequest(key: Buffer, auth: string, r: Omit<MgmtRequest, "nonce">): boolean {
  const a = parseAuth(auth);
  if (!a || a.kid !== kidOf(key)) return false;
  let c: Buffer;
  try {
    c = canonical({ ...r, nonce: a.nonce, kid: a.kid });
  } catch {
    return false;
  }
  return hexEqual(hmacHex(key, c), a.sig);
}

/** X-HLR-RSig on every reply to a validly signed request, errors included (MGMT.md §5). */
export function replySig(key: Buffer, nonce: string, status: number, next: string, body: Buffer | string): string {
  return hmacHex(key, `HLR1R\n${nonce}\n${status}\n${next}\n${sha256Hex(body)}`);
}

/** X-HLR-RSig on GET /api/mgmt?c=<challenge> while the unit is paired (MGMT.md §4). */
export function mgmtSig(key: Buffer, challenge: string, body: Buffer | string): string {
  return hmacHex(key, `HLR1M\n${challenge}\n${sha256Hex(body)}`);
}

/* ---------------------------------------------------------------- pairing (X25519, MGMT.md §6) */

const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");

const privKey = (raw: Buffer) => createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: "der", type: "pkcs8" });
const pubKey = (raw: Buffer) => createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: "der", type: "spki" });

/** The X25519 public key of the raw 32-byte private key [priv]. */
export function x25519Pub(priv: Buffer): Buffer {
  if (priv.length !== 32) throw new Error("an X25519 private key has 32 bytes");
  const der = createPublicKey(privKey(priv)).export({ format: "der", type: "spki" });
  return Buffer.from(der.subarray(der.length - 32));
}

/** A new X25519 key pair, raw 32-byte keys. */
export function x25519Keypair(): { priv: Buffer; pub: Buffer } {
  const priv = randomBytes(32);
  return { priv, pub: x25519Pub(priv) };
}

export function x25519Shared(priv: Buffer, peerPub: Buffer): Buffer {
  if (peerPub.length !== 32) throw new Error("an X25519 public key has 32 bytes");
  return diffieHellman({ privateKey: privKey(priv), publicKey: pubKey(peerPub) });
}

/** The management key both ends derive after the exchange. */
export function pairKey(shared: Buffer, serverPubHex: string, unitPubHex: string, fm: string): Buffer {
  return hmac(shared, `HLR1 pair\n${serverPubHex}\n${unitPubHex}\n${fm}`);
}

/** "proof" in the pairing answer: the unit holds the new key. */
export function pairProof(key: Buffer, serverPubHex: string, unitPubHex: string, fm: string): string {
  return hmacHex(key, `HLR1P\n${serverPubHex}\n${unitPubHex}\n${fm}`);
}

/**
 * The server's side of a pairing answer `{ok, pub, kid, fm, proof}` to `{pub: <serverPub hex>}`: the key, once the
 * proof and the kid check out; else an error saying what did not. [expectFm]: the unit's factory MAC as the server
 * knows it (null: not known yet, the answer's is taken).
 */
export function completePairing(serverPriv: Buffer, answer: unknown, expectFm: string | null): { key: Buffer; kid: string; fm: string; unitPub: string } {
  const a = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>;
  const unitPub = typeof a["pub"] === "string" ? a["pub"] : "";
  const fm = typeof a["fm"] === "string" ? a["fm"] : "";
  if (a["ok"] !== true) throw new Error(typeof a["error"] === "string" ? `the unit refused: ${a["error"]}` : "the unit did not pair");
  if (!HEX64_RE.test(unitPub)) throw new Error("the unit's answer has no public key");
  if (!FM_RE.test(fm)) throw new Error("the unit's answer has no factory MAC");
  if (expectFm && fm !== expectFm) throw new Error(`the unit that answered is ${fm}, not ${expectFm}`);
  const serverPub = x25519Pub(serverPriv).toString("hex");
  const key = pairKey(x25519Shared(serverPriv, Buffer.from(unitPub, "hex")), serverPub, unitPub, fm);
  if (!hexEqual(typeof a["proof"] === "string" ? a["proof"] : "", pairProof(key, serverPub, unitPub, fm))) throw new Error("the pairing proof does not check out");
  const kid = kidOf(key);
  if (a["kid"] !== kid) throw new Error("the key id in the unit's answer does not match the key");
  return { key, kid, fm, unitPub };
}

/* ---------------------------------------------------------------- secret fields (AES-256-GCM, MGMT.md §7) */

export const encKey = (key: Buffer): Buffer => hmac(key, "HLR1 enc");

/** `{"enc": base64(iv12 || ciphertext || tag16)}` with the dotted [path] as the AAD; [iv] random unless given (tests). */
export function encField(key: Buffer, path: string, plaintext: string, iv: Buffer = randomBytes(12)): { enc: string } {
  if (iv.length !== 12) throw new Error("the IV has 12 bytes");
  const c = createCipheriv("aes-256-gcm", encKey(key), iv);
  c.setAAD(utf8(path));
  const ct = Buffer.concat([c.update(utf8(plaintext)), c.final()]);
  return { enc: Buffer.concat([iv, ct, c.getAuthTag()]).toString("base64") };
}

export function decField(key: Buffer, path: string, value: unknown): string {
  const enc = value && typeof value === "object" ? (value as Record<string, unknown>)["enc"] : undefined;
  if (typeof enc !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(enc)) throw new Error("not an encrypted field");
  const raw = Buffer.from(enc, "base64");
  if (raw.length < 28) throw new Error("short");
  const d = createDecipheriv("aes-256-gcm", encKey(key), raw.subarray(0, 12));
  d.setAAD(utf8(path));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8");
}

/** 12 random bytes as 24 lowercase hex digits (a nonce, as a unit issues them). */
export const newNonce = (): string => randomBytes(12).toString("hex");
/** A challenge for GET /api/mgmt?c=. */
export const newChallenge = (): string => randomBytes(16).toString("hex");
