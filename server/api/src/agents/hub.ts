/*
 * The connected phones: one WebSocket per device, request/response with timeouts, and watch mode (fast
 * telemetry while someone looks at a device or one of its nodes).
 */
import type { AgentOp, Req } from "@segap/shared";
import { HttpError } from "../http.js";

/**
 * Requests that restart the hotspot: a router whose one radio also carries its Wi-Fi uplink needs over 100 s
 * (segapd waits up to 120 s for the radio).
 */
export const HOTSPOT_TIMEOUT_MS = 200_000;

/**
 * Starting or stopping SegAP on a radio that carries the router's uplink drops this very connection. Both can be asked
 * again (a hotspot in that state already answers at once, after the first one is done), so the answer isn't lost.
 */
const REPEATABLE: ReadonlySet<AgentOp> = new Set<AgentOp>(["hotspot.start", "hotspot.stop"]);

/** The connection closed before the answer, and the device may come back. */
export class ConnectionLost extends HttpError {}

export interface AgentSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

interface Pending {
  resolve: (data: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  op: AgentOp;
}

export class AgentConnection {
  readonly pending = new Map<string, Pending>();
  readonly connectedAt = new Date();
  caps: string[] = [];
  private nextId = 1;

  constructor(
    readonly deviceId: string,
    readonly socket: AgentSocket,
  ) {}

