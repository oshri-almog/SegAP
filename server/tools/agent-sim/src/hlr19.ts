/*
 * A simulated HaLowRouter 1.9 unit's signed management (the HaLowRouter repository's docs/MGMT.md), for the agent
 * simulator: the open GET /api/mgmt, nonces (single use, 120 s, at most 4 outstanding, void after a restart), the
 * signature check in the unit's order (syntax → paired → kid → nonce → signature), signed replies with the next nonce,
 * X25519 pairing (LAN/USB with Basic, signed re-keying, the 30-minute parent window from the uplink side), unpairing,
 * AES-GCM secret fields, masked secrets with `*_set` flags, `rev` / `if_rev`, POST /api/config/check, commit-confirm
 * (a revert timer, confirm, revert, revert after 3 boots), and firmware installs that wait for their verify and roll
 * back without one. HaLowRouter 1.10 (MGMT.md §12): signed uploads of an image (POST /api/ota?size=&sha256=, fields 5-7
 * of the canonical request fixed; the length, hash and board tag checked before anything is switched).
 *
 * Unit timers (confirm_s, the firmware verify window) run `scaleMs` milliseconds per unit second, so tests can watch a
 * revert happen.
 */
import { createHash, randomBytes } from "node:crypto";
import { findImageTag, imageVersions } from "@segap/shared";
import {
  argsProblem, decField, kidOf, MGMT_SECRET_PATHS, mgmtSig, newNonce, NONCE_RE, pairKey, pairProof, parseAuth, replySig, verifyRequest,
  x25519Keypair, x25519Shared, CHALLENGE_RE, HDR_NEXT, HDR_RSIG, HEX64_RE, UPLOAD_CONTENT_TYPE, type MgmtArg,
} from "@segap/shared/mgmt";

type J = Record<string, unknown>;
const isObj = (v: unknown): v is J => !!v && typeof v === "object" && !Array.isArray(v);

