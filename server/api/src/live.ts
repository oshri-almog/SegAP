/*
 * The UI's live WebSocket: pushes device/node summaries and audit entries, keeps watched phones fast, and
 * lives only as long as the session it was opened with.
 */
import type { LiveMessage } from "@segap/shared";
import { z } from "zod";
import type { AgentHub } from "./agents/hub.js";
import { many, one, type Db } from "./db.js";
import { hasRole, type UserRow } from "./auth.js";
import { uuidSchema } from "./http.js";
import { loginRequests } from "./services/boardLogins.js";
import { deviceSummary } from "./services/devices.js";
import { nodeSummary } from "./services/nodes.js";

/** Close code of a live socket whose session ended (logout, expiry, password change, disabled or deleted user). */
export const LIVE_SESSION_ENDED = 4401;
/** How often every open live socket's session is checked again. */
export const LIVE_RECHECK_MS = 30_000;

export interface LiveSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readyState: number;
}

export interface LiveLog {
  warn(o: unknown, msg?: string): void;
  debug?(o: unknown, msg?: string): void;
}

/** The most phones one UI may watch at once (`{ watch: { deviceIds } }`, the Topology page). */
export const MAX_WATCHED_PHONES = 16;
/**
 * UI → server: `{ watch: { deviceId } }`, `{ watch: { nodeId } }`, `{ watch: { deviceIds: [...] } }` (up to
 * MAX_WATCHED_PHONES phones) or `{ watch: null }` (API.md).
 */
const watchMessageSchema = z.object({
  watch: z.union([
    z.null(),
    z.object({ deviceId: uuidSchema }),
    z.object({ nodeId: uuidSchema }),
    z.object({ deviceIds: z.array(uuidSchema).min(1).max(MAX_WATCHED_PHONES) }),
  ]),
});
type WatchTarget = { deviceId: string } | { nodeId: string } | { deviceIds: string[] } | null;

/** A live frame as a watch target, or undefined when it is not a valid watch message (ignored). */
export function parseLiveFrame(text: string): WatchTarget | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const r = watchMessageSchema.safeParse(json);
  return r.success ? r.data.watch : undefined;
}

interface Client {
  socket: LiveSocket;
  user: UserRow;
  /** sha256 of the session token the socket was opened with. */
  sessionHash: Buffer;
  release: (() => void) | null;
  /** Bumped by every watch message: a lookup that finishes after a newer message arrived is dropped. */
  gen: number;
  /** The latest watch message not handled yet (undefined: none); older unhandled ones are replaced. */
  want: WatchTarget | undefined;
  /** A watch message is being handled (messages are handled one at a time per client). */
  busy: boolean;
  closed: boolean;
}

const consoleLog: LiveLog = { warn: (o, m) => console.warn(m ?? "", o) };