  request(op: AgentOp, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = `r${this.nextId++}`;
    const msg: Req = { t: "req", id, op, args, timeoutMs };
    return new Promise((resolve, reject) => {
      // a little longer than the phone's own deadline, so its "timeout" answer wins when it has one
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HttpError(504, "device_timeout", `the device did not answer ${op} in ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs + 3000);
      this.pending.set(id, { resolve, reject, timer, op });
      try {
        this.socket.send(JSON.stringify(msg));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new HttpError(423, "offline", "the device is not connected"));
      }
    });
  }

  /** A `res` from the phone. */
  settle(id: string, ok: boolean, data: unknown, error?: { code: string; message: string; details?: unknown }) {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (ok) p.resolve(data);
    else {
      const code = error?.code ?? "failed";
      const status = code === "conflict" ? 409 : code === "invalid" ? 400 : code === "timeout" ? 504 : 502;
      const apiCode = code === "conflict" ? "conflict" : code === "invalid" ? "invalid" : code === "timeout" ? "device_timeout" : "device_error";
      // "invalid": the phone's problems as a plain list (what the UI shows); others keep the phone's code and details
      const details = code === "invalid" && Array.isArray(error?.details) ? error!.details : { agentCode: code, details: error?.details };
      p.reject(new HttpError(status, apiCode, error?.message || `the phone refused ${p.op}`, details));
    }
  }

  failAll(reason: string, mayReturn = false) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(mayReturn ? new ConnectionLost(423, "offline", reason) : new HttpError(423, "offline", reason));
      this.pending.delete(id);
    }
  }
}

/** How often watch mode is renewed, and for how long each renewal asks. */
const WATCH_RENEW_MS = 60_000;
const WATCH_SECONDS = 120;

export class AgentHub {
  private conns = new Map<string, AgentConnection>();
  private closed = false;
  /** Connections that passed the token check but have not finished `hello` yet, per device. */
  private pending = new Map<string, Set<AgentConnection>>();
  private watchers = new Map<string, { count: number; timer: NodeJS.Timeout | null }>();

  /** A new socket of [c]'s device, before its `hello`: kick() and reconnectAll() reach it too. */
  addPending(c: AgentConnection) {
    let s = this.pending.get(c.deviceId);
    if (!s) {
      s = new Set();
      this.pending.set(c.deviceId, s);
    }
    s.add(c);
  }

  /** [c] registered or closed. */
  removePending(c: AgentConnection) {
    const s = this.pending.get(c.deviceId);
    if (!s) return;
    s.delete(c);
    if (!s.size) this.pending.delete(c.deviceId);
  }

  pendingCount(deviceId: string): number {
    return this.pending.get(deviceId)?.size ?? 0;
  }

  get(deviceId: string): AgentConnection | undefined {
    return this.conns.get(deviceId);
  }

  isOnline(deviceId: string): boolean {
    return this.conns.has(deviceId);
  }

  onlineIds(): string[] {
    return [...this.conns.keys()];
  }

  /** Registers [c]; an older connection of the same device is closed (4000 replaced). */
  add(c: AgentConnection) {
    const old = this.conns.get(c.deviceId);
    if (old && old !== c) {
      old.failAll("the device reconnected", true);
      try {
        old.socket.close(4000, "replaced");
      } catch {
        /* already gone */
      }
    }
    this.conns.set(c.deviceId, c);
    if ((this.watchers.get(c.deviceId)?.count ?? 0) > 0) this.sendWatch(c.deviceId, WATCH_SECONDS);
  }

  /** Forgets [c] if it is still the device's current connection; true then. */
  remove(c: AgentConnection, mayReturn = true): boolean {
    c.failAll("the phone disconnected", mayReturn);
    if (this.conns.get(c.deviceId) !== c) return false;
    this.conns.delete(c.deviceId);
    return true;
  }

  /** Closes the device's sockets for good (revoked), also one that has not sent `hello` yet. */
  kick(deviceId: string, code = 4001, reason = "revoked") {
    for (const p of [...(this.pending.get(deviceId) ?? [])]) {
      this.removePending(p);
      closeQuietly(p.socket, code, reason);
    }
    const c = this.conns.get(deviceId);
    if (!c) return;
    this.remove(c, false);
    closeQuietly(c.socket, code, reason);
  }

  /**
   * Asks every phone to reconnect (close code 4004, PROTOCOL.md: after the app's usual backoff, about 2 s),
   * e.g. so it gets changed settings in a new `welcome`. Registered connections are forgotten by their own close handling (the device goes offline
   * until it is back).
   */
  reconnectAll(code = 4004, reason = "settings changed") {
    for (const s of this.pending.values()) for (const p of s) closeQuietly(p.socket, code, reason);
    for (const c of this.conns.values()) closeQuietly(c.socket, code, reason);
  }

  async request<T = unknown>(deviceId: string, op: AgentOp, args: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    const c = this.conns.get(deviceId);
    if (!c) throw new HttpError(423, "offline", "the device is not connected");
    const until = Date.now() + timeoutMs;
    try {
      return (await c.request(op, args, timeoutMs)) as T;
    } catch (e) {
      if (!(e instanceof ConnectionLost) || !REPEATABLE.has(op)) throw e;
      const again = await this.reconnected(c, until);
      if (!again) throw e;
      return (await again.request(op, args, Math.max(until - Date.now(), 15_000))) as T;
    }
  }

  /** Waits up to [ms] for [deviceId] to be connected (again). */
  async back(deviceId: string, ms: number): Promise<boolean> {
    for (const until = Date.now() + ms; Date.now() < until && !this.closed; await new Promise((r) => setTimeout(r, 250))) if (this.conns.has(deviceId)) return true;
    return this.conns.has(deviceId);
  }

  /** The connection that replaces [old], or undefined when none came by [until]. */
  private async reconnected(old: AgentConnection, until: number): Promise<AgentConnection | undefined> {
    for (;;) {
      const c = this.conns.get(old.deviceId);
      if (c && c !== old) return c;
      if (this.closed || Date.now() >= until) return undefined;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /** Someone looks at [deviceId]: fast telemetry until the returned release is called. */
  watch(deviceId: string): () => void {
    let w = this.watchers.get(deviceId);
    if (!w) {
      w = { count: 0, timer: null };
      this.watchers.set(deviceId, w);
    }
    w.count++;
    if (w.count === 1) {
      this.sendWatch(deviceId, WATCH_SECONDS);
      w.timer = setInterval(() => this.sendWatch(deviceId, WATCH_SECONDS), WATCH_RENEW_MS);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.watchers.get(deviceId);
      if (!cur) return;
      cur.count--;
      if (cur.count <= 0) {
        if (cur.timer) clearInterval(cur.timer);
        this.watchers.delete(deviceId);
        this.sendWatch(deviceId, 0);
      }
    };
  }

  isWatched(deviceId: string): boolean {
    return (this.watchers.get(deviceId)?.count ?? 0) > 0;
  }

  private sendWatch(deviceId: string, seconds: number) {
    const c = this.conns.get(deviceId);
    if (!c || (c.caps.length && !c.caps.includes("watch"))) return;
    c.request("watch.set", { seconds }, 10_000).catch(() => {
      /* best effort: telemetry stays at its normal pace */
    });
  }

  closeAll() {
    this.closed = true;
    for (const w of this.watchers.values()) if (w.timer) clearInterval(w.timer);
    this.watchers.clear();
    for (const s of this.pending.values()) for (const p of s) closeQuietly(p.socket, 1001, "server shutting down");
    this.pending.clear();
    for (const c of this.conns.values()) {
      c.failAll("server shutting down");
      try {
        c.socket.close(1001, "server shutting down");
      } catch {
        /* ignore */
      }
    }
    this.conns.clear();
  }
}

function closeQuietly(socket: AgentSocket, code: number, reason: string) {
  try {
    socket.close(code, reason);
  } catch {
    /* already gone */
  }
}
