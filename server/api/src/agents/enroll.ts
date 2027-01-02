/*
 * Enrollment: one code, one device. The same for POST /agent/v1/enroll on the tailnet (agents/routes.ts) and the
 * public endpoint published through Tailscale Funnel (publicEnroll.ts).
 *
 * The code is compared, as its SHA-256, with every open code (unused, not expired) in constant time and without
 * stopping at a match, then the matching row is locked and checked again. A code that is unknown, used or expired
 * gets the one answer it always got (403 "unknown, used or expired enrollment code"), through the same path; so does
 * a code that is not a router code on the public endpoint (it stays unused).
 *
 * P5b, a router without Tailscale: with `needsTailnet` (top level, or in `device`), platform "openwrt" and a router
 * code, and when this server can create node keys (TsNodeKeys.canMint) and knows its own tailnet addresses, the answer
 * adds `tailscale`: a single-use, pre-approved key (the node tag), revoked at the router's first connection over the
 * tailnet, 1 h after it was made, or when the device is removed (enrollKeys.ts). The key is in that answer only: never
 * stored (only its ID), logged, audited or put in an error. Anything else (a phone, a device code, no Tailscale
 * control, no key minting, the API refusing) still enrolls, with `tailscale: null` and why; through the public
 * endpoint, a reason about this server's set-up is the generic PUBLIC_NO_KEY (the details go to the log).
 */
import { machineSuffix, segapMachineName, type EnrollmentKind, type EnrollRequest, type EnrollResponse, type EnrollTailscale } from "@segap/shared";
import { audit } from "../audit.js";
import type { Ctx } from "../context.js";
import { newToken, normalizeCode, safeEqual, sha256 } from "../crypto.js";
import { exec, many, one, tx, type Queryable } from "../db.js";
import { HttpError } from "../http.js";
import { takeEnrollmentPasswords } from "../services/linuxusers.js";
import { redactSecrets } from "../tailscale/types.js";

/** The only refusal of a code, whatever the reason. */
export const BAD_CODE = "unknown, used or expired enrollment code";
/** A router's enrollment key is revoked at the latest this long after it was made (also when the API made it for 24 h). */
export const ENROLL_KEY_MS = 3_600_000;
/** How long after a router code was used public enrollment may close (mode "auto"): the answer goes out first. */
export const CLOSE_AFTER_USE_MS = 2_000;
/** Why there is no key, as an internet client is told when the reason is about this server's set-up. */
export const PUBLIC_NO_KEY = "the server could not create a Tailscale key; ask the administrator";
/** Why there is no key when the server cannot read its own tailnet addresses (the router could not reach it). */
export const NO_SERVER_IPS = "the server cannot read its own tailnet addresses right now; try again in a minute";

/** Where an enrollment came from: the tailnet (`tailscale serve`, 443) or the public endpoint (Funnel, 8443). */
export interface EnrollSource {
  ip: string | null;
  via: "tailnet" | "public";
}

/** A machine name suggested from a device name: "Depot router #2" -> "depot-router-2"; "segap-router" when nothing is left. */
export function suggestHostname(name: string): string {
  const h = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 63).replace(/-+$/, "");
  return h || "segap-router";
}

/**
 * The open enrollment whose code hashes to [hash], or null: compared with each open code in constant time, every
 * one of them compared whatever matched.
 */
async function matchCode(c: Queryable, hash: Buffer): Promise<string | null> {
  const rows = await many<{ id: string; code_hash: Buffer }>(c, "SELECT id, code_hash FROM enrollments WHERE used_at IS NULL AND expires_at > now()");
  let match: string | null = null;
  for (const r of rows) {
    const same = safeEqual(r.code_hash, hash);
    if (same && match === null) match = r.id;
  }
  return match;
}

