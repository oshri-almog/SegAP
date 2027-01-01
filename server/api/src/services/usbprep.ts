/*
 * Management over the RC32's USB console (HaLowRouter bootstrap, route B): the server asks a phone (or router) with
 * the capability `usb.pair` to prepare the board on its USB (`usb.pair`: pair it with the server's key on 1.9+, a new
 * admin password, a new rescue AP password, automatic updates), and takes the app's events about that board:
 * `rc32.prepared` (the user ran "Prepare for management" in the app: the new login and AP password) and
 * `rc32.config.changed` (the app changed the board: its configuration is read again).
 * The key exchange and the new secrets pass through the agent, so this goes only through an agent an admin approved
 * for the unit (the prepare), or approved at all (the events), and the board's pairing answer is checked (proof, kid)
 * before the key is stored.
 */
import { randomBytes } from "node:crypto";
import { CAP_ESP32, CAP_USB_PAIR, ownsPath, rc32ConfigChangedSchema, rc32PreparedSchema, usbPairResultSchema, type NodePrepareResult, type UsbPairArgs } from "@segap/shared";
import { completePairing, x25519Keypair } from "@segap/shared/mgmt";
import { audit } from "../audit.js";
import type { Ctx } from "../context.js";
import { encrypt } from "../crypto.js";
import { exec, one } from "../db.js";
import { normMac } from "../halow.js";
import { HttpError } from "../http.js";
import { fetchNodeConfig, keepKnownSecrets } from "./configs.js";
import { loginGiven, loginRenewed } from "./loginHolders.js";
import { storeKey, unitFm } from "./mgmt.js";
import { approvedSql, getNodeRow, nodeSummary, ownerOf, type NodeRow } from "./nodes.js";

type Json = Record<string, unknown>;
const unitName = (n: Pick<NodeRow, "name" | "hostname">) => n.name ?? n.hostname;

/** The secrets a prepare set, as a partial config (for the stored revision). */
function knownSecrets(login: { user: string; pass: string } | null | undefined, apPass: string | null | undefined): Json | null {
  const k: Json = {};
  if (login?.pass) k["sys"] = { admin_user: login.user, admin_pass: login.pass };
  if (apPass) k["wifi"] = { ap_pass: apPass };
  return Object.keys(k).length ? k : null;
}

/**
 * Prepares the RC32 on the USB of the phone node [n] is reached through. Admins; the phone must hold an admin-made
 * approval for the unit and the capability `usb.pair`. Returns what the board did.
 */
