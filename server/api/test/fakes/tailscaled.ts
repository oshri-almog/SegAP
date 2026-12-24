/*
 * A fake tailscaled LocalAPI on a socket (a named pipe on Windows), for tshelper and the Tailscale service
 * tests. It answers the requests tshelper may send, checks Host / Origin / Referer as tailscaled does,
 * keeps a settable state, streams the IPN bus, keeps a serve configuration (with tailscaled's ETag and If-Match
 * rules), and records every request. Synthetic values only.
 *
 *   const ts = await startFakeTailscaled({ state: "NeedsLogin" });
 *   ts.onStart = () => "machineauth";      // what an auth-key login leads to
 *   ...; await ts.close();
 */
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type net from "node:net";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PeerStatus, WhoIs } from "../../src/tailscale/types.js";

/** What a `start` with an auth key leads to: logged in, waiting for approval, a refused key, or the sidecar dying. */
export type StartOutcome = "running" | "machineauth" | `error:${string}` | "crash" | "none";

export interface FakeRequest {
  method: string;
  /** After /localapi/v0/, with the query: "status?peers=false", "start". */
  path: string;
  headers: http.IncomingHttpHeaders;
  /** The JSON body (undefined when there is none; the raw text when it is not JSON). */
  body: unknown;
}

export interface FakeTailscaledOptions {
  state?: string;
  authUrl?: string;
  haveNodeKey?: boolean;
  self?: Partial<PeerStatus>;
  peers?: Record<string, PeerStatus>;
  prefs?: Record<string, unknown>;
  whois?: Record<string, WhoIs>;
  certDomains?: string[] | null;
  onStart?: (key: string) => StartOutcome;
  /** The serve configuration (default: what containerboot applies from tailscale/serve.json; null: none). */
  serve?: Record<string, unknown> | null;
}

