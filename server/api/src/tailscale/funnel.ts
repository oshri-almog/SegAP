/*
 * Public enrollment through Tailscale Funnel (P5b): the serve-config entries that publish exactly one path,
 * POST /api/v1/agent/enroll on port 8443, to the server's public enrollment listener (publicEnroll.ts), and the
 * checks of what tailscaled has and of what the tailnet policy allows. Pure, and no imports from outside this
 * folder: tshelper (root, tools/tshelper.ts) builds the configuration with it, never taking it from the server.
 *
 * With the Funnel on, the serve configuration gets exactly these entries (<name>: this server's HTTPS name,
 * CertDomains[0]):
 *
 *   TCP["8443"]         = { "HTTPS": true }
 *   Web["<name>:8443"]  = { "Handlers": { "/api/v1/agent/enroll": { "Proxy": "http://127.0.0.1:8082/api/v1/agent/enroll" } } }
 *   AllowFunnel         = { "<name>:8443": true }
 *
 * AllowFunnel is replaced as a whole: nothing else is funneled, port 443 never. tailscaled strips the mount point
 * before it proxies, so the backend URL carries the path again; a request under it (/api/v1/agent/enroll/x) reaches
 * the listener as such and gets its 404, and any other path gets tailscaled's own 404. Everything else in the
 * configuration (443 -> the UI and API, from tailscale/serve.json) stays as it is.
 *
 * Off: every port-8443 entry (TCP, and Web under any name) and every AllowFunnel (also in foreground configs of
 * `tailscale funnel` sessions) are removed.
 */
import type { PeerStatus } from "./types.js";

/** The Funnel port (Funnel allows 443, 8443 and 10000; 443 carries the UI and is never funneled). */
export const FUNNEL_PORT = 8443;
/** The one path published. */
export const FUNNEL_PATH = "/api/v1/agent/enroll";
/** The server's public enrollment listener on LOOPBACK in the shared network namespace (fixed: main.ts listens there). */
export const FUNNEL_BACKEND_PORT = 8082;
/** Where the server listens for `tailscale serve` in Docker. The package's server has another loopback address (backendHost). */
export const LOOPBACK = "127.0.0.1";
/** The node attribute that carries the ports Funnel allows ("…?ports=443,8443,10000"). */
export const FUNNEL_PORTS_CAP = "https://tailscale.com/cap/funnel-ports";

/**
 * The address of the server's listeners. With the package (MGMT_INSTALL=deb) it is MGMT_HOST: its tailscaled passes every
 * connection to the machine's tailnet address on to the same port of 127.0.0.1, so the server isn't there, but on
 * another loopback address that only the serve configuration names.
 */
export const backendHost = (env: NodeJS.ProcessEnv): string => (env["MGMT_INSTALL"]?.trim() === "deb" && env["MGMT_HOST"]?.trim()) || LOOPBACK;

export const funnelBackend = (port = FUNNEL_BACKEND_PORT, host = LOOPBACK): string => `http://${host}:${port}${FUNNEL_PATH}`;
export const funnelUrl = (name: string): string => `https://${name}:${FUNNEL_PORT}${FUNNEL_PATH}`;

export type ServeConfig = Record<string, unknown>;
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** "host:8443" -> "8443". */
const portOf = (hostPort: string): string => hostPort.slice(hostPort.lastIndexOf(":") + 1);
const PORT = String(FUNNEL_PORT);

/** The host:ports that are funneled now: AllowFunnel, and the foreground configs' AllowFunnel. */
export function funneled(sc: ServeConfig | null | undefined): string[] {
  const out = new Set<string>();
  const add = (c: unknown) => {
    if (!isObj(c) || !isObj(c["AllowFunnel"])) return;
    for (const [k, v] of Object.entries(c["AllowFunnel"])) if (v === true) out.add(k);
  };
  if (!isObj(sc)) return [];
  add(sc);
  if (isObj(sc["Foreground"])) for (const f of Object.values(sc["Foreground"])) add(f);
  return [...out].sort();
}