export async function prepareUsbBoard(ctx: Ctx, n: NodeRow, userId: string,
  o: { pair?: boolean; setAdminPass?: boolean; setApPass?: boolean; autoUpdate?: boolean | null }, ip?: string): Promise<NodePrepareResult> {
  if (!n.via_serial || !n.via_device_id) throw new HttpError(409, "invalid", "Prepare for management works on the RC32 on a phone's (or router's) USB");
  const deviceId = n.via_device_id;
  const conn = ctx.agents.get(deviceId);
  if (!conn) throw new HttpError(423, "offline", "the phone this unit is on is not connected");
  const trust = await one<{ source: string }>(ctx.db,
    "SELECT t.source FROM node_trust t JOIN devices d ON d.id = t.device_id AND d.deleted_at IS NULL WHERE t.node_id = $1 AND t.device_id = $2",
    [n.id, deviceId]);
  if (trust?.source !== "admin") {
    throw new HttpError(403, "node_unapproved",
      `preparing a unit passes its key and new passwords through ${n.via_device_name ?? "the phone"}: an admin approves that phone for the unit first`);
  }
  if (!conn.caps.includes(CAP_USB_PAIR)) {
    throw new HttpError(409, "agent_unsupported",
      `${n.via_device_name ?? "the phone"} can't prepare the board over USB (no usb.pair: it needs a rooted phone with a current SegAP, or segapd)`);
  }
  const kp = o.pair !== false ? x25519Keypair() : null;
  // the Wi-Fi of a board that carries a network of its ESP32 device has that network's password: the device would put it back
  const owner = ownerOf(n);
  const wifiOwned = o.setApPass !== false && !!owner && ownsPath(owner.parts, "wifi.ap_pass");
  const setApPass = o.setApPass !== false && !wifiOwned;
  const args: UsbPairArgs = {
    serial: n.via_serial,
    ...(kp ? { serverPub: kp.pub.toString("hex") } : {}),
    setAdminPass: o.setAdminPass !== false,
    setApPass,
    ...(o.setAdminPass !== false ? { adminPass: randomBytes(18).toString("base64url") } : {}),
    ...(setApPass ? { apPass: randomBytes(12).toString("base64url") } : {}),
    autoUpdate: o.autoUpdate === undefined ? true : o.autoUpdate,
  };
  const details: Json = { viaDeviceId: deviceId, serial: n.via_serial };
  let r;
  try {
    r = usbPairResultSchema.parse(await ctx.agents.request(deviceId, "usb.pair", args as unknown as Record<string, unknown>, 60_000));
  } catch (e) {
    await audit(ctx.db, { userId, action: "node.mgmt.prepare", targetType: "node", targetId: n.id, summary: `${unitName(n)}: Prepare for management failed: ${(e as Error).message}`,
      details: { ...details, ok: false }, ip });
    throw e;
  }
  let kid: string | null = null;
  let pairError: string | null = null;
  if (r.pair && kp) {
    try {
      const done = completePairing(kp.priv, { ok: true, ...r.pair }, unitFm(n));
      await storeKey(ctx.db, ctx.ring, n.id, done, deviceId);
      kid = done.kid;
    } catch (e) {
      pairError = (e as Error).message;
    }
  }
  if (r.login?.pass) {
    await exec(ctx.db, "UPDATE nodes SET credentials_enc = $2, pending_credentials_enc = NULL WHERE id = $1", [n.id, encrypt(ctx.ring, JSON.stringify(r.login))]);
    await loginRenewed(ctx.db, n.id);
    await loginGiven(ctx.db, n.id, deviceId, "prepared");
  }
  const known = knownSecrets(r.login, r.apPass);
  if (known) await keepKnownSecrets(ctx.db, ctx.ring, ctx.agents, n.id, known, ctx.log);
  const parts = [
    kid ? `paired: key ${kid}` : pairError ? `pairing failed: ${pairError}` : r.pairSkipped === "unsupported" ? "not paired: its firmware has no signed management (HaLowRouter 1.9 adds it)" : "not paired",
    r.login?.pass ? "a new admin password (kept by the server)" : null,
    r.apPass ? "a new rescue AP password (kept by the server)" : r.apSkipped === "no_wifi" ? "no Wi-Fi AP on this board"
      : wifiOwned ? `its Wi-Fi password stays: ${owner!.deviceName} sets it` : null,
    r.config?.error ? `its settings were refused: ${r.config.error}` : r.config?.keys.length ? `set ${r.config.keys.join(", ")}` : null,
    r.config?.reboot ? "it restarts to apply them" : null,
  ].filter(Boolean);
  await audit(ctx.db, { userId, action: "node.mgmt.prepare", targetType: "node", targetId: n.id, summary: `${unitName(n)}: Prepare for management: ${parts.join("; ")}`,
    details: { ...details, ok: !pairError, fw: r.fw ?? null, mgmt: r.mgmt, kid, pairSkipped: r.pairSkipped ?? null, pairError, keys: r.config?.keys ?? [],
      configError: r.config?.error ?? null, login: !!r.login?.pass, apPass: !!r.apPass }, ip });
  void ctx.live.pushNodes([n.id]);
  return {
    node: (await nodeSummary(ctx.db, n.id))!, kid, fw: r.fw ?? null, pairSkipped: pairError ? "proof" : r.pairSkipped ?? null,
    config: r.config ? { keys: r.config.keys, applied: r.config.applied ?? null, reboot: r.config.reboot ?? null, error: r.config.error ?? null } : null,
    login: r.login?.pass ? "set" : null, apPass: r.apPass ? "set" : null, message: parts.join("; "),
  };
}

