/*
 * A pretend Pi behind the web interface of PI-DESIGN.md, 9.2, for working on the page and for its tests: made-up
 * settings in memory, passwords masked, the page's own checks in place of segapd's, and the apply that goes back by
 * itself unless it is kept. It always counts as logged in. Methods it doesn't have answer 501.
 */
import { SECRET_MASK } from "@segap/shared";
import { allProblems, readPhoneConfig } from "../../web/src/lib/phoneConfig";

type Json = Record<string, unknown>;

export interface Answer {
  status: number;
  body: unknown;
}

const ROLLBACK_S = 60;

const network = (id: string, name: string, net: string, more: Json = {}): Json => ({
  id, name, password: `${name.toLowerCase()}-mock-1234`, gateway: `${net}.1`, prefix: 24, dhcpStart: `${net}.100`, dhcpEnd: `${net}.200`, leaseHours: 12,
  internet: true, devicesSeeEachOther: true, dns1: `${net}.1`, dns2: "", tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "",
  shareSubnet: false, enabled: true, ...more,
});

const RADIO = { ssid: "SegAP-Pi", channel: 6, hidden: false, maxClients: 10, strictIsolation: true, band5: false, channel5: 36, txPower: 0, bandwidth40: false, bands: ["2g"] };

const settings = (): Json => ({
  ...RADIO,
  groups: [
    network("g1", "Family", "10.77.1", { canReach: ["g3"] }),
    network("g2", "Guests", "10.77.2", { uplinkLan: false, devicesSeeEachOther: false, leaseHours: 2, dns1: "1.1.1.1", dns2: "8.8.8.8" }),
    network("g3", "Cameras", "10.77.3", { internet: false, devicesSeeEachOther: false }),
    network("g4", "Field", "10.77.4", { uplink: "usb:u1", uplinkStrict: true, enabled: false }),
  ],
  staticLeases: [{ mac: "02:00:00:00:00:01", groupId: "g3", ip: "10.77.3.20", label: "Door camera" }],
  blockedMacs: [],
  profiles: [{ id: "p1", name: "Default", ...RADIO }],
  activeProfile: "p1",
  usbLinks: [
    { id: "u1", name: "HaLow board", serial: "020000000001", mode: "RC32_ROUTER", enabled: true, gateway: "10.48.1.1", prefix: 24, peerIp: "10.48.1.2",
      dns1: "1.1.1.1", dns2: "8.8.8.8", internet: true, tailscale: false, canReach: [], remoteSubnets: [], internetSource: true, otherAppsMayReach: false },
  ],
});

const groupsOf = (c: Json) => c["groups"] as Json[];

/** [config] with every Wi-Fi password replaced by the mask. */
const masked = (config: Json): Json => ({ ...config, groups: groupsOf(config).map((g) => ({ ...g, password: SECRET_MASK })) });

export interface Pi {
  handle: (method: string, path: string, body: Json, requestedWith?: unknown) => Answer;
  /** The stored settings, passwords included (tests). */
  stored: () => Json;
  /** Another change of the settings, as the management server makes one (tests: the conflict). */
  changeElsewhere: (change: (c: Json) => Json) => void;
}

export function createPi(now: () => number = Date.now): Pi {
  let config = settings();
  let rev = 1;
  let revs = 1;
  let pending: { id: string; prev: Json; prevRev: number; end: number } | null = null;
  let rolledBack = "";

  const put = (next: Json) => {
    config = next;
    rev = ++revs;
  };
  /** The old settings with their old revision: segapd's is the file's checksum. */
  const rollback = () => {
    if (pending) [config, rev, rolledBack] = [pending.prev, pending.prevRev, pending.id];
    pending = null;
  };
  const ok = (body: unknown = { ok: true }): Answer => ({ status: 200, body });
  const error = (status: number, message: string): Answer => ({ status, body: { error: message } });
  /** The stored password in place of each mask, by the network's id; a mask with nothing behind it is an error. */
  const unmasked = (next: Json): Json => ({
    ...next,
    groups: groupsOf(next).map((g) => {
      if (g["password"] !== SECRET_MASK) return g;
      const old = groupsOf(config).find((x) => x["id"] === g["id"]);
      if (!old) throw new Error(`${String(g["name"])}: no stored password`);
      return { ...g, password: old["password"] };
    }),
  });
  const check = (next: Json) => {
    const problems = allProblems(readPhoneConfig(next), "openwrt").map((message) => ({ path: "", message }));
    return { ok: problems.length === 0, problems };
  };

  const rpc = (method: string, p: Json): Answer => {
    switch (method) {
      case "config_get":
        return ok({ config: masked(config), rev: String(rev), applied: true });
      case "validate":
        return ok(check(unmasked(p["config"] as Json)));
      case "apply": {
        if (pending) return error(400, "still checking the connection");
        if (p["baseRev"] !== String(rev)) return error(409, "the settings changed meanwhile");
        const next = unmasked(p["config"] as Json);
        const checked = check(next);
        if (!checked.ok) return ok(checked);
        pending = { id: `a${rev}`, prev: config, prevRev: rev, end: now() + ROLLBACK_S * 1000 };
        put(next);
        return ok(checked);
      }
      case "rollback":
        rollback();
        return ok();
      case "status":
        return ok({
          running: true, state: "running", applied: String(rev), pendingApply: false, groups: [], clients: [], radios: [], warnings: [],
          pending: pending && { id: pending.id, secondsLeft: Math.ceil((pending.end - now()) / 1000), confirmed: false },
        });
      case "net_info":
        return ok({ hostname: "raspberrypi", uplinks: [{ name: "wlan0", up: true, ip: "192.168.1.50" }, { name: "eth0", up: false }] });
      default:
        return error(501, `${method} is not in the mock`);
    }
  };

  return {
    handle(method, path, body, requestedWith) {
      if (pending && now() > pending.end) rollback();
      if (method === "GET") return path === "/api/session" ? ok({ state: "ok", version: "0.0.0-mock", hostname: "raspberrypi" }) : error(404, "not found");
      if (requestedWith !== "segap-ui") return error(403, "the header X-Requested-With is missing");
      try {
        if (path === "/api/keep") {
          if (body["id"] === rolledBack) return error(400, "too late: that change was rolled back");
          if (pending && pending.id !== body["id"]) return error(400, "unknown change");
          pending = null;
          return ok();
        }
        return path.startsWith("/api/rpc/") ? rpc(path.slice("/api/rpc/".length), body) : error(404, "not found");
      } catch (e) {
        return error(400, e instanceof Error ? e.message : String(e));
      }
    },
    stored: () => config,
    changeElsewhere: (change) => put(change(config)),
  };
}
