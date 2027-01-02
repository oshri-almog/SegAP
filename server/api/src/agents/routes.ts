/*
 * Agent side: POST /agent/v1/enroll and the WebSocket GET /agent/v1/ws (server/PROTOCOL.md). Enrollment itself is
 * agents/enroll.ts (also behind the public endpoint, publicEnroll.ts).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { agentMessageSchema, enrollRequestSchema, PROTO_VERSION, SERVER_FEATURES, type AgentMessage, type Welcome } from "@segap/shared";
import { audit } from "../audit.js";
import { originAllowed } from "../auth.js";
import { background } from "../background.js";
import type { Ctx } from "../context.js";
import { sha256 } from "../crypto.js";
import { exec, one } from "../db.js";
import { revokeEnrollKeyAtHello } from "../enrollKeys.js";
import { HttpError, parse } from "../http.js";
import { onLoginWanted, onReport } from "../services/boardLogins.js";
import { phoneConfigProblem, storeRevision, syncDeviceConfig } from "../services/configs.js";
import { deliverShare } from "../services/policy.js";
import { atHello } from "../services/addressing.js";
import { atHello as setAtHello, noteDeviceConfig, reapplyPolicySoon, syncDevice, waitsForDevice } from "../services/configsets.js";
import { atHello as schedulesAtHello } from "../services/schedules.js";
import { getSettings } from "../services/settings.js";
import { onBoardEvent } from "../services/usbprep.js";
import { onConfirmDelivered } from "../services/arm.js";
import { onUpdatesLook, onUpdatesWanted, writeUpdateDefault } from "../services/updates.js";
import { linuxAtHello, linuxUsersChanged } from "../services/linuxusers.js";
import { tsNodes } from "../tsnodes.js";
import { enrollDevice } from "./enroll.js";
import { AgentConnection } from "./hub.js";

declare module "fastify" {
  interface FastifyRequest {
    agentDeviceId?: string;
    /** sha256 of the device token checked before the upgrade; `hello` checks it again. */
    agentTokenHash?: Buffer;
  }
}

/** In `welcome`. What an agent may count on is in `features`. */
const SERVER_VERSION = "0.1.0";
const HELLO_TIMEOUT_MS = 10_000;
/** PROTOCOL.md: a ping every 30 s; no frame (pong or message) for 90 s = a dead connection. */
const PING_MS = 30_000;
const DEAD_MS = 90_000;

export function agentRoutes(app: FastifyInstance, ctx: Ctx) {
  app.post("/agent/v1/enroll", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = parse(enrollRequestSchema, req.body);
    // the token (and for a router without Tailscale its key) is in this answer only
    void reply.header("cache-control", "no-store");
    return enrollDevice(ctx, body, { ip: req.ip, via: "tailnet" });
  });

  app.get("/agent/v1/ws", {
    websocket: true,
    preValidation: async (req: FastifyRequest) => {
      // phones send no Origin; a browser page (which does) has no business here
      if (!originAllowed(req.headers.origin, ctx.cfg, false)) throw new HttpError(403, "forbidden", "cross-origin WebSocket refused");
      const h = req.headers.authorization ?? "";
      const m = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(h);
      if (!m) throw new HttpError(401, "unauthenticated", "missing device token");
      const tokenHash = sha256(m[1]!);
      const d = await one<{ id: string }>(ctx.db, "SELECT id FROM devices WHERE token_hash = $1 AND deleted_at IS NULL", [tokenHash]);
      if (!d) throw new HttpError(401, "unauthenticated", "unknown or revoked device token");
      req.agentDeviceId = d.id;
      req.agentTokenHash = tokenHash;
    },
  }, (socket: WebSocket, req: FastifyRequest) => {
    new AgentSession(ctx, req.agentDeviceId!, req.agentTokenHash!, socket, req.ip).start();
  });
}

class AgentSession {
  private conn: AgentConnection;
  private helloTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastFrame = Date.now();
  private registered = false;
  private helloStarted = false;
  private welcomed = false;
  private closed = false;
  private lastSeq: number | null = null;
  /** The device's own time of the last report stored. */
  private lastTime = 0;
  /** devices.connected_at as this connection's `hello` set it: a newer connection of the phone sets another. */
  private connectedAt: string | null = null;
  /** What the server's log calls it: "router" (platform openwrt) once `hello` said so, else "device". */
  private word = "device";

  constructor(private ctx: Ctx, private deviceId: string, private tokenHash: Buffer, private socket: WebSocket, private ip: string) {
    this.conn = new AgentConnection(deviceId, socket);
  }

  /** The socket closed or is closing (kicked, replaced, asked to reconnect). */
  private get gone() {
    return this.closed || this.socket.readyState !== this.socket.OPEN;
  }