const canonical = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  return `{${Object.keys(v as J).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as J)[k])}`).join(",")}}`;
};

/** The unit's id of a saved configuration: 16 hex digits that change whenever it changes. */

/** The newest stable release the simulated units see on the release channel. */
export const SIM_LATEST = "1.9.1";
export const unitRev = (cfg: J): string => createHash("sha256").update(canonical(cfg)).digest("hex").slice(0, 16);

const NONCE_TTL_MS = 120_000;
const MAX_NONCES = 4;
const PARENT_WINDOW_MS = 30 * 60_000;
/** Secrets masked in GET /api/config, with the name of their `*_set` flag (sys.admin_pass had none before 1.9 either). */
const MASKED: [string, string | null][] = [
  ["sys.admin_pass", null], ["halow.pass", "pass_set"], ["wifi.ap_pass", "ap_pass_set"], ["wifi.sta_pass", "sta_pass_set"], ["lora.link.key", "key_set"],
];

export interface HttpAnswer {
  status: number;
  contentType: string;
  body: string;
  headers?: Record<string, string>;
}

const json = (o: unknown, status = 200, headers?: Record<string, string>): HttpAnswer =>
  ({ status, contentType: "application/json", body: JSON.stringify(o), ...(headers ? { headers } : {}) });

function at(o: unknown, path: string): { parent: J; key: string } | null {
  const steps = path.split(".");
  let cur: unknown = o;
  for (const s of steps.slice(0, -1)) cur = isObj(cur) ? cur[s] : undefined;
  return isObj(cur) ? { parent: cur, key: steps[steps.length - 1]! } : null;
}

/** Merges [patch] onto [target] (objects key by key, anything else replaced): how a 1.9 unit takes a partial POST. */
function merge(target: J, patch: J): void {
  for (const [k, v] of Object.entries(patch)) {
    if (isObj(v) && isObj(target[k])) merge(target[k] as J, v);
    else target[k] = structuredClone(v);
  }
}

export interface PendingChange {
  rev: string;
  prevConfig: J;
  prevRev: string;
  /** When the timer runs out (ms), counted from the apply or from the restart it needed (Infinity: not started). */
  deadline: number;
  boots: number;
  live: boolean;
  /** Saved for the next restart (apply=0): the timer starts at that restart. */
  waitRestart: boolean;
  confirmS: number;
}

export interface MgmtUnitOptions {
  fm: string;
  board: string;
  fw: string;
  /** The board on the phone's USB (a LAN-like admin peer: Basic works, pairing with Basic works). */
  usb: boolean;
  /** Milliseconds per unit second for its timers. */
  scaleMs: number;
  /** How long a restart keeps it from answering (ms). */
  rebootMs: number;
}

/** What a signed upload brought (tests): its length and hash as sent and as signed, what the unit answered. */
export interface SimUpload {
  size: number;
  sha256: string;
  signedSize: number;
  signedSha256: string;
  status: number;
  version: string | null;
}

export class MgmtUnit {
  key: Buffer | null = null;
  private nonces: { nonce: string; at: number }[] = [];
  boot = randomBytes(4).toString("hex");
  bootAt = Date.now() - 3600_000;
  authFail = 0;
  lastOkAt = 0;
  parentPairEnabled = true;
  pending: PendingChange | null = null;
  /** The revision last confirmed: a confirm of it again answers 200 (MGMT.md §8). */
  lastConfirmedRev: string | null = null;
  /** HaLowRouter 1.10 tunnel (caps.mgmt.tunnel, MGMT.md §12): the one lease of its opener (the phone on its USB). */
  lease: { token: string; port: number; expiresAt: number; ttlS: number } | null = null;
  /** Leases handed out (tests). */
  leasesIssued = 0;
  /** Until when it does not answer (a restart). */
  downUntil = 0;
  fw: string;
  fwBefore: string | null = null;
  fwState = "idle";
  fwInstalling = "";
  fwDone = 0;
  fwTotal = 0;
  fwVerify: { until: number; needConfirm: boolean } | null = null;
  /** What became of the last image on trial (GET /api/fwup verify_note). */
  fwNote = "";
  /** The next download stops after this many bytes (tests: a poor link); null: downloads complete. */
  failDownloadAt: number | null = null;
  /** How long a release check (POST /api/fwup/check) keeps the updater `checking`, in ms (tests; 0: done at once). */
  checkMs = 0;
  fwError = "";
  /** Versions that fail their health check after the restart and roll back by themselves. */
  badFirmware = new Set<string>();
  /** Every signed request it admitted: method, path, args, body (tests). */
  admitted: { method: string; path: string; args: MgmtArg[]; body: string }[] = [];
  /** Every refusal of a signed request, by code (tests). */
  refused: string[] = [];
  private timers = new Set<NodeJS.Timeout>();
  /** Called at each restart (the simulator switches the running login then). */
  onReboot: () => void = () => {};
  /** Every signed upload of an image (tests). */
  uploads: SimUpload[] = [];
  /** Tests: a restart keeps the uptime counting (only the boot id tells the restart). */
  stickyUptime = false;

  constructor(public opts: MgmtUnitOptions) {
    this.fw = opts.fw;
  }

  get paired(): boolean {
    return !!this.key;
  }

  get kid(): string | null {
    return this.key ? kidOf(this.key) : null;
  }

  get down(): boolean {
    return Date.now() < this.downUntil;
  }

  uptimeS(now = Date.now()): number {
    return Math.max(0, Math.round((now - this.bootAt) / 1000));
  }

  close() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** POST /api/fwup/check: the updater asks the release channel, `checking` for [checkMs]. */
  checkRelease(): void {
    if (this.checkMs <= 0 || (this.fwState !== "idle" && this.fwState !== "error")) return;
    this.fwState = "checking";
    this.later(this.checkMs, () => {
      if (this.fwState === "checking") this.fwState = "idle";
    });
  }

  private later(ms: number, fn: () => void) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, Math.max(0, ms));
    this.timers.add(t);
  }

  /* ---------------------------------------------------------------- nonces */

  issueNonce(): string {
    const nonce = newNonce();
    this.nonces.push({ nonce, at: Date.now() });
    while (this.nonces.length > MAX_NONCES) this.nonces.shift();
    return nonce;
  }

  /** Takes [nonce] if it is outstanding and fresh; it is used up whatever the outcome. */
  private consume(nonce: string): boolean {
    const i = this.nonces.findIndex((x) => x.nonce === nonce);
    if (i < 0) return false;
    const [n] = this.nonces.splice(i, 1);
    return Date.now() - n!.at < NONCE_TTL_MS;
  }

  /** A restart: a new boot id, nonces gone, not answering for a while; a pending change counts the boot. */
  reboot(downMs = this.opts.rebootMs) {
    this.downUntil = Date.now() + downMs;
    if (!this.stickyUptime) this.bootAt = this.downUntil;
    this.boot = randomBytes(4).toString("hex");
    this.nonces = [];
    if (this.pending) {
      this.pending.boots += 1;
      if (this.pending.waitRestart) {
        // the change saved for this restart applies now: its timer starts
        this.pending.waitRestart = false;
        this.pending.live = false;
        this.pending.deadline = this.bootAt + this.pending.confirmS * this.opts.scaleMs;
        this.armPending(this.pending);
      }
    }
    this.onReboot();
  }

  private revertTo: ((cfg: J, reboot: boolean) => void) | null = null;

  private armPending(pending: PendingChange) {
    const check = () => {
      if (this.pending !== pending) return;
      if (Date.now() >= pending.deadline || pending.boots >= 3) {
        this.pending = null;
        this.revertTo?.(pending.prevConfig, !pending.live);
        return;
      }
      this.later(Math.min(pending.deadline - Date.now(), this.opts.scaleMs * 5), check);
    };
    this.later(pending.deadline - Date.now(), check);
  }

  /* ---------------------------------------------------------------- the open endpoint */

  mgmtAnswer(query: J): HttpAnswer {
    const now = Date.now();
    const sinceBoot = now - this.bootAt;
    const body = JSON.stringify({
      api: 1, fw: this.fw, board: this.opts.board, fm: this.opts.fm, paired: this.paired, kid: this.kid, boot: this.boot, nonce: this.issueNonce(),
      parent_pair: { enabled: this.parentPairEnabled, open: this.parentOpen(), remaining_s: Math.max(0, Math.round((PARENT_WINDOW_MS - sinceBoot) / 1000)) },
    });
    const c = typeof query["c"] === "string" ? query["c"] : "";
    const headers: Record<string, string> = {};
    if (this.key && CHALLENGE_RE.test(c)) headers[HDR_RSIG] = mgmtSig(this.key, c, body);
    return { status: 200, contentType: "application/json", body, headers };
  }

  /** Pairing from the uplink side is open: unpaired, booted < 30 min ago, parent pairing on (the password checks are the caller's). */
  parentOpen(): boolean {
    return !this.paired && this.parentPairEnabled && Date.now() - this.bootAt < PARENT_WINDOW_MS;
  }

  /* ---------------------------------------------------------------- signed requests */

  /**
   * Checks a signed request in the unit's order. Returns the refusal (with an unsigned X-HLR-Next), or the nonce it
   * consumed and the key it was signed with when it is admitted (the reply is signed with that key, also when the
   * request erased it: an unpair, a factory reset).
   */
  admit(method: string, path: string, query: J, contentType: string, body: string, auth: string): HttpAnswer | { nonce: string; key: Buffer } {
    const refuse = (status: number, code: string, error: string): HttpAnswer => {
      this.refused.push(code);
      return json({ ok: false, error, code }, status, { [HDR_NEXT]: this.issueNonce() });
    };
    const a = parseAuth(auth);
    const args = Object.entries(query).map(([k, v]) => [k, String(v)] as MgmtArg);
    if (!a || argsProblem(args) || (body !== "" && !/^application\/json(\s*;.*)?$/i.test(contentType))) return refuse(400, "canonical", "not a valid signed request");
    if (!this.key) return refuse(401, "unpaired", "not paired");
    if (a.kid !== this.kid) return refuse(401, "kid", "unknown key");
    if (!NONCE_RE.test(a.nonce) || !this.consume(a.nonce)) return refuse(401, "nonce", "nonce unknown or expired");
    if (!verifyRequest(this.key, auth, { method, path, args, contentType, body, fm: this.opts.fm })) {
      this.authFail += 1;
      return refuse(401, "signature", "bad signature");
    }
    this.lastOkAt = Date.now();
    this.admitted.push({ method, path, args, body });
    return { nonce: a.nonce, key: this.key };
  }

  /**
   * Checks a signed upload (MGMT.md §12: POST /api/ota?size=&sha256=[&confirm_s=], multipart/form-data): fields 5-7 of
   * the canonical request are fixed (content type multipart/form-data, the header's value before any `;`; length 0; body
   * hash = the `sha256` argument). As [admit] otherwise.
   */
  admitUpload(path: string, query: J, contentType: string, auth: string): HttpAnswer | { nonce: string; key: Buffer } {
    const refuse = (status: number, code: string, error: string): HttpAnswer => {
      this.refused.push(code);
      return json({ ok: false, error, code }, status, { [HDR_NEXT]: this.issueNonce() });
    };
    const a = parseAuth(auth);
    const args = Object.entries(query).map(([k, v]) => [k, String(v)] as MgmtArg);
    const sha = typeof query["sha256"] === "string" ? query["sha256"] : "";
    if (!a || argsProblem(args) || contentType.split(";")[0]!.trim() !== UPLOAD_CONTENT_TYPE || !HEX64_RE.test(sha) || !/^\d+$/.test(String(query["size"] ?? ""))) {
      return refuse(400, "canonical", "not a valid signed upload");
    }
    if (!this.key) return refuse(401, "unpaired", "not paired");
    if (a.kid !== this.kid) return refuse(401, "kid", "unknown key");
    if (!NONCE_RE.test(a.nonce) || !this.consume(a.nonce)) return refuse(401, "nonce", "nonce unknown or expired");
    if (!verifyRequest(this.key, auth, { method: "POST", path, args, contentType: "", body: "", fm: this.opts.fm, uploadSha256: sha })) {
      this.authFail += 1;
      return refuse(401, "signature", "bad signature");
    }
    this.lastOkAt = Date.now();
    this.admitted.push({ method: "POST", path, args, body: "" });
    return { nonce: a.nonce, key: this.key };
  }

  /** Signs the reply to an admitted request under [key]: X-HLR-Next and X-HLR-RSig. */
  signReply(nonce: string, key: Buffer, r: HttpAnswer): HttpAnswer {
    const next = this.issueNonce();
    return { ...r, headers: { ...(r.headers ?? {}), [HDR_NEXT]: next, [HDR_RSIG]: replySig(key, nonce, r.status, next, r.body) } };
  }

  /* ---------------------------------------------------------------- pairing */

  /** POST /api/mgmt/pair `{pub}`: stores the new key; answers with the unit's half and the proof. */
  pair(body: string): HttpAnswer {
    let pub = "";
    try {
      pub = String((JSON.parse(body) as J)["pub"] ?? "");
    } catch {
      /* below */
    }
    if (!/^[0-9a-f]{64}$/.test(pub)) return json({ ok: false, error: "pub must be 64 hex digits" }, 400);
    const kp = x25519Keypair();
    const unitPub = kp.pub.toString("hex");
    const key = pairKey(x25519Shared(kp.priv, Buffer.from(pub, "hex")), pub, unitPub, this.opts.fm);
    this.key = key;
    this.nonces = [];
    return json({ ok: true, pub: unitPub, kid: kidOf(key), fm: this.opts.fm, proof: pairProof(key, pub, unitPub, this.opts.fm) });
  }

  unpair() {
    this.key = null;
    this.nonces = [];
  }

  /* ---------------------------------------------------------------- configuration */

  /** GET /api/config: secrets masked with their `*_set` flags, and `rev`. */
  publicConfig(cfg: J): J {
    const c = structuredClone(cfg);
    for (const [path, flag] of MASKED) {
      const p = at(c, path);
      if (!p || !(p.key in p.parent)) continue;
      if (flag) p.parent[flag] = typeof p.parent[p.key] === "string" && p.parent[p.key] !== "";
      p.parent[p.key] = "";
    }
    c["rev"] = unitRev(cfg);
    return c;
  }

  /**
   * A posted document with its secret fields decoded: `{"enc"}` decrypted with the key (path as AAD), "" left out
   * (unchanged). Null with the error when a field does not decrypt.
   */
  decodeSecrets(doc: J): { doc: J } | { error: string } {
    const out = structuredClone(doc);
    for (const path of MGMT_SECRET_PATHS) {
      const p = at(out, path);
      if (!p || !(p.key in p.parent)) continue;
      const v = p.parent[p.key];
      if (v === "") {
        delete p.parent[p.key];
      } else if (isObj(v)) {
        if (!this.key) return { error: `${path}: encrypted, but the unit is not paired` };
        try {
          p.parent[p.key] = decField(this.key, path, v);
        } catch {
          return { error: `${path}: does not decrypt` };
        }
      }
    }
    return { doc: out };
  }

  /** Merges [patch] onto [cfg] (returns the new config). */
  apply(cfg: J, patch: J): J {
    const next = structuredClone(cfg);
    merge(next, patch);
    return next;
  }

  /**
   * Starts commit-confirm for a change to [rev] from [prev]: the timer runs after the restart when there is one, and
   * from the next restart for a change saved for it ([waitRestart], apply=0). It reverts after 3 boots without a confirm.
   */
  startPending(rev: string, prev: J, confirmS: number, reboot: boolean, revert: (cfg: J, reboot: boolean) => void, waitRestart = false) {
    const start = reboot ? Date.now() + this.opts.rebootMs : Date.now();
    this.revertTo = revert;
    this.pending = { rev, prevConfig: structuredClone(prev), prevRev: unitRev(prev), deadline: waitRestart ? Number.POSITIVE_INFINITY : start + confirmS * this.opts.scaleMs,
      boots: 0, live: !reboot && !waitRestart, waitRestart, confirmS };
    if (!waitRestart) this.armPending(this.pending);
  }

  pendingJson(now = Date.now()): J | null {
    const p = this.pending;
    if (!p) return null;
    return { rev: p.rev, prev_rev: p.prevRev, remaining_s: p.waitRestart ? null : Math.max(0, Math.ceil((p.deadline - now) / this.opts.scaleMs)), boots: p.boots };
  }

  /* ---------------------------------------------------------------- firmware */

  fwupJson(now = Date.now()): J {
    return {
      installed: this.fw, board: this.opts.board, state: this.fwState, latest: SIM_LATEST, newer: this.fw !== SIM_LATEST, asset: "", checked_s: 5,
      error: this.fwError, installing: this.fwInstalling, done: this.fwDone, total: this.fwTotal, auto: { on: false, hour: 4, clock: true, last: "", skip: "" },
      pending_verify: !!this.fwVerify, remaining_s: this.fwVerify ? Math.max(0, Math.ceil((this.fwVerify.until - now) / this.opts.scaleMs)) : 0,
      verify_note: this.fwNote,
    };
  }

  /** POST /api/fwup/install: downloads, flashes, restarts into [version], then waits for its verify. */
  install(version: string, force: boolean, confirmS: number | null, installMs: number): HttpAnswer {
    if (this.fwState !== "idle" && this.fwState !== "error") return json({ ok: false, error: "an update is already running" }, 409);
    if (this.fwVerify) return json({ ok: false, error: "the running image waits for its verify" }, 409);
    if (version === this.fw && !force) return json({ ok: false, error: `${version} is already installed` }, 409);
    // without force only the newest stable release (HaLowRouter fwupdate.cpp)
    if (!force && version !== SIM_LATEST) return json({ ok: false, error: `v${version} is not the newest stable release (${SIM_LATEST})` }, 409);
    this.fwState = "downloading";
    this.fwInstalling = version;
    this.fwTotal = 1_500_000;
    this.fwDone = 0;
    this.fwError = "";
    if (this.failDownloadAt !== null) {
      const at = this.failDownloadAt;
      this.failDownloadAt = null;
      this.later(installMs / 2, () => {
        this.fwState = "error";
        this.fwInstalling = "";
        this.fwDone = at;
        this.fwError = `download incomplete (${at} of ${this.fwTotal} bytes)`;
      });
      return json({ ...this.fwupJson(), ok: true });
    }
    this.later(installMs / 2, () => {
      this.fwState = "flashing";
      this.fwDone = 1_000_000;
    });
    this.later(installMs, () => {
      this.fwState = "idle";
      this.fwInstalling = "";
      this.fwDone = this.fwTotal;
      this.bootInto(version, confirmS);
    });
    return json({ ...this.fwupJson(), ok: true });
  }

  /** Restarts into the new image of [version], on trial: kept after its verify (and a confirm, with [confirmS]), else rolled back. */
  private bootInto(version: string, confirmS: number | null) {
    this.fwBefore = this.fw;
    this.fw = version;
    this.reboot();
    // an unhealthy image fails its check before it ever answers
    const bad = this.badFirmware.has(version);
    const until = bad ? this.downUntil - 1 : this.downUntil + (confirmS ?? 60) * this.opts.scaleMs;
    this.fwVerify = { until, needConfirm: confirmS !== null };
    const verify = this.fwVerify;
    this.later(until - Date.now(), () => {
      if (this.fwVerify !== verify) return;
      this.fwVerify = null;
      if (bad || verify.needConfirm) {
        // no verify (or unhealthy): back to the previous image
        this.fwNote = `rolled back from ${version} (${bad ? "not healthy" : "not confirmed"})`;
        this.fw = this.fwBefore ?? this.fw;
        this.reboot();
      } else {
        this.fwNote = `kept ${version} (healthy for 60 s)`;
      }
    });
  }

  /**
   * A signed upload (MGMT.md §12), admitted: the image's length and SHA-256 must be the signed `size` and `sha256` (else
   * 400 "image hash mismatch", nothing switched), its board tag this unit's (imgtag.cpp); then the unit restarts into it
   * (its version from the image's `HaLowRouter/<version>` text) and it boots on trial as after an install.
   */
  uploadImage(image: Buffer, query: J): HttpAnswer {
    const size = Number(query["size"]);
    const sha = String(query["sha256"]);
    const confirmS = query["confirm_s"] !== undefined ? Number(query["confirm_s"]) : null;
    const actual = createHash("sha256").update(image).digest("hex");
    const versions = imageVersions(image);
    const rec: SimUpload = { size: image.length, sha256: actual, signedSize: size, signedSha256: sha, status: 200, version: versions[0] ?? null };
    this.uploads.push(rec);
    const answer = (o: J, status = 200) => {
      rec.status = status;
      return json(o, status);
    };
    if (confirmS !== null && !(Number.isInteger(confirmS) && confirmS >= 60 && confirmS <= 900)) return answer({ ok: false, error: "confirm_s must be 60-900" }, 400);
    if (this.fwState !== "idle") return answer({ ok: false, error: "an update is already running" }, 409);
    if (this.fwVerify) return answer({ ok: false, error: "fw_pending_verify" }, 409);
    if (this.pending) return answer({ ok: false, error: "pending_confirm", rev: this.pending.rev }, 409);
    if (image.length !== size || actual !== sha) return answer({ ok: false, error: "image hash mismatch" }, 400);
    const tag = findImageTag(image);
    if (tag.found === -1) return answer({ ok: false, error: "the image has conflicting board tags" }, 400);
    if (tag.found === 1 && tag.board !== this.opts.board) return answer({ ok: false, error: `this image is for the ${tag.board} board; this unit is ${this.opts.board}` }, 400);
    if (tag.found === 0 && this.opts.board !== "rc32") return answer({ ok: false, error: "the image has no board tag" }, 400);
    const version = versions[0] ?? `${this.fw}-custom`;
    // the answer goes out first, then the unit restarts into the new image
    this.later(20, () => this.bootInto(version, confirmS));
    return answer({ ok: true, msg: "upload complete, rebooting", reboot: true });
  }

  /** POST /api/mgmt/tunnel `{ttl_s}` (signed): a new lease replaces the old one. */
  openTunnel(body: string): HttpAnswer {
    let ttl = 300;
    try {
      const t = Number((JSON.parse(body || "{}") as J)["ttl_s"]);
      if (Number.isFinite(t) && t >= 10 && t <= 3600) ttl = Math.round(t);
    } catch {
      /* default */
    }
    this.lease = { token: randomBytes(16).toString("hex"), port: 8080, expiresAt: Date.now() + ttl * 1000, ttlS: ttl };
    this.leasesIssued += 1;
    return json({ ok: true, port: 8080, token: this.lease.token, ttl_s: ttl, max_conns: 4, expires_s: ttl });
  }

  /** Why a tunnel connection with [token] is refused (`token`), or null. */
  leaseProblem(token: string): string | null {
    return this.lease && this.lease.token === token && Date.now() < this.lease.expiresAt ? null : "token";
  }

  confirmFirmware(): HttpAnswer {
    if (!this.fwVerify) return json({ ok: false, error: "nothing waits for a verify" }, 409);
    this.fwVerify = null;
    this.fwNote = `kept ${this.fw} (healthy and confirmed)`;
    return json({ ok: true });
  }
}
