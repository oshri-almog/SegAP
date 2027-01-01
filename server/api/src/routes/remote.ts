/*
 * Looking after a SegAP board (ESP32, from 0.2.1) from a distance, admins only, 20 requests a minute each, audited:
 * one command of its console, its crash dump, a firmware image from this server, and keeping or leaving a firmware on
 * trial (PROTOCOL.md "Remote access"). The board decides what its console does for the server, and says through its
 * capabilities what is on: console and images only while "Remote access for tests" is on at its own setup page. A dump
 * and a console's answer may hold secrets: they go to the admin who asked and are neither stored nor logged here.
 */
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  BLOB_MAX_BYTES, CAP_CONSOLE, CAP_COREDUMP, CAP_INSTALL, CAP_NODE_BLOB, CAP_TRIAL, consoleResultSchema, consoleSchema, COREDUMP_PIECE_BYTES,
  coredumpResultSchema, inspectSegapImage, softwareImageQuerySchema, type ConsoleResult, type CrashInfo, type SoftwareImageResult,
} from "@segap/shared";
import { z } from "zod";
import { audit } from "../audit.js";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { badRequest, conflict, HttpError, idParam, notFound, parse } from "../http.js";
import { getDeviceRow } from "../services/devices.js";
import { blobIdFor, dropBlob, ensureBytes } from "../services/images.js";

/** What a console line may show in the audit log: nothing after a word that announces a secret ("password=x", "key x"). */
export const auditedLine = (line: string): string => line.replace(/(pass|psk|secret|token|key).+$/i, "$1…");

const SWITCH = "switch on \"Remote access for tests\" on the board's own setup page (it needs SegAP 0.2.1 or newer there)";
const OLD = "update SegAP on it (0.2.1 or newer)";
/** Devices an image is on its way to. */
const installing = new Set<string>();

