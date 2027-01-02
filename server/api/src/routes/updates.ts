/*
 * Firmware for SegAP's ESP32 devices (0.4; API.md "Firmware for ESP32 devices"): the files this server keeps, which one it offers,
 * the fleet's default for automatic updates; a device's own updates (what it found, look now, install), and its sensors and switches.
 * The device decides: firmware of this server is taken only while its user allows that at its own page, and switching only for
 * the devices that were allowed there.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  CAP_ESP32, CAP_THINGS, ESP32_OP_INFO, IMAGE_MAX_BYTES, segapImagePatchSchema, segapImageUploadQuerySchema, segapImportSchema, segapUpdateSettingsSchema,
  thingAddSchema, thingForgetSchema, thingPairSchema, thingSendSchema, thingSetSchema, thingsSchema, updatesCheckBodySchema, updatesInstallBodySchema,
  updatesStateSchema, type Esp32Op, type SegapImage, type SegapImagesAnswer, type SegapImportResult, type SegapRelease, type Things, type UpdateDefaultResult,
  type UpdatesState,
} from "@segap/shared";
import { audit } from "../audit.js";
import { requireRole } from "../auth.js";
import { background } from "../background.js";
import type { Ctx } from "../context.js";
import { exec } from "../db.js";
import { conflict, forbidden, HttpError, idParam, notFound, parse } from "../http.js";
import { getDeviceRow } from "../services/devices.js";
import {
  fleetBoards, getSegapImage, importSegapRelease, listSegapImages, listSegapReleases, offerAgain, saveUpdateSettings, storeSegapImage, updateSettings,
  waitingForDefault, writeUpdateDefaults,
} from "../services/updates.js";

const errInfo = (e: unknown) => (e instanceof HttpError ? { code: e.code, message: e.message } : { code: "internal", message: (e as Error)?.message ?? String(e) });
const about = (i: SegapImage) => (i.kind === "device" ? `${i.project === "segap" ? "SegAP" : i.project} ${i.version} for ${i.board}` : `radio firmware build ${i.build} for ${i.chip}`);

export function updateRoutes(app: FastifyInstance, ctx: Ctx) {
  const limit = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };
  const offer = () => background(ctx.log, "offering firmware failed", offerAgain(ctx));

  /* ---------------------------------------------------------------- the files and the fleet */

  app.get("/api/v1/segap-images", async (req): Promise<SegapImagesAnswer> => {
    requireRole(req, "viewer");
    const [images, settings, boards, waiting] = await Promise.all([listSegapImages(ctx.db), updateSettings(ctx.db), fleetBoards(ctx), waitingForDefault(ctx.db)]);
    return { images, settings, boards, waiting: settings.defaults ? waiting : [] };
  });

  app.post("/api/v1/segap-images", { ...limit, bodyLimit: IMAGE_MAX_BYTES + 1 }, async (req): Promise<{ image: SegapImage }> => {
    const me = requireRole(req, "admin");
    const q = parse(segapImageUploadQuerySchema, req.query);
    if (!Buffer.isBuffer(req.body)) throw new HttpError(415, "invalid", "send the file as the body, Content-Type: application/octet-stream");
    const note = (summary: string, targetId: string | null, details: Record<string, unknown>) =>
      audit(ctx.db, { userId: me.id, action: "segap.image.upload", targetType: "segap_image", targetId, summary, details, ip: req.ip });
    let image: SegapImage;
    try {
      image = await storeSegapImage(ctx.db, req.body, { filename: q.filename, test: q.test, notes: q.notes, source: "upload", userId: me.id });
    } catch (e) {
      await note(`storing ${q.filename} failed: ${errInfo(e).message}`, null, { size: req.body.length, ok: false, error: errInfo(e) });
      throw e;
    }
    await note(`stored ${about(image)} (${image.filename})`, image.id, { version: image.version, sha256: image.sha256, size: image.size, test: image.test, ok: true });
    offer();
    return { image };
  });

  app.get("/api/v1/segap-images/releases", limit, async (req): Promise<{ releases: SegapRelease[] }> => {
    requireRole(req, "admin");
    return { releases: await listSegapReleases(ctx.cfg.segapReleasesUrl) };
  });

  app.post("/api/v1/segap-images/import", limit, async (req): Promise<SegapImportResult> => {
    const me = requireRole(req, "admin");
    const b = parse(segapImportSchema, req.body);
    const note = (summary: string, details: Record<string, unknown>) =>
      audit(ctx.db, { userId: me.id, action: "segap.image.import", targetType: "segap_image", targetId: null, summary, details: { ...b, ...details }, ip: req.ip });
    let r: SegapImportResult;
    try {
      r = await importSegapRelease(ctx.db, b.version, b.boards, me.id, ctx.cfg.segapReleasesUrl);
    } catch (e) {
      await note(`taking SegAP ${b.version} from GitHub failed: ${errInfo(e).message}`, { ok: false, error: errInfo(e) });
      // what was stored before the failure stays, and may be offered
      offer();
      throw e;
    }
    await note(`took from GitHub: ${r.images.map(about).join(", ") || "nothing new"}`, { images: r.images.map((i) => ({ id: i.id, sha256: i.sha256 })), skipped: r.skipped, ok: true });
    offer();
    return r;
  });

  app.patch("/api/v1/segap-images/:id", async (req): Promise<{ image: SegapImage }> => {
    const me = requireRole(req, "admin");
    const b = parse(segapImagePatchSchema, req.body);
    const old = await getSegapImage(ctx.db, idParam(req));
    await exec(ctx.db, "UPDATE segap_images SET notes = $2, test = $3 WHERE id = $1",
      [old.id, b.notes === undefined ? old.notes : b.notes?.trim() || null, old.kind === "device" && (b.test ?? old.test)]);
    const image = await getSegapImage(ctx.db, old.id);
    await audit(ctx.db, { userId: me.id, action: "segap.image.update", targetType: "segap_image", targetId: image.id,
      summary: `${about(image)}: ${image.test !== old.test ? (image.test ? "a test version now" : "no test version any more") : "changed the notes"}`, details: { test: image.test }, ip: req.ip });
    offer();
    return { image };
  });

  app.delete("/api/v1/segap-images/:id", async (req) => {
    const me = requireRole(req, "admin");
    const image = await getSegapImage(ctx.db, idParam(req));
    await exec(ctx.db, "DELETE FROM segap_images WHERE id = $1", [image.id]);
    await audit(ctx.db, { userId: me.id, action: "segap.image.delete", targetType: "segap_image", targetId: image.id, summary: `deleted ${about(image)} (${image.filename})`,
      details: { sha256: image.sha256 }, ip: req.ip });
    offer();
    return {};
  });

  app.put("/api/v1/segap-updates", async (req) => {
    const me = requireRole(req, "admin");
    const s = parse(segapUpdateSettingsSchema, req.body);
    await saveUpdateSettings(ctx.db, s);
    const d = s.defaults;
    await audit(ctx.db, { userId: me.id, action: "segap.updates.settings", targetType: null, targetId: null, details: s, ip: req.ip,
      summary: `firmware for ESP32 devices: offers ${s.offer === "fixed" ? s.version : s.offer === "release" ? "the newest release" : "the newest"}; default for automatic updates: `
        + (d ? `${d.auto}, ${d.hour}:00${d.test ? ", also test versions" : ""}` : "none") });
    offer();
    return { settings: s };
  });

  app.post("/api/v1/segap-updates/default", limit, async (req): Promise<UpdateDefaultResult> => writeUpdateDefaults(ctx, requireRole(req, "admin").id));

  /* ---------------------------------------------------------------- one device */

  /** The asker, the device, and that it can do [op] now. */
  const reach = async (req: FastifyRequest, op: Esp32Op) => {
    const { role, cap } = ESP32_OP_INFO[op];
    const me = requireRole(req, role === "admin" ? "admin" : "operator");
    const id = idParam(req);
    const d = await getDeviceRow(ctx.db, id);
    if (!d) throw notFound("no such device");
    const conn = ctx.agents.get(id);
    if (!conn) throw new HttpError(423, "offline", "the device is not connected");
    if (!conn.caps.includes(cap)) {
      throw conflict(!conn.caps.includes(CAP_ESP32) ? `${d.name} is no SegAP device with an ESP32`
        : cap === CAP_THINGS ? `${d.name} can't hear sensors: it needs SegAP 0.4 or newer, and its radio the firmware that comes with it` : `${d.name} needs SegAP 0.4 or newer for this`);
    }
    // what it refuses because of a setting of its own, or because it is busy, is no fault of the connection
    const ask = (args: Record<string, unknown>, timeoutMs = 15_000) => ctx.agents.request(id, op, args, timeoutMs).catch((e) => {
      const code = e instanceof HttpError ? (e.details as { agentCode?: unknown } | undefined)?.agentCode : undefined;
      throw code === "forbidden" || code === "busy" || code === "unavailable" ? conflict((e as Error).message, { agentCode: code }) : e;
    });
    const note = (action: string, summary: string, details: Record<string, unknown>) =>
      audit(ctx.db, { userId: me.id, action, targetType: "device", targetId: id, summary: `${d.name}: ${summary}`, details, ip: req.ip });
    return { id, d, ask, note };
  };
  const answer = <T>(r: { success: true; data: T } | { success: false }): T => {
    if (!r.success) throw new HttpError(502, "device_error", "the device's answer can't be read");
    return r.data;
  };

  app.get("/api/v1/devices/:id/updates", async (req): Promise<UpdatesState> => answer(updatesStateSchema.safeParse(await (await reach(req, "updates.get")).ask({}))));

  app.post("/api/v1/devices/:id/updates/check", limit, async (req) => {
    const r = await reach(req, "updates.check");
    await r.ask(parse(updatesCheckBodySchema, req.body));
    return {};
  });

  app.post("/api/v1/devices/:id/updates/install", limit, async (req) => {
    const r = await reach(req, "updates.install");
    const b = parse(updatesInstallBodySchema, req.body);
    const what = `${b.what === "radio" ? "the radio's firmware" : `SegAP ${r.d.app_version ?? "?"} → ${b.version ?? "the newest"}`} from ${b.source === "github" ? "GitHub" : "this server"}`;
    try {
      await r.ask(b);
    } catch (e) {
      await r.note("device.update.install", `${what}: refused (${(e as Error).message})`, { ...b, ok: false });
      throw e;
    }
    await r.note("device.update.install", what, { ...b, from: r.d.app_version, ok: true });
    return {};
  });

  app.get("/api/v1/devices/:id/things", async (req): Promise<Things> => answer(thingsSchema.safeParse(await (await reach(req, "things.list")).ask({}))));

  app.post("/api/v1/devices/:id/things/pair", async (req) => {
    const r = await reach(req, "things.pair");
    const b = parse(thingPairSchema, req.body);
    await r.ask(b);
    await r.note("device.things.pair", b.seconds ? `looks for new sensors for ${b.seconds} s` : "looks for no new sensors any more", b);
    return {};
  });

  app.post("/api/v1/devices/:id/things/add", async (req) => {
    const r = await reach(req, "things.add");
    const b = parse(thingAddSchema, req.body);
    await r.ask(b);
    await r.note("device.things.add", `added the sensor ${b.name} (${b.id})`, b);
    return {};
  });

  app.post("/api/v1/devices/:id/things/set", async (req) => {
    const r = await reach(req, "things.set");
    const b = parse(thingSetSchema, req.body);
    if (b.send) throw forbidden("switching a device from here is allowed only at SegAP's own page, under Devices & sensors");
    await r.ask(b);
    await r.note("device.things.set", `changed the sensor ${b.name ?? b.id}`, b);
    return {};
  });

  app.post("/api/v1/devices/:id/things/send", limit, async (req) => {
    const r = await reach(req, "things.send");
    const b = parse(thingSendSchema, req.body);
    await r.ask(b);
    await r.note("device.things.send", `set ${b.name} of ${b.id} to ${String(b.value)}`, b);
    return {};
  });

  app.post("/api/v1/devices/:id/things/forget", async (req) => {
    const r = await reach(req, "things.forget");
    const b = parse(thingForgetSchema, req.body);
    await r.ask(b);
    await r.note("device.things.forget", `forgot the sensor ${b.id}`, b);
    return {};
  });
}