/** [sc] without any Funnel and without anything on port 8443; the rest as it is. A copy. */
export function withoutFunnel(sc: ServeConfig | null | undefined): ServeConfig {
  const out: Obj = isObj(sc) ? clone(sc) : {};
  const tcp = out["TCP"];
  if (isObj(tcp)) {
    delete tcp[PORT];
    if (Object.keys(tcp).length === 0) delete out["TCP"];
  }
  const web = out["Web"];
  if (isObj(web)) {
    for (const k of Object.keys(web)) if (portOf(k) === PORT) delete web[k];
    if (Object.keys(web).length === 0) delete out["Web"];
  }
  delete out["AllowFunnel"];
  const fg = out["Foreground"];
  if (isObj(fg)) for (const f of Object.values(fg)) if (isObj(f)) delete f["AllowFunnel"];
  return out;
}

/** [sc] with exactly the enrollment Funnel on port 8443 for [name] (see the top of this file). A copy. */
export function withFunnel(sc: ServeConfig | null | undefined, name: string, backendPort = FUNNEL_BACKEND_PORT, host = LOOPBACK): ServeConfig {
  const out = withoutFunnel(sc);
  const hp = `${name}:${PORT}`;
  out["TCP"] = { ...(isObj(out["TCP"]) ? out["TCP"] : {}), [PORT]: { HTTPS: true } };
  out["Web"] = { ...(isObj(out["Web"]) ? out["Web"] : {}), [hp]: { Handlers: { [FUNNEL_PATH]: { Proxy: funnelBackend(backendPort, host) } } } };
  out["AllowFunnel"] = { [hp]: true };
  return out;
}

/** Only [keep] set; any other field of [o] empty (tailscaled leaves empty fields out, but "" or false would do no harm). */
function onlyFields(o: Obj, keep: string[]): boolean {
  return Object.entries(o).every(([k, v]) => keep.includes(k) || v === null || v === false || v === "" || v === 0 || (Array.isArray(v) && v.length === 0));
}

/**
 * What tailscaled's serve configuration has, compared with what SegAP sets: "on" exactly the enrollment Funnel for
 * [name] (and nothing else funneled, nothing else on 8443), "off" no Funnel and nothing on 8443, "other" anything
 * else (set by hand, for another name after a rename, or 443 funneled). [name] null (not logged in): never "on".
 */
export function funnelConfigState(sc: ServeConfig | null | undefined, name: string | null, backendPort = FUNNEL_BACKEND_PORT,
  host = LOOPBACK): "on" | "off" | "other" {
  const c: Obj = isObj(sc) ? sc : {};
  const f = funneled(c);
  const tcp: Obj = isObj(c["TCP"]) ? c["TCP"] : {};
  const web: Obj = isObj(c["Web"]) ? c["Web"] : {};
  const webKeys = Object.keys(web).filter((k) => portOf(k) === PORT);
  if (!Object.hasOwn(tcp, PORT) && webKeys.length === 0 && f.length === 0) return "off";
  if (!name) return "other";
  const hp = `${name}:${PORT}`;
  const port = tcp[PORT];
  const site = web[hp];
  const handlers = isObj(site) && isObj(site["Handlers"]) ? site["Handlers"] : null;
  const h = handlers?.[FUNNEL_PATH];
  const ok = isObj(port) && port["HTTPS"] === true && onlyFields(port, ["HTTPS"])
    && isObj(site) && onlyFields(site, ["Handlers"])
    && !!handlers && Object.keys(handlers).length === 1
    && isObj(h) && h["Proxy"] === funnelBackend(backendPort, host) && onlyFields(h, ["Proxy"])
    && webKeys.length === 1 && f.length === 1 && f[0] === hp;
  return ok ? "on" : "other";
}

