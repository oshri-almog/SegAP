/*
 * What an ESP32 device (SegAP 0.3) can be asked for from its page: an uplink to use, an uplink's test fault, its ports, its
 * radio's neighbours, its GPS receiver, its boards' settings once more, its boards' HaLow search and channels, its SD card, and
 * where it was. Each request needs a capability of the device and a role (shared ESP32_OP_INFO). The track on the card is for
 * admins; that of GET /track is what the device's reports said, which every viewer sees on the map.
 */
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  boardChannelsQuerySchema, CAP_ESP32, ESP32_OP_INFO, gpsStateSchema, isTrackPath, portLookResultSchema, radioSurveyBodySchema, readEsp32,
  STORAGE_PIECE_BYTES, storageFileQuerySchema, storageFormatBodySchema, storageListQuerySchema, storageListResultSchema, storageReadResultSchema,
  surveyResultSchema, uplinkFaultBodySchema, uplinkName, uplinkUseBodySchema, usbApplyBodySchema, type DeviceTrackPoint, type Esp32Op,
  type GpsState, type HalowChannels, type PortLookResult, type StorageList, type SurveyResult,
} from "@segap/shared";
import { z } from "zod";
import { audit } from "../audit.js";
import { hasRole, requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { iso, many, one } from "../db.js";
import { normMac } from "../halow.js";
import { badRequest, conflict, forbidden, HttpError, idParam, notFound, parse, parseTime } from "../http.js";
import { latestRow, nodeHttp, nodeJson } from "../services/configs.js";
import { getDeviceRow } from "../services/devices.js";
import { storeScan } from "../services/geo.js";
import { getNodeRow } from "../services/nodes.js";
import { halowChannels } from "./nodes.js";

/** The largest file the server passes on from a card. */
const FILE_MAX = 64 * 1024 * 1024;
const TRACK_MAX = 2000;
const WHAT: Record<string, string> = {
  "gps": "a GPS receiver it can be asked about", "storage": "an SD card it can show", "uplink.use": "a choice of uplinks from here",
  "net.carriers": "this from here", "usb.apply": "this from here",
  // no requests of their own: their settings are in the configuration (esp32.mqtt, esp32.rtl433)
  "mqtt": "an MQTT client", "rtl433": "rtl433 receivers",
};

export function esp32Routes(app: FastifyInstance, ctx: Ctx) {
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
      throw conflict(conn.caps.includes(CAP_ESP32) ? `${d.name} doesn't have ${WHAT[cap] ?? "this"}: it needs SegAP 0.3 or newer` : `${d.name} is no SegAP device with an ESP32`);
    }
    const ask = (args: Record<string, unknown>, timeoutMs: number) => ctx.agents.request(id, op, args, timeoutMs);
    const note = (action: string, summary: string, details: Record<string, unknown> = {}) =>
      audit(ctx.db, { userId: me.id, action, targetType: "device", targetId: id, summary: `${d.name}: ${summary}`, details, ip: req.ip });
    return { me, id, d, ask, note };
  };

  /* ---------------------------------------------------------------- uplinks, ports, radio, GPS, boards */

  app.post("/api/v1/devices/:id/uplink", async (req) => {
    const r = await reach(req, "uplink.use");
    const b = parse(uplinkUseBodySchema, req.body);
    const name = b.name === "auto" ? "auto" : uplinkName(b.name);
    if (!name) throw badRequest(`'${b.name}' is not an uplink`);
    await r.ask({ name }, 15_000);
    await r.note("device.uplink", name === "auto" ? "chooses its uplink by itself again" : `uses the uplink ${name} now`, { name });
    void ctx.live.pushDevice(r.id);
    return {};
  });

  app.post("/api/v1/devices/:id/uplink/fault", async (req) => {
    const r = await reach(req, "uplink.fault");
    const b = parse(uplinkFaultBodySchema, req.body);
    const name = uplinkName(b.name);
    if (!name) throw badRequest(`'${b.name}' is not an uplink`);
    await r.ask({ ...b, name }, 15_000);
    await r.note("device.uplink.fault", b.fault === "none" ? `test fault of ${name} ended` : `test: ${name} without ${b.fault} for ${b.seconds} s`, { ...b, name });
    return {};
  });

  app.post("/api/v1/devices/:id/port/look", async (req): Promise<PortLookResult> => {
    const r = await reach(req, "port.look");
    return portLookResultSchema.parse(await r.ask({}, 20_000));
  });

  app.post("/api/v1/devices/:id/radio/survey", async (req): Promise<SurveyResult> => {
    const r = await reach(req, "radio.survey");
    const { band } = parse(radioSurveyBodySchema, req.body);
    return surveyResultSchema.parse(await r.ask({ band }, 30_000));
  });

  app.post("/api/v1/devices/:id/gps/look", async (req): Promise<GpsState> => {
    const r = await reach(req, "gps.look");
    return gpsStateSchema.parse(await r.ask({}, 15_000));
  });

  /** "Try again": what a board refused, or went back from, is sent to it once more. */
  app.post("/api/v1/devices/:id/usb/apply", async (req) => {
    const r = await reach(req, "usb.apply");
    const serial = parse(usbApplyBodySchema, req.body ?? {}).serial?.toUpperCase();
    await r.ask(serial ? { serial } : {}, 15_000);
    await r.note("device.usb.apply", `tries the settings again on ${serial ? `the board ${serial}` : "its boards"}`, { serial: serial ?? null });
    return {};
  });

  /** The unit that is board [serial] on the device's USB. */
  const boardOf = async (req: FastifyRequest, id: string) => {
    const serial = ((req.params as { serial?: string }).serial ?? "").replace(/[^0-9A-Fa-f]/g, "").toUpperCase();
    if (serial.length !== 12) throw notFound("no such board");
    if (!(await getDeviceRow(ctx.db, id))) throw notFound("no such device");
    const row = await one<{ id: string }>(ctx.db,
      `SELECT id FROM nodes WHERE via_device_id = $1 AND (upper(regexp_replace(via_serial, '[^0-9A-Fa-f]', '', 'g')) = $2 OR factory_mac = $3)
        ORDER BY via_serial IS NULL LIMIT 1`, [id, serial, normMac(serial)]);
    const n = row && (await getNodeRow(ctx.db, row.id));
    if (!n) throw notFound("this board isn't on the device's USB, or its login isn't known yet");
    return { n, serial };
  };

  /**
   * The HaLow networks the board hears (HaLowRouter's GET /api/scan/halow, up to 45 s). A device that isn't approved for the unit asks
   * with the login it keeps itself (it may have it by its mark, services/boardLogins.ts); what it says then isn't kept for the map.
   */
  app.post("/api/v1/devices/:id/boards/:serial/halow-scan", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    requireRole(req, "operator");
    const { n } = await boardOf(req, idParam(req));
    const call = { method: "GET" as const, path: "/api/scan/halow", query: {}, timeoutMs: 45_000 };
    if (n.via_approved) {
      const res = await nodeJson(ctx.agents, ctx.ring, ctx.db, n, call, ctx.log);
      await storeScan(ctx.db, n.id, res);
      return res;
    }
    const r = await nodeHttp(ctx.agents, ctx.ring, n, call);
    if (r.status === 401) throw conflict(`${n.via_device_name ?? "the device"} has no login that this board takes: give it one on its page here, or type it on its own page`);
    if (r.status >= 400) throw new HttpError(502, "device_error", `the board answered ${r.status}: ${(r.body ?? "").slice(0, 300)}`);
    try {
      return JSON.parse(r.body ?? "") as unknown;
    } catch {
      throw new HttpError(502, "device_error", "the board's answer can't be read");
    }
  });

  app.get("/api/v1/devices/:id/boards/:serial/halow-channels", async (req): Promise<HalowChannels> => {
    requireRole(req, "viewer");
    const id = idParam(req);
    const { n, serial } = await boardOf(req, id);
    let { region } = parse(boardChannelsQuerySchema, req.query);
    if (!region) {
      const c = ((await latestRow(ctx.db, "device", id))?.config ?? {}) as Record<string, unknown>;
      const links = (Array.isArray(c["usbLinks"]) ? c["usbLinks"] : []) as { serial?: unknown; halow?: { region?: unknown } | null }[];
      region = [links.find((l) => l.serial === serial)?.halow?.region, readEsp32(c).halowRegion].find((x): x is string => typeof x === "string" && /^[A-Z]{2}$/.test(x));
    }
    if (!region) throw badRequest("choose the HaLow region first");
    return halowChannels(ctx, n, region, true);
  });

  /* ---------------------------------------------------------------- the SD card */

  app.get("/api/v1/devices/:id/storage", async (req): Promise<StorageList> => {
    const r = await reach(req, "storage.list");
    const q = parse(storageListQuerySchema, req.query);
    return storageListResultSchema.parse(await r.ask({ ...q }, 20_000));
  });

  app.get("/api/v1/devices/:id/storage/file", async (req, reply) => {
    const r = await reach(req, "storage.read");
    const { path } = parse(storageFileQuerySchema, req.query);
    if (isTrackPath(path) && !hasRole(r.me, "admin")) throw forbidden("only admins read where the device was");
    const piece = async (offset: number, length: number) => {
      const p = storageReadResultSchema.parse(await r.ask({ path, offset, length }, 30_000));
      const data = Buffer.from(p.data, "base64");
      if (data.length > length || (!data.length && offset < p.size)) throw new HttpError(502, "device_error", `the device sent ${data.length} bytes of the file instead of ${length}`);
      return { size: p.size, data };
    };
    const first = await piece(0, STORAGE_PIECE_BYTES);
    const size = first.size;
    if (size > FILE_MAX) throw new HttpError(413, "too_large", `the file has ${Math.round(size / 1048576)} MB: at most ${FILE_MAX / 1048576} MB come this way; take the card out for it`);
    // a log file grows while it is read: it ends where it ended at the start
    const body = async function* () {
      yield first.data.subarray(0, size);
      for (let at = first.data.length; at < size;) {
        const { data } = await piece(at, Math.min(STORAGE_PIECE_BYTES, size - at));
        yield data;
        at += data.length;
      }
    };
    await r.note("device.storage.read", `downloaded ${path} from the SD card`, { path, size });
    const name = (path.split("/").pop() ?? "file").replace(/[^A-Za-z0-9._-]+/g, "_");
    return reply.header("content-type", "application/octet-stream").header("content-length", size).header("cache-control", "no-store")
      .header("content-disposition", `attachment; filename="${name}"`).send(Readable.from(body(), { objectMode: false }));
  });

  app.delete("/api/v1/devices/:id/storage/file", async (req) => {
    const r = await reach(req, "storage.delete");
    const { path } = parse(storageFileQuerySchema, req.query);
    await r.ask({ path }, 20_000);
    await r.note("device.storage.delete", `deleted ${path} on the SD card`, { path });
    return {};
  });

  const card = (path: "eject" | "mount", op: Esp32Op, done: string) =>
    app.post(`/api/v1/devices/:id/storage/${path}`, async (req) => {
      const r = await reach(req, op);
      await r.ask({}, 30_000);
      await r.note(`device.storage.${path}`, done);
      void ctx.live.pushDevice(r.id);
      return {};
    });
  card("eject", "storage.eject", "the SD card can be taken out");
  card("mount", "storage.mount", "uses the SD card again");

  app.post("/api/v1/devices/:id/storage/format", async (req) => {
    const r = await reach(req, "storage.format");
    const b = parse(storageFormatBodySchema, req.body);
    await r.ask({ confirm: b.confirm }, 120_000);
    await r.note("device.storage.format", "formatted the SD card: everything on it is gone");
    void ctx.live.pushDevice(r.id);
    return {};
  });

  /* ---------------------------------------------------------------- where it was */

  app.get("/api/v1/devices/:id/track", async (req): Promise<{ points: DeviceTrackPoint[] }> => {
    requireRole(req, "viewer");
    const id = idParam(req);
    if (!(await getDeviceRow(ctx.db, id))) throw notFound("no such device");
    const q = parse(z.object({ from: z.union([z.string(), z.number()]).optional(), to: z.union([z.string(), z.number()]).optional() }), req.query);
    const to = parseTime(q.to, new Date());
    const from = parseTime(q.from, new Date(to.getTime() - 86_400_000));
    if (from >= to) throw badRequest("from must be before to");
    if (to.getTime() - from.getTime() > 31 * 86_400_000) throw badRequest("at most 31 days");
    // evenly thinned out: every n-th report
    const rows = await many<{ t: Date; lat: number; lon: number }>(ctx.db,
      `SELECT t, lat, lon FROM (
         SELECT time AS t, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon, row_number() OVER (ORDER BY time) AS i, count(*) OVER () AS n
           FROM phone_samples WHERE device_id = $1 AND time >= $2 AND time < $3 AND location IS NOT NULL) s
        WHERE (i - 1) % greatest(1, ceil(n / $4::float8)::int) = 0 OR i = n ORDER BY t`, [id, from, to, TRACK_MAX]);
    return { points: rows.map((r) => ({ t: iso(r.t)!, lat: r.lat, lon: r.lon, accM: null })) };
  });
}