/** The node an agent's event names by its USB board's serial, and whether [deviceId] is approved for it. */
async function boardOf(ctx: Ctx, deviceId: string, serial: string): Promise<{ id: string; ok: boolean; name: string } | null> {
  const s = serial.replace(/[^0-9A-Fa-f]/g, "").toUpperCase();
  if (s.length !== 12) return null;
  return one<{ id: string; ok: boolean; name: string }>(ctx.db,
    `SELECT n.id, coalesce(n.name, n.hostname) AS name, ${approvedSql("n", "$2::uuid")} AS ok FROM nodes n
      WHERE n.factory_mac = $1 OR (n.via_serial = $3 AND n.via_device_id = $2)
      ORDER BY (n.factory_mac = $1) DESC NULLS LAST LIMIT 1`, [normMac(s), deviceId, s]);
}

/**
 * An agent's event about the RC32 on its USB: `rc32.prepared` (the new login and AP password are kept, encrypted,
 * only from a phone approved for the unit) or `rc32.config.changed` (audited; the configuration is read again).
 */
export async function onBoardEvent(ctx: Ctx, deviceId: string, kind: string, data: unknown): Promise<void> {
  if (kind === "rc32.prepared") {
    const e = rc32PreparedSchema.safeParse(data);
    if (!e.success) return;
    const b = await boardOf(ctx, deviceId, e.data.serial);
    if (!b) return;
    if (!b.ok) {
      ctx.log.warn({ deviceId, nodeId: b.id }, "ignored rc32.prepared from a phone not approved for the unit");
      await audit(ctx.db, { userId: null, action: "node.mgmt.prepared", targetType: "node", targetId: b.id,
        summary: `${b.name}: ignored "Prepare for management" from a phone not approved for the unit`, details: { deviceId, ok: false } });
      return;
    }
    if (e.data.login?.pass) {
      await exec(ctx.db, "UPDATE nodes SET credentials_enc = $2, pending_credentials_enc = NULL WHERE id = $1", [b.id, encrypt(ctx.ring, JSON.stringify(e.data.login))]);
      await loginRenewed(ctx.db, b.id);
      await loginGiven(ctx.db, b.id, deviceId, "prepared");
    }
    const known = knownSecrets(e.data.login, e.data.apPass);
    if (known) await keepKnownSecrets(ctx.db, ctx.ring, ctx.agents, b.id, known, ctx.log);
    await audit(ctx.db, { userId: null, action: "node.mgmt.prepared", targetType: "node", targetId: b.id,
      summary: `${b.name}: prepared for management in the app${e.data.keys.length ? ` (${e.data.keys.join(", ")})` : ""}`,
      details: { deviceId, ok: true, fw: e.data.fw ?? null, mgmt: e.data.mgmt ?? null, keys: e.data.keys, login: !!e.data.login?.pass, apPass: !!e.data.apPass } });
    void ctx.live.pushNodes([b.id]);
    return;
  }
  if (kind === "rc32.config.changed") {
    const e = rc32ConfigChangedSchema.safeParse(data);
    if (!e.success) return;
    const b = await boardOf(ctx, deviceId, e.data.serial);
    if (!b) return;
    await audit(ctx.db, { userId: null, action: "node.config.changed_on_phone", targetType: "node", targetId: b.id,
      summary: `${b.name}: configuration changed ${ctx.agents.get(deviceId)?.caps.includes(CAP_ESP32) ? "by the SegAP device it is plugged into" : "in the app"}${e.data.via ? ` (${e.data.via})` : ""}: ${e.data.keys.slice(0, 12).join(", ")}${e.data.keys.length > 12 ? ", …" : ""}`,
      details: { deviceId, keys: e.data.keys, via: e.data.via ?? null, reboot: e.data.reboot ?? null, approved: b.ok } });
    if (!b.ok) return;
    // read it again once it settled (a restart takes a while); what it says becomes the stored revision
    const id = b.id;
    setTimeout(() => {
      void (async () => {
        const n = await getNodeRow(ctx.db, id);
        if (n) await fetchNodeConfig(ctx.db, ctx.ring, ctx.agents, id, false, false, ctx.log);
        void ctx.live.pushNodes([id]);
      })().catch((err) => ctx.log.warn({ err, nodeId: id }, "could not read a unit's configuration after the app changed it"));
    }, e.data.reboot ? 20_000 : 1_500).unref?.();
  }
}
