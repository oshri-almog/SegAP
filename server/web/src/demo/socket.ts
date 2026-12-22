/*
 * The live WebSocket (/api/v1/live) in the demo: a stand-in with the WebSocket API that api/live.tsx uses (onopen,
 * onmessage, onclose, send, close, readyState, WebSocket.OPEN). While at least one is open the simulation ticks
 * every few seconds and its messages, and those of the mock backend's writes, are delivered as the server would.
 * Other WebSocket URLs get a real WebSocket.
 */
import type { LiveMessage } from "@segap/shared";
import type { DemoBackend } from "./backend";
import { type Simulation, createSimulation } from "./simulate";

export const TICK_MS = 3000;

type Handler = ((ev: unknown) => void) | null;

export class LiveHub {
  private sockets = new Set<LiveSocket>();
  private timer: ReturnType<typeof setInterval> | undefined;
  readonly sim: Simulation;

  constructor(
    readonly backend: DemoBackend,
    private readonly tickMs = TICK_MS,
  ) {
    this.sim = createSimulation(backend);
    backend.emit = (m) => this.broadcast(m);
  }

  broadcast(msg: LiveMessage): void {
    for (const s of this.sockets) s.deliver(msg);
  }

  add(s: LiveSocket): void {
    this.sockets.add(s);
    if (this.timer === undefined) {
      this.timer = setInterval(() => {
        // a tab out of sight does not need the network moving
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        for (const m of this.sim.tick()) this.broadcast(m);
      }, this.tickMs);
    }
  }

  remove(s: LiveSocket): void {
    this.sockets.delete(s);
    if (this.sockets.size === 0 && this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  get open(): number {
    return this.sockets.size;
  }
}

export class LiveSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = 0;
  readonly url: string;
  readonly protocol = "";
  readonly extensions = "";
  binaryType = "blob";
  bufferedAmount = 0;
  onopen: Handler = null;
  onmessage: Handler = null;
  onclose: Handler = null;
  onerror: Handler = null;
  /** What the page asked the server to watch (kept, the simulation ticks the same either way). */
  watch: unknown = null;

  constructor(
    url: string,
    private readonly hub: LiveHub,
  ) {
    this.url = url;
    setTimeout(() => {
      if (this.readyState !== 0) return;
      // refused like the real one while signed out
      if (!hub.backend.world.signedIn) {
        this.readyState = 3;
        this.onclose?.({ code: 1008, reason: "log in first", wasClean: true });
        return;
      }
      this.readyState = 1;
      hub.add(this);
      this.onopen?.({});
    }, 120);
  }

  send(data: string): void {
    try {
      const m = JSON.parse(data) as { watch?: unknown };
      if ("watch" in m) this.watch = m.watch;
    } catch {
      // not JSON: the real server ignores it too
    }
  }

  close(): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    this.hub.remove(this);
    setTimeout(() => this.onclose?.({ code: 1000, reason: "", wasClean: true }), 0);
  }

  deliver(msg: LiveMessage): void {
    if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(msg) });
  }

  addEventListener(): void {}
  removeEventListener(): void {}
}

/** Whether [url] is the management server's live socket. */
export function isLiveUrl(url: string | URL): boolean {
  return /\/api\/v1\/live(\?|$)/.test(String(url));
}

/** A WebSocket constructor that opens a LiveSocket for the live URL and a real WebSocket for anything else. */
export function demoWebSocket(Real: typeof WebSocket | undefined, hub: LiveHub): typeof WebSocket {
  class DemoWebSocket extends LiveSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      if (!isLiveUrl(url) && Real) return new Real(url, protocols) as unknown as DemoWebSocket;
      super(String(url), hub);
    }
  }
  return DemoWebSocket as unknown as typeof WebSocket;
}