/** What tshelper answers to GET /v1/funnel. */
export interface FunnelView {
  /** funnelConfigState of tailscaled's serve configuration. */
  state: "on" | "off" | "other";
  /** This server's HTTPS name while Running (CertDomains[0]); null otherwise. */
  name: string | null;
  /** The public enrollment URL for [name]; null without one. */
  url: string | null;
  /** What is funneled now (host:port). */
  funneled: string[];
  /** Where the Funnel points (the server's public enrollment listener). */
  backend: string;
}

/** The Funnel as tshelper sees it, from tailscaled's status and serve configuration. */
export function funnelView(status: { BackendState: string; CertDomains?: string[] | null }, sc: ServeConfig | null, backendPort = FUNNEL_BACKEND_PORT,
  host = LOOPBACK): FunnelView {
  const name = status.BackendState === "Running" ? status.CertDomains?.[0] || null : null;
  return { state: funnelConfigState(sc, name, backendPort, host), name, url: name ? funnelUrl(name) : null, funneled: funneled(sc), backend: funnelBackend(backendPort, host) };
}

/* ---------------------------------------------------------------- what the tailnet allows */

export interface FunnelAccess {
  /** Whether the status said anything about this node's capabilities (CapMap or Capabilities). */
  known: boolean;
  /** HTTPS certificates are on in the tailnet. */
  https: boolean;
  /** The policy gives this node the "funnel" node attribute. */
  funnel: boolean;
  /** The ports Funnel allows ("443,8443,10000"); null when not said. */
  ports: string | null;
  /** [port] is among them. */
  portAllowed: boolean;
}

/** Whether [port] is in a funnel-ports list ("443,8443,10000" or ranges "8000-9000"). */
export function portInList(list: string, port: number): boolean {
  return list.split(",").some((p) => {
    const [a, b] = p.trim().split("-");
    const lo = Number(a);
    const hi = b === undefined ? lo : Number(b);
    return Number.isInteger(lo) && Number.isInteger(hi) && port >= lo && port <= hi;
  });
}

/** What this node may do with Funnel, from its status (Self): as `tailscale funnel` checks it (ipn.CheckFunnelAccess). */
export function funnelAccess(self: PeerStatus | null | undefined, port = FUNNEL_PORT): FunnelAccess {
  const capMap = isObj(self?.CapMap) ? Object.keys(self!.CapMap!) : [];
  const caps = Array.isArray(self?.Capabilities) ? self!.Capabilities!.filter((c): c is string => typeof c === "string") : [];
  const all = [...capMap, ...caps];
  let ports: string | null = null;
  for (const a of all) {
    if (!a.startsWith(FUNNEL_PORTS_CAP + "?")) continue;
    try {
      const u = new URL(a);
      const p = u.searchParams.get("ports");
      u.search = "";
      if (p !== null && u.toString() === FUNNEL_PORTS_CAP) {
        ports = p;
        break;
      }
    } catch {
      // not a URL: not the attribute
    }
  }
  return {
    known: self?.CapMap != null || self?.Capabilities != null,
    https: all.includes("https"), funnel: all.includes("funnel"), ports, portAllowed: ports !== null && portInList(ports, port),
  };
}

/**
 * Why the Funnel cannot work for this node, in the admin's words; null when it can, or when the status does not
 * say ([a].known false: then SegAP sets it up and lets Tailscale decide). [tag]: the server's tag, for the policy line.
 */
export function funnelAccessProblem(a: FunnelAccess, tag: string): string | null {
  if (!a.known) return null;
  if (!a.https) return "HTTPS certificates are off in this tailnet: turn them on (admin console → DNS → HTTPS Certificates)";
  if (!a.funnel) return `The tailnet policy does not allow Funnel for this server: add nodeAttrs funnel for ${tag} ({ "target": ["${tag}"], "attr": ["funnel"] })`;
  if (!a.portAllowed) return `Funnel does not allow port ${FUNNEL_PORT} for this server${a.ports ? ` (allowed: ${a.ports})` : ""}`;
  return null;
}