export function remoteRoutes(app: FastifyInstance, ctx: Ctx) {
  const limit = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

  const reach = async (req: FastifyRequest, cap: string, what: string, how: string) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const d = await getDeviceRow(ctx.db, id);
    if (!d) throw notFound("no such device");
    const conn = ctx.agents.get(id);
    if (!conn) throw new HttpError(423, "offline", "the device is not connected");
    if (!conn.caps.includes(cap)) throw conflict(`${d.name} doesn't ${what}: ${how}`);
    return { me, id, d, conn };
  };
  /** Runs [fn] and writes it into the audit log, also when it fails. */
  const noted = async <T>(req: FastifyRequest, r: { me: { id: string }; id: string }, action: string, summary: string, details: Record<string, unknown>,
    fn: () => Promise<T>): Promise<T> => {
    const note = (ok: boolean, error?: string) => audit(ctx.db, { userId: r.me.id, action, targetType: "device", targetId: r.id,
      summary: ok ? summary : `${summary}: failed (${error})`, details: { ...details, ok }, ip: req.ip });
    let out: T;
    try {
      out = await fn();
    } catch (e) {
      await note(false, (e as Error).message);
      throw e;
    }
    await note(true);
    return out;
  };

  app.post("/api/v1/devices/:id/console", limit, async (req, reply): Promise<ConsoleResult> => {
    const r = await reach(req, CAP_CONSOLE, "take console commands from the server", SWITCH);
    const b = parse(consoleSchema, req.body);
    const timeoutMs = b.timeoutMs ?? 10_000;
    void reply.header("cache-control", "no-store");
    return noted(req, r, "device.console", `${r.d.name}: console: ${auditedLine(b.line)}`, { dangerous: b.dangerous === true }, async () =>
      consoleResultSchema.parse(await ctx.agents.request(r.id, "diag.console",
        { line: b.line, timeoutMs, ...(b.dangerous ? { dangerous: true } : {}) }, timeoutMs + 5_000)));
  });

  const dump = async (id: string, piece?: { offset: number; length: number }) =>
    coredumpResultSchema.parse(await ctx.agents.request(id, "diag.coredump", { ...piece }, 30_000));
  const crashInfo = (c: z.infer<typeof coredumpResultSchema>): CrashInfo => ({
    size: c.size, version: c.version ?? null, elfSha: c.elfSha ?? null, task: c.task ?? null, reason: c.reason ?? null,
    pc: typeof c.pc === "number" ? `0x${c.pc.toString(16)}` : c.pc ?? null,
  });

  /** What crashed; with `?data=1` the dump itself, as it lies in the board's flash. */
  app.get("/api/v1/devices/:id/crash", limit, async (req, reply) => {
    const r = await reach(req, CAP_COREDUMP, "report crash dumps", OLD);
    void reply.header("cache-control", "no-store");
    const info = await dump(r.id);
    if ((req.query as { data?: string }).data !== "1") return crashInfo(info);
    if (!info.size) throw notFound("no crash dump is stored on this board");
    if (info.size > BLOB_MAX_BYTES) throw new HttpError(502, "device_error", `the board says its crash dump has ${info.size} bytes: too many`);
    const data = await noted(req, r, "device.crash.download", `${r.d.name}: downloaded the crash dump (it holds the board's memory, passwords included)`,
      { size: info.size, elfSha: info.elfSha ?? null }, async () => {
        const parts: Buffer[] = [];
        for (let at = 0; at < info.size;) {
          const length = Math.min(COREDUMP_PIECE_BYTES, info.size - at);
          const p = await dump(r.id, { offset: at, length });
          const b = Buffer.from(p.data ?? "", "base64");
          if (p.size !== info.size) throw new HttpError(502, "device_error", "the crash dump changed while it was read: try again");
          if (!b.length || b.length > length) throw new HttpError(502, "device_error", `the board sent ${b.length} bytes of its crash dump instead of ${length}`);
          parts.push(b);
          at += b.length;
        }
        return Buffer.concat(parts);
      });
    const name = `${r.d.name}-${info.version ?? "crash"}-${(info.elfSha ?? "").slice(0, 16)}.coredump`.replace(/[^A-Za-z0-9._-]+/g, "_");
    return reply.header("content-type", "application/octet-stream").header("content-disposition", `attachment; filename="${name}"`).send(data);
  });

  app.delete("/api/v1/devices/:id/crash", limit, async (req) => {
    const r = await reach(req, CAP_COREDUMP, "report crash dumps", OLD);
    await noted(req, r, "device.crash.erase", `${r.d.name}: erased the crash dump`, {}, () => ctx.agents.request(r.id, "diag.coredump", { erase: true }, 30_000));
    return {};
  });

  /**
   * The image in the body on the board: checked here, handed over in pieces, then checked again by the board, which
   * restarts onto it on trial. Answers when the board took it (GET .../software/status says how the trial goes).
   */
  app.post("/api/v1/devices/:id/software/image", { ...limit, bodyLimit: BLOB_MAX_BYTES + 1 }, async (req): Promise<SoftwareImageResult> => {
    const r = await reach(req, CAP_INSTALL, "take firmware from the server", SWITCH);
    if (!r.conn.caps.includes(CAP_NODE_BLOB)) throw conflict(`${r.d.name} has no room for a firmware image right now: try again later, or restart it`);
    const q = parse(softwareImageQuerySchema, req.query);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest("no image: send the .bin file as the request body (application/octet-stream)");
    const data = req.body;
    const info = inspectSegapImage(data, r.d.arch);
    if (info.problems.length) throw badRequest(info.problems.join("; "), info.problems);
    if (installing.has(r.id)) throw conflict(`an image is on its way to ${r.d.name} already`);
    installing.add(r.id);
    const sha256 = createHash("sha256").update(data).digest("hex");
    const img = { size: data.length, sha256 };
    const blobId = blobIdFor(img, "segap");
    try {
      return await noted(req, r, "device.segapd.install", `${r.d.name}: SegAP ${r.d.app_version ?? "?"} → ${info.version} from ${q.filename ?? "an uploaded file"}`,
        { ...img, version: info.version, from: r.d.app_version, project: info.project, elfSha: info.elfSha, holdMin: q.holdMin }, async () => {
          await ensureBytes(ctx.agents, r.id, { ...img, piece: async (at, n) => data.subarray(at, at + n) }, blobId, ctx.log);
          try {
            await ctx.agents.request(r.id, "segapd.install", { blobId, ...img, version: info.version, holdMin: q.holdMin }, 90_000);
          } catch (e) {
            await dropBlob(ctx.agents, r.id, blobId);
            throw e;
          }
          return { version: info.version, sha256, elfSha: info.elfSha };
        });
    } finally {
      installing.delete(r.id);
    }
  });

  app.post("/api/v1/devices/:id/software/confirm", limit, async (req) => {
    const r = await reach(req, CAP_TRIAL, "take this from the server", OLD);
    await noted(req, r, "device.segapd.confirm", `${r.d.name}: keeps SegAP ${r.d.app_version ?? "?"}`, {}, () => ctx.agents.request(r.id, "segapd.confirm", {}, 30_000));
    return {};
  });

  app.post("/api/v1/devices/:id/software/back", limit, async (req) => {
    const r = await reach(req, CAP_TRIAL, "take this from the server", OLD);
    await noted(req, r, "device.segapd.back", `${r.d.name}: goes back from SegAP ${r.d.app_version ?? "?"} to the firmware before it`, {},
      () => ctx.agents.request(r.id, "segapd.back", {}, 60_000));
    return {};
  });
}