export async function enrollDevice(ctx: Ctx, body: EnrollRequest, src: EnrollSource): Promise<EnrollResponse> {
  const codeHash = sha256(normalizeCode(body.code));
  const token = newToken();
  const platform = body.device.platform ?? "android";
  const needsTailnet = body.needsTailnet === true || body.device.needsTailnet === true;
  const out = await tx(ctx.db, async (c) => {
    const id = await matchCode(c, codeHash);
    const e = id
      ? await one<{ id: string; name: string | null; site_id: string | null; kind: EnrollmentKind }>(c,
        "SELECT id, name, site_id, kind FROM enrollments WHERE id = $1 AND used_at IS NULL AND expires_at > now() FOR UPDATE", [id])
      : null;
    // the public endpoint takes router codes only; any other is refused as if unknown, and stays unused
    if (!e || (src.via === "public" && e.kind !== "router")) throw new HttpError(403, "forbidden", BAD_CODE);
    const name = e.name || body.device.name || body.device.model || (platform === "openwrt" ? "SegAP router" : "SegAP phone");
    const d = await one<{ id: string }>(c,
      `INSERT INTO devices (name, site_id, token_hash, app_version, app_code, model, android, root, platform, os, arch, ts_auto_login, mac,
         update_default_waits)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true, $12, $9 = 'openwrt') RETURNING id`,
      [name, e.site_id, sha256(token), body.device.appVersion ?? null, body.device.appCode ?? null, body.device.model ?? null,
        body.device.android ?? null, body.device.root ?? null, platform, body.device.os ?? null, body.device.arch ?? null,
        body.device.mac?.toLowerCase() ?? null]);
    await exec(c, "UPDATE enrollments SET used_at = now(), device_id = $2 WHERE id = $1", [e.id, d!.id]);
    const linuxUsers = await takeEnrollmentPasswords(ctx, c, e.id, d!.id, platform);
    await audit(c, { userId: null, action: "device.enroll", targetType: "device", targetId: d!.id,
      summary: `enrolled ${name}${src.via === "public" ? " through the public enrollment endpoint (Tailscale Funnel)" : ""}`,
      details: { model: body.device.model, appVersion: body.device.appVersion, platform, via: src.via, code: e.kind, ...(needsTailnet ? { needsTailnet } : {}),
        ...(linuxUsers.length ? { linuxUsers } : {}) }, ip: src.ip });
    return { deviceId: d!.id, name, kind: e.kind };
  });
  const res: EnrollResponse = { deviceId: out.deviceId, token, serverName: ctx.cfg.serverName };
  if (needsTailnet) Object.assign(res, await tailnetKey(ctx, out, platform, src));
  void ctx.live.pushDevice(out.deviceId);
  // a router code used: public enrollment closes in mode "auto" when it was the last open one; a moment later, so this
  // answer is through the Funnel before it goes
  if (out.kind === "router" && ctx.tailscale) {
    const ts = ctx.tailscale;
    setTimeout(() => void ts.kickFunnel(), CLOSE_AFTER_USE_MS).unref();
  }
  return res;
}