export class LiveHub {
  private clients = new Set<Client>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private db: Db, private agents: AgentHub, public log: LiveLog = consoleLog) {}

  attach(socket: LiveSocket & { on(ev: string, fn: (...a: unknown[]) => void): void }, user: UserRow, sessionHash: Buffer) {
    const c: Client = { socket, user, sessionHash, release: null, gen: 0, want: undefined, busy: false, closed: false };
    this.clients.add(c);
    this.startTimer();
    socket.on("message", (raw: unknown) => {
      try {
        const target = parseLiveFrame(String(raw));
        if (target === undefined) {
          this.log.debug?.({ userId: c.user.id }, "ignored a bad live frame");
          return;
        }
        c.gen++;
        c.want = target;
        void this.drain(c);
      } catch (err) {
        this.log.warn({ err }, "live frame failed");
      }
    });
    socket.on("close", () => this.forget(c));
  }

  /** Handles [c]'s watch messages one at a time; only the latest unhandled one matters. */
  private async drain(c: Client) {
    if (c.busy) return;
    c.busy = true;
    try {
      while (c.want !== undefined && !c.closed) {
        const target = c.want;
        c.want = undefined;
        try {
          await this.applyWatch(c, target, c.gen);
        } catch (err) {
          this.log.warn({ err, userId: c.user.id }, "live watch failed");
        }
      }
    } finally {
      c.busy = false;
    }
  }

  private async applyWatch(c: Client, target: WatchTarget, gen: number) {
    // the session may have ended since the last check
    if (!(await this.recheck(c))) return;
    this.setWatch(c, null);
    if (!target) return;
    let deviceIds: string[] = [];
    if ("deviceId" in target) {
      const r = await one<{ id: string }>(this.db, "SELECT id FROM devices WHERE id = $1 AND deleted_at IS NULL", [target.deviceId]);
      if (r) deviceIds = [r.id];
    } else if ("deviceIds" in target) {
      const rows = await many<{ id: string }>(this.db, "SELECT id FROM devices WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL",
        [[...new Set(target.deviceIds)]]);
      deviceIds = rows.map((r) => r.id);
    } else {
      const r = await one<{ id: string }>(this.db,
        `SELECT d.id FROM nodes n JOIN devices d ON d.id = n.via_device_id AND d.deleted_at IS NULL WHERE n.id = $1`, [target.nodeId]);
      if (r) deviceIds = [r.id];
    }
    // a newer message arrived meanwhile, or the socket closed: this result is stale
    if (deviceIds.length === 0 || c.closed || c.gen !== gen) return;
    this.setWatch(c, deviceIds);
  }

  /** [c] now watches [deviceIds] (none: nothing); its earlier watches, if any, are released. */
  private setWatch(c: Client, deviceIds: string[] | null) {
    c.release?.();
    const releases = (deviceIds ?? []).map((id) => this.agents.watch(id));
    c.release = releases.length ? () => releases.forEach((r) => r()) : null;
  }

  private forget(c: Client) {
    c.closed = true;
    c.want = undefined;
    this.setWatch(c, null);
    this.clients.delete(c);
    if (!this.clients.size) this.stopTimer();
  }

  private end(c: Client, reason = "session ended") {
    this.forget(c);
    try {
      c.socket.close(LIVE_SESSION_ENDED, reason);
    } catch {
      /* already closing */
    }
  }

  /** Checks [c]'s session again: false (and the socket closed) when it ended; refreshes the user's role. */
  private async recheck(c: Client): Promise<boolean> {
    const u = await one<UserRow>(this.db,
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id_hash = $1 AND s.expires_at > now() AND NOT u.disabled`, [c.sessionHash]);
    if (c.closed) return false;
    if (!u) {
      this.end(c);
      return false;
    }
    c.user = u;
    return true;
  }

  /** Checks every client's session at once (the periodic pass). */
  async recheckAll() {
    const list = [...this.clients];
    if (!list.length) return;
    const rows = await many<UserRow & { id_hash: Buffer }>(this.db,
      `SELECT s.id_hash, u.* FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id_hash = ANY($1::bytea[]) AND s.expires_at > now() AND NOT u.disabled`, [list.map((c) => c.sessionHash)]);
    const byHash = new Map(rows.map((r) => [r.id_hash.toString("hex"), r]));
    for (const c of list) {
      if (c.closed) continue;
      const r = byHash.get(c.sessionHash.toString("hex"));
      if (!r) this.end(c);
      else {
        const { id_hash: _h, ...u } = r;
        c.user = u;
      }
    }
  }

  /** Closes the live sockets of [userId] (password reset, disabled, deleted), except those of session [except]. */
  closeUser(userId: string, except?: Buffer) {
    for (const c of [...this.clients]) {
      if (c.user.id === userId && !(except && c.sessionHash.equals(except))) this.end(c);
    }
  }

  /** Closes the live sockets opened with the session [sessionHash] (logout). */
  closeSession(sessionHash: Buffer) {
    for (const c of [...this.clients]) if (c.sessionHash.equals(sessionHash)) this.end(c);
  }

  /** Applies a changed user row (role) to its open sockets at once. */
  updateUser(u: UserRow) {
    for (const c of this.clients) if (c.user.id === u.id) c.user = u;
  }

  private startTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.recheckAll().catch((err) => this.log.warn({ err }, "live session check failed"));
    }, LIVE_RECHECK_MS);
    this.timer.unref();
  }

  private stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** [admins]: what admins get in its place. */
  broadcast(msg: LiveMessage, admins: LiveMessage = msg) {
    const text = JSON.stringify(msg);
    const adminText = admins === msg ? text : JSON.stringify(admins);
    for (const c of this.clients) {
      const admin = hasRole(c.user, "admin");
      if (msg.type === "audit" && !admin) continue;
      if (c.socket.readyState === 1) {
        try {
          c.socket.send(admin ? adminText : text);
        } catch {
          /* closing */
        }
      }
    }
  }

  get size() {
    return this.clients.size;
  }

  /** Sends the device's summary to every UI. Never rejects (callers fire and forget): errors are logged. */
  async pushDevice(id: string): Promise<void> {
    if (!this.clients.size) return;
    try {
      const d = await deviceSummary(this.db, id);
      if (!d) return;
      const asked = loginRequests(id);
      this.broadcast({ type: "device", device: d }, asked.length ? { type: "device", device: { ...d, loginRequests: asked } } : undefined);
    } catch (err) {
      this.log.warn({ err, deviceId: id }, "live device update failed");
    }
  }

  /** Sends the nodes' summaries to every UI. Never rejects (callers fire and forget): errors are logged. */
  async pushNodes(ids: Iterable<string>): Promise<void> {
    if (!this.clients.size) return;
    try {
      for (const id of ids) {
        const n = await nodeSummary(this.db, id);
        if (n) this.broadcast({ type: "node", node: n });
      }
    } catch (err) {
      this.log.warn({ err }, "live node update failed");
    }
  }
}