/** What containerboot applies from tailscale/serve.json for [name]: 443 -> the server, nothing funneled. */
export function containerbootServe(name: string): Record<string, unknown> {
  return { TCP: { "443": { HTTPS: true } }, Web: { [`${name}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } } } };
}

/** A fresh socket path for a test server: a named pipe on Windows, a file in the temp folder elsewhere. */
export function testSocketPath(tag: string): string {
  const id = `segap-${tag}-${process.pid}-${randomBytes(4).toString("hex")}`;
  return process.platform === "win32" ? `\\\\.\\pipe\\${id}` : join(tmpdir(), `${id}.sock`);
}

/** ipn.State numbers on the bus. */
const BUS_STATE: Record<string, number> = { NoState: 0, InUseOtherUser: 1, NeedsLogin: 2, NeedsMachineAuth: 3, Stopped: 4, Starting: 5, Running: 6 };

export const FAKE_SELF: PeerStatus = {
  ID: "nFAKESELF1CNTRL", PublicKey: "nodekey:00000000000000000000000000000000000000000000000000000000000000f1",
  HostName: "segap-mgmt", DNSName: "segap-mgmt.tail0000.ts.net.", OS: "linux",
  TailscaleIPs: ["100.101.0.1", "fd7a:115c:a1e0::1"], Online: true, Created: "2026-01-01T00:00:00Z",
};

/** Settings as `tailscale up --reset --accept-dns=false --hostname=segap-mgmt` leaves them (abridged). */
export const FAKE_PREFS: Record<string, unknown> = {
  ControlURL: "https://controlplane.tailscale.com", RouteAll: false, ExitNodeID: "", ExitNodeIP: "", CorpDNS: false,
  RunSSH: false, RunWebClient: false, WantRunning: true, LoggedOut: false, ShieldsUp: false, AdvertiseTags: null,
  Hostname: "segap-mgmt", OperatorUser: "", AdvertiseRoutes: null, NetfilterMode: 2, Config: null,
};

export class FakeTailscaled {
  readonly path: string;
  state: string;
  /** The pending login link ("" when none). */
  authUrl: string;
  haveNodeKey: boolean;
  self: PeerStatus;
  peers: Record<string, PeerStatus>;
  prefs: Record<string, unknown>;
  whois: Map<string, WhoIs>;
  certDomains: string[] | null;
  /** The serve configuration (as tailscaled marshals it; null: none). */
  serve: Record<string, unknown> | null;
  /** Every serve configuration written (POST serve-config that was accepted), in order. */
  serveWrites: (Record<string, unknown> | null)[] = [];
  health: string[] = [];
  version = "1.104.7-tfake";
  onStart: (key: string) => StartOutcome;
  /** Every request, in order. */
  requests: FakeRequest[] = [];
  /** Request names ("status", "start", ...) that get no answer at all, for timeouts. */
  hang = new Set<string>();
  /** The next request with that name gets this status and text instead of its answer. */
  failNext = new Map<string, { status: number; text: string }>();
  /** The next request with that name is answered this many ms late, with the answer as of its arrival (an out-of-date read). */
  delayNext = new Map<string, number>();
  /** How often a refused key was retried (it stops at a `start` without a key, as in tailscaled). */
  retries = 0;
  /** How many login links were made. */
  linksMade = 0;
  /** An IPN bus watch starts (and gets its first message) only after this long. */
  watchDelayMs = 0;
  /** Called with each request's name ("status", "prefs", ...) before it is answered: lets a test change the state mid-way. */
  onRequest: ((name: string) => void) | null = null;

  private server: http.Server | null = null;
  private sockets = new Set<net.Socket>();
  private watchers = new Set<http.ServerResponse>();
  private freshUrlNext = false;
  private pendingKey: string | null = null;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(path: string, o: FakeTailscaledOptions = {}) {
    this.path = path;
    this.state = o.state ?? "NeedsLogin";
    this.authUrl = o.authUrl ?? "";
    this.haveNodeKey = o.haveNodeKey ?? false;
    this.self = { ...FAKE_SELF, ...o.self };
    this.peers = o.peers ?? {};
    this.prefs = o.prefs ?? { ...FAKE_PREFS };
    this.whois = new Map(Object.entries(o.whois ?? {}));
    this.certDomains = o.certDomains === undefined ? ["segap-mgmt.tail0000.ts.net"] : o.certDomains;
    this.onStart = o.onStart ?? (() => "running");
    this.serve = o.serve === undefined ? containerbootServe(this.certDomains?.[0] ?? "segap-mgmt.tail0000.ts.net") : o.serve;
  }

  /** tailscaled's ETag of the serve configuration: the SHA-256 of its JSON. */
  serveEtag(): string {
    return createHash("sha256").update(JSON.stringify(this.serve)).digest("hex");
  }

  /** The requests that changed something (POST), by name. */
  writes(): string[] {
    return this.requests.filter((r) => r.method === "POST").map((r) => r.path);
  }

  /** The bodies of the `start` requests, in order. */
  starts(): Record<string, unknown>[] {
    return this.requests.filter((r) => r.method === "POST" && r.path === "start").map((r) => r.body as Record<string, unknown>);
  }

  listen(): Promise<void> {
    if (process.platform !== "win32") {
      try {
        unlinkSync(this.path);
      } catch {
        // none left over
      }
    }
    const server = http.createServer((req, res) => this.handle(req, res));
    server.on("connection", (s) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.path, () => resolve());
    });
  }

  /** Stops answering: closes the listener and every open connection (the IPN bus streams break). */
  close(): Promise<void> {
    this.stopRetrying();
    const server = this.server;
    this.server = null;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.watchers.clear();
    if (!server) return Promise.resolve();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  /** The sidecar restarting: gone, then back on the same socket (the state stays as the test set it). */
  async restart(): Promise<void> {
    await this.close();
    await this.listen();
  }

  /** Sends one IPN bus notification to every watcher (ipn.Notify; unset fields are null as tailscaled sends them). */
  notify(n: Record<string, unknown>): void {
    const line = JSON.stringify({
      Version: this.version, ErrMessage: null, LoginFinished: null, State: null, Prefs: null, Engine: null, BrowseToURL: null, ...n,
    }) + "\n";
    for (const w of this.watchers) w.write(line);
  }

  private setState(state: string): void {
    this.state = state;
    this.notify({ State: BUS_STATE[state] ?? 0 });
  }

  private newAuthUrl(): void {
    this.linksMade += 1;
    this.authUrl = `https://login.tailscale.com/a/fake${this.linksMade}${randomBytes(4).toString("hex")}`;
    this.freshUrlNext = false;
    this.notify({ BrowseToURL: this.authUrl });
  }

  private stopRetrying(): void {
    if (this.retryTimer) clearInterval(this.retryTimer);
    this.retryTimer = null;
  }

  private statusJson(peers: boolean): Record<string, unknown> {
    const running = this.state === "Running";
    return {
      Version: this.version, TUN: true, BackendState: this.state, HaveNodeKey: this.haveNodeKey || undefined,
      AuthURL: this.authUrl, TailscaleIPs: running ? this.self.TailscaleIPs : null,
      Self: running ? this.self : { ...this.self, ID: this.haveNodeKey ? this.self.ID : "", DNSName: "", TailscaleIPs: null, Online: false },
      Health: this.health, MagicDNSSuffix: running ? "tail0000.ts.net" : "",
      CurrentTailnet: running ? { Name: "example.org", MagicDNSSuffix: "tail0000.ts.net", MagicDNSEnabled: true } : null,
      CertDomains: running ? this.certDomains : null,
      Peer: peers ? this.peers : null,
      User: peers ? { "1": { LoginName: "owner@example.org", DisplayName: "Owner" } } : null,
    };
  }

  /** The result of an auth-key login, a little later (as tailscaled reports it on the bus). */
  private finishKeyLogin(key: string): void {
    this.pendingKey = null;
    const outcome = this.onStart(key);
    setTimeout(() => {
      if (outcome === "running") {
        this.haveNodeKey = true;
        this.authUrl = "";
        this.setState("Starting");
        this.notify({ LoginFinished: {} });
        this.setState("Running");
      } else if (outcome === "machineauth") {
        this.haveNodeKey = true;
        this.authUrl = "";
        this.setState("NeedsMachineAuth");
      } else if (outcome === "crash") {
        void this.close();
      } else if (outcome.startsWith("error:")) {
        const msg = outcome.slice("error:".length);
        this.health = [`You are logged out. The last login error was: ${msg}`];
        this.notify({ ErrMessage: msg });
        // tailscaled keeps trying the refused key about once a second
        this.stopRetrying();
        this.retryTimer = setInterval(() => {
          this.retries += 1;
          this.notify({ ErrMessage: msg });
        }, 50);
      }
    }, 10);
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "/";
      const path = url.startsWith("/localapi/v0/") ? url.slice("/localapi/v0/".length) : url;
      const text = Buffer.concat(chunks).toString("utf8");
      let body: unknown = undefined;
      if (text !== "") {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      this.requests.push({ method: req.method ?? "", path, headers: req.headers, body });
      let lateMs = 0;
      const send = (fn: () => void) => (lateMs > 0 ? void setTimeout(fn, lateMs) : fn());
      const plain = (status: number, s: string) => send(() => {
        res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(s + "\n");
      });
      const json = (v: unknown) => {
        const text = JSON.stringify(v, null, "\t") + "\n";
        send(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(text);
        });
      };
      // localapi.go validHost and the Origin/Referer check
      const host = req.headers.host ?? "";
      if ((host !== "" && host !== "local-tailscaled.sock") || req.headers.origin !== undefined || req.headers.referer !== undefined) {
        return plain(403, "invalid localapi request");
      }
      const q = new URL(url, "http://local-tailscaled.sock");
      const name = q.pathname.replace(/^\/localapi\/v0\//, "");
      this.onRequest?.(name);
      if (this.hang.has(name)) return; // never answers
      const late = this.delayNext.get(name);
      if (late !== undefined) {
        this.delayNext.delete(name);
        lateMs = late;
      }
      const fail = this.failNext.get(name);
      if (fail) {
        this.failNext.delete(name);
        return plain(fail.status, fail.text);
      }
      const key = `${req.method} ${name}`;
      switch (key) {
        case "GET status":
          return json(this.statusJson(q.searchParams.get("peers") !== "false"));
        case "GET prefs":
          return json({ ...this.prefs, Config: null });
        case "GET whois": {
          const addr = q.searchParams.get("addr");
          if (!addr) return plain(400, "missing 'addr' parameter");
          const w = this.whois.get(addr);
          return w ? json(w) : plain(404, "no match for IP:port");
        }
        case "GET watch-ipn-bus": {
          const mask = Number(q.searchParams.get("mask") ?? 0);
          if (mask & 8) return plain(400, "the NotifyInitialNetMap IPN bus subscription bit is no longer supported");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.flushHeaders();
          const begin = () => {
            if (res.destroyed) return;
            this.watchers.add(res);
            res.on("close", () => this.watchers.delete(res));
            if (mask & 2) {
              res.write(JSON.stringify({
                Version: this.version, SessionID: randomBytes(8).toString("hex"), ErrMessage: null, LoginFinished: null,
                State: BUS_STATE[this.state] ?? 0, Prefs: null, Engine: null, BrowseToURL: this.authUrl || null,
              }) + "\n");
            }
          };
          if (this.watchDelayMs > 0) setTimeout(begin, this.watchDelayMs);
          else begin();
          return;
        }
        case "POST start": {
          const b = (body ?? {}) as { AuthKey?: string; UpdatePrefs?: Record<string, unknown> };
          if (b.UpdatePrefs) this.prefs = { ...b.UpdatePrefs, Config: null };
          this.stopRetrying();
          res.writeHead(204);
          res.end();
          if (b.AuthKey) {
            this.pendingKey = b.AuthKey;
            // with a node key, the key is used at once; without one, login-interactive starts it
            if (this.haveNodeKey) this.finishKeyLogin(b.AuthKey);
          } else if (this.state === "NeedsLogin") {
            // a restart drops the pending link: the next login-interactive makes a new one
            this.pendingKey = null;
            this.authUrl = "";
            this.freshUrlNext = true;
          } else if (this.state === "Stopped" && b.UpdatePrefs?.["WantRunning"] === true) {
            this.setState(this.haveNodeKey ? "Running" : "NeedsLogin");
          }
          return;
        }
        case "GET serve-config": {
          const text = JSON.stringify(this.serve);
          return send(() => {
            res.writeHead(200, { "Content-Type": "application/json", Etag: this.serveEtag() });
            res.end(text);
          });
        }
        case "POST serve-config": {
          const ifMatch = req.headers["if-match"];
          if (typeof ifMatch === "string" && ifMatch !== "" && ifMatch !== this.serveEtag()) return plain(412, "etag mismatch");
          // setServeConfigLocked needs a netmap
          if (this.state !== "Running") return plain(500, JSON.stringify({ error: "updating config: netMap is nil" }));
          if (body !== null && (typeof body !== "object" || Array.isArray(body))) return plain(400, "invalid JSON");
          this.serve = (body ?? null) as Record<string, unknown> | null;
          this.serveWrites.push(this.serve);
          res.writeHead(200);
          res.end();
          return;
        }
        case "POST login-interactive":
          res.writeHead(204);
          res.end();
          if (this.pendingKey) this.finishKeyLogin(this.pendingKey);
          else if (this.freshUrlNext || !this.authUrl) this.newAuthUrl();
          return;
        case "POST logout":
          res.writeHead(204);
          res.end();
          // the profile is deleted: no node key, no link yet (on a node without a key it changes nothing)
          if (this.haveNodeKey || this.state !== "NeedsLogin") {
            this.haveNodeKey = false;
            this.authUrl = "";
            this.setState("NeedsLogin");
          }
          return;
        default:
          return plain(404, "404 page not found");
      }
    });
  }
}

export async function startFakeTailscaled(o: FakeTailscaledOptions = {}): Promise<FakeTailscaled> {
  const ts = new FakeTailscaled(testSocketPath("ts"), o);
  await ts.listen();
  return ts;
}
