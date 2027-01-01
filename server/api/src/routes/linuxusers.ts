/*
 * SegAP's accounts on Linux boards and their passwords (API.md "SegAP passwords on Linux boards"): every user sees their
 * state, only admins set or cancel. The generated passwords are in the POST's answer only.
 */
import type { FastifyInstance } from "fastify";
import { linuxPasswordsSchema, linuxUserSchema, type LinuxBoardView, type LinuxPasswordsResult } from "@segap/shared";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { idParam, notFound, parse } from "../http.js";
import { getDeviceRow } from "../services/devices.js";
import { cancelPassword, linuxBoards, requestPasswords } from "../services/linuxusers.js";

export function linuxUserRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/api/v1/linux-passwords", async (req): Promise<{ boards: LinuxBoardView[] }> => {
    requireRole(req, "viewer");
    return { boards: await linuxBoards(ctx.db) };
  });

  /** `board`: null for a phone or an OpenWrt router. */
  app.get("/api/v1/devices/:id/linux-passwords", async (req): Promise<{ board: LinuxBoardView | null }> => {
    requireRole(req, "viewer");
    const id = idParam(req);
    if (!(await getDeviceRow(ctx.db, id))) throw notFound("no such device");
    return { board: (await linuxBoards(ctx.db, id))[0] ?? null };
  });

  app.post("/api/v1/linux-passwords", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply): Promise<LinuxPasswordsResult> => {
    const me = requireRole(req, "admin");
    void reply.header("cache-control", "no-store");
    const b = parse(linuxPasswordsSchema, req.body);
    return requestPasswords(ctx, me, b.deviceIds, b.users, req.ip);
  });

  app.delete("/api/v1/devices/:id/linux-passwords/:user", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req).toLowerCase(); // as the database writes it: the queues and connections go by it
    const user = linuxUserSchema.safeParse((req.params as { user: string }).user);
    if (!user.success) throw notFound("no such account");
    await cancelPassword(ctx, me, id, user.data, req.ip);
    return {};
  });
}