  start() {
    // until `hello` registers it, a revocation (kick) must still reach this socket
    this.ctx.agents.addPending(this.conn);
    this.helloTimer = setTimeout(() => this.socket.close(4002, "no hello"), HELLO_TIMEOUT_MS);
    this.socket.on("pong", () => { this.lastFrame = Date.now(); });
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastFrame > DEAD_MS) {
        this.ctx.log.info({ deviceId: this.deviceId }, `${this.word} connection silent for 90 s: closing`);
        this.socket.terminate();
        return;
      }
      try {
        this.socket.ping();
      } catch {
        /* closing */
      }
    }, PING_MS);
    this.socket.on("message", (raw, isBinary) => {
      this.lastFrame = Date.now();
      if (isBinary) return;
      background(this.ctx.log, "agent message failed", this.onText(raw.toString()), { deviceId: this.deviceId });
    });
    this.socket.on("close", () => background(this.ctx.log, "agent close handling failed", this.onClose(), { deviceId: this.deviceId }));
    this.socket.on("error", () => {});
  }

  private async onText(text: string) {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return;
    }
    const r = agentMessageSchema.safeParse(json);
    if (!r.success) {
      const t = (json as { t?: unknown })?.t;
      this.ctx.log.warn({ deviceId: this.deviceId, t, issues: r.error.issues.slice(0, 5) }, "invalid agent message");
      // a malformed answer must still settle its request
      const id = (json as { id?: unknown })?.id;
      if (t === "res" && typeof id === "string") this.conn.settle(id, false, undefined, { code: "failed", message: `malformed answer from the ${this.word}` });
      return;
    }
    const m = r.data;
    if (!this.registered && m.t !== "hello") return;
    await this.handle(m);
  }

  private async handle(m: AgentMessage) {
    const { ctx } = this;
    switch (m.t) {
      case "hello": {
        if (this.registered || this.helloStarted) return;
        this.helloStarted = true;
        if (this.helloTimer) clearTimeout(this.helloTimer);
        try {
          await this.hello(m);
        } catch (e) {
          // the phone waits for a welcome that will not come: let it reconnect
          if (!this.welcomed) this.socket.close(1011, "server error");
          throw e;
        }
        return;
      }
      case "tel": {
        // a resend of something already stored: not when it is far below (a reinstalled app) or newer than the last one
        // stored (a router that could not save its counter: a full flash, a power cut)
        if (this.lastSeq !== null && m.seq <= this.lastSeq && this.lastSeq - m.seq < 1000 && m.time <= this.lastTime) return;
        this.lastSeq = m.seq;
        this.lastTime = m.time;
        const res = await ctx.ingest.enqueue(this.deviceId, () => ctx.ingest.ingest(this.deviceId, m, true));
        await exec(ctx.db, "UPDATE devices SET last_seq = $2 WHERE id = $1", [this.deviceId, m.seq]);
        void ctx.live.pushDevice(this.deviceId);
        void ctx.live.pushNodes(res.nodeIds);
        ctx.live.broadcast({ type: "telemetry", deviceId: this.deviceId, at: new Date(m.time).toISOString() });
        // per-network Tailscale nodes (every live report, none included: episodes end when a node is not reported) and
        // their automatic login (tsnodes.ts), never awaited here
        tsNodes(ctx).onTelemetry(this.deviceId, m.ts ?? []);
        // the access policy's grants name an ESP32 device's subnets, which it picks itself
        if (res.segmentsMoved) reapplyPolicySoon(ctx, null);
        background(ctx.log, "giving a unit's login failed", onReport(ctx, this.deviceId, m.rc32), { deviceId: this.deviceId });
        return;
      }
      case "tel.batch": {
        for (const item of m.items) {
          await ctx.ingest.enqueue(this.deviceId, () => ctx.ingest.ingest(this.deviceId, { ...item, t: undefined } as never, false));
        }
        return;
      }
      case "evt": {
        if (m.kind === "config.changed") {
          const rev = typeof m.data["rev"] === "string" ? m.data["rev"] : null;
          const config = m.data["config"];
          // a config the server cannot read (not a SegAP config.json) is not stored: it would break the device's
          // summary (profile and network names) for every user until a good one replaced it
          const problem = rev && config !== undefined ? phoneConfigProblem(config) : null;
          if (problem) {
            ctx.log.warn({ deviceId: this.deviceId, problem }, `ignored a configuration from the ${this.word}`);
          } else if (rev && config && typeof config === "object") {
            const stored = await storeRevision(ctx.db, ctx.ring, "device", this.deviceId, rev, config as Record<string, unknown>, "device", null, null);
            await exec(ctx.db, "UPDATE devices SET config_rev = $2 WHERE id = $1", [this.deviceId, rev]);
            // the trial of its setup page that kept it from taking its set is over
            const waited = await waitsForDevice(ctx.db, this.deviceId);
            if (stored) {
              await audit(ctx.db, { userId: null, action: "device.config.local", targetType: "device", targetId: this.deviceId,
                summary: `configuration changed on the ${this.word}` });
              // a change of its config set's items is drift, put back at the next round (CONFIG-SETS.md 1.4)
              background(ctx.log, "config set drift check failed", noteDeviceConfig(ctx, this.deviceId), { deviceId: this.deviceId });
            }
            if (waited) background(ctx.log, "config set sync failed", syncDevice(ctx, this.deviceId, { manual: false, userId: null }), { deviceId: this.deviceId });
          }
        } else if (m.kind === "rc32.prepared" || m.kind === "rc32.config.changed") {
          // the RC32 on its USB (HaLowRouter management over USB): never awaited by the socket's other messages' order
          background(ctx.log, `could not handle ${m.kind}`, onBoardEvent(ctx, this.deviceId, m.kind, m.data), { deviceId: this.deviceId });
        } else if (m.kind === "rc32.login.wanted") {
          background(ctx.log, "a login request failed", onLoginWanted(ctx, this.deviceId, m.data), { deviceId: this.deviceId });
        } else if (m.kind === "updates.look") {
          background(ctx.log, "could not offer firmware", onUpdatesLook(ctx, this.conn, m.data), { deviceId: this.deviceId });
        } else if (m.kind === "updates.wanted") {
          background(ctx.log, "could not hand firmware over", onUpdatesWanted(ctx, this.conn, m.data), { deviceId: this.deviceId });
        } else if (m.kind === "node.confirm.delivered") {
          // the agent delivered confirms the server signed in advance while it had lost the server (services/arm.ts)
          background(ctx.log, "could not handle delivered confirms", onConfirmDelivered(ctx, this.deviceId, m.data), { deviceId: this.deviceId });
        } else if (m.kind === "linux.users.changed") {
          // a password of SegAP's accounts changed on a Linux board, or whether it takes them from this server
          background(ctx.log, "could not handle a board's accounts", linuxUsersChanged(ctx, this.conn, m.data), { deviceId: this.deviceId });
        }
        void ctx.live.pushDevice(this.deviceId);
        return;
      }
      case "res": {
        this.conn.settle(m.id, m.ok, m.data, m.error ? { code: m.error.code, message: m.error.message, details: m.error.details } : undefined);
        return;
      }
    }
  }

  /** `hello`: registers the connection unless the device was removed meanwhile, then sends `welcome`. */
  private async hello(m: Extract<AgentMessage, { t: "hello" }>) {
    const { ctx } = this;
    if (m.proto !== PROTO_VERSION) {
      this.socket.close(4003, `protocol ${m.proto} not supported (server speaks ${PROTO_VERSION})`);
      return;
    }
    this.conn.caps = m.caps;
    // the device may have been removed (or its token replaced) since the upgrade
    const row = await one<{ name: string; last_seq: number | null; last_time: number | null; connected_at: string; platform: string }>(ctx.db,
      `UPDATE devices SET online = true, connected_at = now(), last_seen_at = now(), app_version = $2, app_code = $3,
              model = coalesce($4, model), android = coalesce($5, android), root = coalesce($6, root), caps = $7,
              os = coalesce($9, os), arch = coalesce($10, arch), mac = coalesce($11, mac)
        WHERE id = $1 AND deleted_at IS NULL AND token_hash = $8 RETURNING name, last_seq, (last_tel->>'time')::float8 AS last_time, connected_at::text AS connected_at, platform`,
      // the platform is the enrollment's: a hello never changes it (it decides who may get Tailscale keys)
      [this.deviceId, m.app.version, m.app.code ?? null, m.device.model ?? null, m.device.android ?? null, m.device.root ?? null, m.caps,
        this.tokenHash, m.device.os ?? null, m.device.arch ?? null, m.device.mac?.toLowerCase() ?? null]);
    if (!row) {
      this.socket.close(4001, "revoked");
      return;
    }
    this.word = row.platform === "openwrt" ? "router" : "device";
    if (this.gone) {
      // closed (or kicked) while the UPDATE ran: not registered, and offline again unless a newer hello took over
      await exec(ctx.db, "UPDATE devices SET online = false WHERE id = $1 AND connected_at = $2::timestamptz", [this.deviceId, row.connected_at]);
      void ctx.live.pushDevice(this.deviceId);
      return;
    }
    ctx.agents.removePending(this.conn);
    this.lastSeq = row.last_seq;
    this.lastTime = row.last_time ?? 0;
    this.connectedAt = row.connected_at;
    this.registered = true;
    ctx.agents.add(this.conn);
    const s = await getSettings(ctx.db);
    const welcome: Welcome = {
      t: "welcome", deviceId: this.deviceId, name: row.name, time: Date.now(),
      telemetry: { intervalS: s.telemetry.intervalS, watchIntervalS: s.telemetry.watchIntervalS, location: s.telemetry.location },
      server: { version: SERVER_VERSION, features: [...SERVER_FEATURES] },
    };
    this.socket.send(JSON.stringify(welcome));
    this.welcomed = true;
    void ctx.live.pushDevice(this.deviceId);
    ctx.log.info({ deviceId: this.deviceId, platform: row.platform, app: m.app.version, ip: this.ip }, `${this.word} connected`);
    // the phone's tailnet address and machine, for Admin -> Tailscale (it connects through `tailscale serve`)
    background(ctx.log, "tailnet lookup failed", ctx.tailscale?.notePhone(this.deviceId, this.ip) ?? Promise.resolve(), { deviceId: this.deviceId });
    // P5b: a router that enrolled without Tailscale is on the tailnet now: its enrollment key has done its job
    background(ctx.log, "revoking the enrollment key failed", revokeEnrollKeyAtHello(ctx, this.deviceId, this.ip), { deviceId: this.deviceId });
    // a Linux board: the state of SegAP's accounts, and the passwords waiting for it
    background(ctx.log, "a board's accounts failed", linuxAtHello(ctx, this.conn, m.linuxUsers), { deviceId: this.deviceId });
    // fetch the config when the server's copy is not the phone's
    const latest = await one<{ rev: string }>(ctx.db, "SELECT rev FROM device_configs WHERE device_id = $1 ORDER BY id DESC LIMIT 1", [this.deviceId]);
    const deviceId = this.deviceId;
    // then its networks into its address block (ADDRESS-PLAN.md), then its config set (CONFIG-SETS.md 1.4) and the
    // schedule edges it missed, then the default for automatic updates if it waits for that, then its access policy share when the applied policy has one it doesn't have yet (it
    // was offline)
    const deliver = () => atHello(ctx, deviceId)
      .catch((e) => ctx.log.warn({ err: e, deviceId }, "address plan failed"))
      .then(() => setAtHello(ctx, deviceId))
      .catch((e) => ctx.log.warn({ err: e, deviceId }, "config set sync failed"))
      .then(() => schedulesAtHello(ctx, deviceId))
      .catch((e) => ctx.log.warn({ err: e, deviceId }, "schedule catch-up failed"))
      .then(() => writeUpdateDefault(ctx, deviceId))
      .catch((e) => ctx.log.warn({ err: e, deviceId }, "writing the default for automatic updates failed"))
      .then(() => deliverShare(ctx, deviceId, m.caps))
      .catch((e) => ctx.log.warn({ err: e, deviceId }, "access policy share failed"));
    if (m.caps.includes("config") && (!latest || (m.configRev && latest.rev !== m.configRev))) {
      syncDeviceConfig(ctx.db, ctx.ring, ctx.agents, deviceId)
        .then(() => ctx.live.pushDevice(deviceId))
        .then(deliver, (e) => ctx.log.warn({ err: e, deviceId }, "config sync failed"));
    } else {
      void deliver();
    }
  }

  private async onClose() {
    this.closed = true;
    if (this.helloTimer) clearTimeout(this.helloTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.ctx.agents.removePending(this.conn);
    if (!this.registered) return;
    if (this.ctx.agents.remove(this.conn)) {
      // The reports this socket sent are ingested first, while the phone still counts as online: one ingested after
      // it is marked offline would give the phone back the units it reports (their route), and through a phone
      // that is offline nobody makes admin calls to them until another phone's report takes them. Queued behind
      // those reports, this resolves once the last one is ingested.
      await this.ctx.ingest.enqueue(this.deviceId, async () => {});
      // not when the phone connected again meanwhile: its newer `hello` set another connected_at
      const n = await exec(this.ctx.db,
        "UPDATE devices SET online = false, last_seen_at = now() WHERE id = $1 AND connected_at = $2::timestamptz",
        [this.deviceId, this.connectedAt]).catch(() => 0);
      void this.ctx.live.pushDevice(this.deviceId);
      tsNodes(this.ctx).onDisconnect(this.deviceId);
      if (n) this.ctx.log.info({ deviceId: this.deviceId }, `${this.word} disconnected`);
    }
  }
}