/** The router's key to join the tailnet, or null and why. Never throws: the enrollment is done already. */
async function tailnetKey(ctx: Ctx, d: { deviceId: string; name: string; kind: EnrollmentKind }, platform: string, src: EnrollSource):
  Promise<{ tailscale: EnrollTailscale | null; tailscaleReason?: string }> {
  const none = (reason: string) => ({ tailscale: null, tailscaleReason: reason });
  /** A reason about this server's set-up: in full on the tailnet, generic for an internet client (and logged). */
  const setup = (reason: string) => {
    if (src.via !== "public") return none(reason);
    ctx.log.warn({ deviceId: d.deviceId, message: reason }, "enrollment: no Tailscale key for the router");
    return none(PUBLIC_NO_KEY);
  };
  if (platform !== "openwrt") return none("only routers (platform openwrt) get a Tailscale key at enrollment");
  if (d.kind !== "router") return none("only a router enrollment code gives a Tailscale key (Enrollment page, Router)");
  const ts = ctx.tailscale;
  if (!ts) return setup("Tailscale control is not set up on this server");
  let keyId: string | null = null;
  try {
    const nk = await ts.nodeKeys();
    if (!nk.canMint) return setup(nk.reason ?? "this server's Tailscale API access cannot create keys");
    // the router reaches the server by these addresses when it cannot resolve *.ts.net (publicly, with Funnel on, the
    // name leads to Funnel, which serves only enrollment): no key it could not use
    const server = await ts.serverTailnet();
    if (!server) {
      ctx.log.warn({ deviceId: d.deviceId }, "enrollment: no Tailscale key for the router: this server's tailnet addresses are not known");
      return none(NO_SERVER_IPS);
    }
    const k = await ts.mintNodeKey(`segap router ${d.name}`);
    keyId = k.id;
    const made = Date.now();
    const parsed = Date.parse(k.expiresAt);
    const expires = new Date(Number.isNaN(parsed) ? made + ENROLL_KEY_MS : parsed);
    // revoked within the hour whatever the API made it for (it falls back to 24 h when it refuses 1 h)
    const until = new Date(Math.min(expires.getTime(), made + ENROLL_KEY_MS));
    await exec(ctx.db,
      `UPDATE devices SET ts_enroll_key_id = $2, ts_enroll_key_until = $3, ts_enroll_key_expires = $4, ts_enroll_key_failures = 0,
              ts_enroll_key_next_at = NULL WHERE id = $1`, [d.deviceId, k.id, until, expires]);
    // the router node's name (NODE-NAMING.md): segap-<device>-<mac4>
    const mac = await one<{ mac: string | null }>(ctx.db, "SELECT mac FROM devices WHERE id = $1", [d.deviceId]);
    const hostname = segapMachineName(d.name, machineSuffix(mac?.mac ?? null, d.deviceId));
    await audit(ctx.db, { userId: null, action: "device.enroll.tailscale", targetType: "device", targetId: d.deviceId,
      summary: `${d.name}: gave it a single-use key to join the tailnet (${k.tags.join(", ")}), revoked at its first connection over the tailnet or at ${until.toISOString()}`,
      details: { ok: true, keyId: k.id, tags: k.tags, revokeAt: until.toISOString(), hostname, via: src.via }, ip: src.ip });
    ctx.log.info({ deviceId: d.deviceId, keyId: k.id, tags: k.tags }, "enrollment: gave the router a key to join the tailnet");
    return { tailscale: { authKey: k.key, tags: k.tags, expiresAt: until.toISOString(), hostname, server } };
  } catch (err) {
    const reason = redactSecrets(err instanceof Error ? err.message : String(err));
    if (keyId) {
      // made but not handed out: revoked now, or (when Tailscale refuses) kept for the sweep to try again
      const id = keyId;
      const revoked = await ts.deleteKey(id).catch(() => false);
      await exec(ctx.db, revoked
        ? "UPDATE devices SET ts_enroll_key_id = NULL, ts_enroll_key_until = NULL, ts_enroll_key_expires = NULL WHERE id = $1 AND ts_enroll_key_id = $2"
        : "UPDATE devices SET ts_enroll_key_until = now() WHERE id = $1 AND ts_enroll_key_id = $2", [d.deviceId, id]).catch(() => 0);
    }
    ctx.log.warn({ deviceId: d.deviceId, keyId, message: reason }, "enrollment: no Tailscale key for the router");
    await audit(ctx.db, { userId: null, action: "device.enroll.tailscale", targetType: "device", targetId: d.deviceId,
      summary: `${d.name}: no key to join the tailnet: ${reason}`, details: { ok: false, keyId, via: src.via }, ip: src.ip }).catch(() => undefined);
    return none(src.via === "public" ? PUBLIC_NO_KEY : `the server could not create a Tailscale key: ${reason}`);
  }
}
