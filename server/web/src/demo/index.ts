/*
 * The public demo (VITE_DEMO=true, `npm run build:demo`): the real web UI with a mock management server inside the
 * page. main.tsx loads this module only in that build (a dynamic import behind a compile-time flag), so the normal
 * build contains none of it.
 *
 * installDemo() answers every /api/v1 request (fetch) and the live WebSocket from the in-memory world: nothing goes
 * to any server, and every change lasts until the page is reloaded.
 */
import { DemoBackend } from "./backend";
import { LiveHub, demoWebSocket } from "./socket";

export interface DemoOptions {
  /** Answer delay range (ms) for reads; writes take about three times as long. Tests pass [0, 0]. */
  latencyMs?: [number, number];
  /** Simulation tick (ms). */
  tickMs?: number;
  win?: Window & typeof globalThis;
}

export interface Demo {
  backend: DemoBackend;
  hub: LiveHub;
}

/** The path of a request to this page's /api/v1 (with its query), or null for anything else. */
export function apiPath(url: string, origin: string): string | null {
  if (url.startsWith("/api/v1/") || url === "/api/v1") return url;
  try {
    const u = new URL(url, origin);
    if (u.origin === origin && u.pathname.startsWith("/api/v1/")) return u.pathname + u.search;
  } catch {
    // not a URL
  }
  return null;
}

const sleep = (ms: number, signal?: AbortSignal | null) =>
  new Promise<void>((resolve, reject) => {
    if (ms <= 0) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new DOMException("The request was aborted", "AbortError"));
    });
  });

/** How long an answer takes: a little for reads, more for actions on phones and units. */
function latency(method: string, path: string, [lo, hi]: [number, number]): number {
  if (hi <= 0) return 0;
  const base = lo + Math.random() * (hi - lo);
  if (method === "GET") return base;
  if (/\/action$|\/ping$/.test(path.replace(/\?.*$/, ""))) return base * 6;
  return base * 3;
}

export function installDemo(opts: DemoOptions = {}): Demo {
  const win = opts.win ?? window;
  const backend = new DemoBackend();
  const hub = new LiveHub(backend, opts.tickMs);
  const range = opts.latencyMs ?? [60, 180];
  const realFetch = win.fetch.bind(win);

  win.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = apiPath(url, win.location.origin);
    if (path === null) return realFetch(input, init);
    const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
    let body: unknown;
    if (typeof init?.body === "string" && init.body !== "") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = undefined;
      }
    }
    await sleep(latency(method, path, range), init?.signal);
    const a = backend.handle(method, path, body);
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
  };
  win.WebSocket = demoWebSocket(win.WebSocket, hub);
  return { backend, hub };
}
