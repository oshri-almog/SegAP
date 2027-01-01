/*
 * The page's own address: the serve-config entries that publish the server on port 443 of its Tailscale machine, as
 * tailscale/serve.json does in Docker:
 *
 *   TCP["443"]         = { "HTTPS": true }
 *   Web["<name>:443"]  = { "Handlers": { "/": { "Proxy": "http://127.0.0.1:8080" } } }
 *
 * In Docker containerboot applies serve.json at each start. The package (MGMT_INSTALL=deb) has a plain tailscaled, which
 * keeps the serve configuration with the login: after a logout and a login as a new machine it is empty, and the page
 * would be gone. So there tshelper puts these entries back. Pure, and no imports from outside this folder (see funnel.ts).
 */
import { LOOPBACK, type ServeConfig } from "./funnel.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** The port browsers, phones and routers use. */
export const PAGE_PORT = 443;
const PORT = String(PAGE_PORT);
const backend = (port: number, host: string) => `http://${host}:${port}`;

/** Whether [sc] publishes the page on 443 for [name], and for no other name (one left over from a rename). */
export function pagePublished(sc: ServeConfig | null | undefined, name: string, backendPort: number, host = LOOPBACK): boolean {
  if (!isObj(sc) || !isObj(sc["TCP"]) || !isObj(sc["Web"])) return false;
  const tcp = sc["TCP"][PORT];
  const keys = Object.keys(sc["Web"]).filter((k) => k.endsWith(`:${PORT}`));
  const site = sc["Web"][`${name}:${PORT}`];
  const root = isObj(site) && isObj(site["Handlers"]) ? site["Handlers"]["/"] : null;
  return isObj(tcp) && tcp["HTTPS"] === true && keys.length === 1 && isObj(root) && root["Proxy"] === backend(backendPort, host);
}

/** [sc] with the page on 443 for [name]; everything on other ports (the Funnel on 8443) as it is. A copy. */
export function withPage(sc: ServeConfig | null | undefined, name: string, backendPort: number, host = LOOPBACK): ServeConfig {
  const out: Obj = isObj(sc) ? (JSON.parse(JSON.stringify(sc)) as Obj) : {};
  const web: Obj = isObj(out["Web"]) ? out["Web"] : {};
  for (const k of Object.keys(web)) if (k.endsWith(`:${PORT}`)) delete web[k];
  out["TCP"] = { ...(isObj(out["TCP"]) ? out["TCP"] : {}), [PORT]: { HTTPS: true } };
  out["Web"] = { ...web, [`${name}:${PORT}`]: { Handlers: { "/": { Proxy: backend(backendPort, host) } } } };
  return out;
}
