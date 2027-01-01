/*
 * The demo's Pi: the pretend Pi of mock/, whose values move a little. What a visitor changes is kept as the list of his calls,
 * which a reload plays again on a new Pi, with the clock of then.
 */
import { type Answer, type Pi, createPi } from "../mock/pi";
import { NASTY, type Scenario } from "../mock/world";
import type { Client, HalowUnit, Json, Releases, Status, UsbStatus } from "../src/types";

export const VERSION = "0.9.4-1";

/** What the strip offers. */
export const SITUATIONS: Partial<Record<Scenario, string>> = {
  usbport: "In use",
  new: "First setup",
  trouble: "When something goes wrong",
  builtin: "Only the built-in Wi-Fi",
  unsure: "A change you must keep",
  undone: "A change that is undone",
};

export interface Kept {
  scenario: Scenario;
  start: number;
  calls: { t: number; path: string; body: Json }[];
}

/** Calls that change nothing: not worth keeping. */
const READS = new Set(["config_get", "validate", "status", "net_info", "platform_get", "secret_get", "logs", "logs_before", "watch", "usb_status", "board_get", "ts_info", "ts_exit_nodes", "mgmt_status", "upgrade_status", "upgrade_releases", "usb_port_get"].map((m) => `/api/rpc/${m}`));

const wave = (t: number, seed: number, by: number, seconds: number) => Math.round(by * Math.sin((t / 1000 / seconds) * 2 * Math.PI + seed * 1.7));

export interface DemoPi {
  handle: (method: string, path: string, body: Json) => Answer;
  kept: Kept;
}

export function demoPi(kept: Kept, clock: () => number = Date.now): DemoPi {
  let then: number | null = kept.start;
  const now = () => then ?? clock();
  const pi: Pi = createPi({ scenario: kept.scenario, now, version: VERSION });
  for (const c of kept.calls) {
    then = c.t;
    pi.handle("POST", c.path, c.body, "segap-ui");
  }
  then = null;

  const clients = (list: Client[]) =>
    list.forEach((c, i) => {
      const t = now();
      const s = Math.max(0, (t - kept.start) / 1000);
      if (c.rssi !== null) c.rssi += wave(t, i, 3, 27);
      c.connectedSec += Math.floor(s);
      if (c.txBytes !== null) c.txBytes += Math.round((s * 420_000) / (i + 1));
      if (c.rxBytes !== null) c.rxBytes += Math.round((s * 31_000) / (i + 1));
    });
  const units = (usb: UsbStatus) => {
    const t = now();
    for (const l of usb.links) l.board?.units?.forEach((u: HalowUnit, i) => {
      if (u.upRssi) u.upRssi += wave(t, i, 3, 33);
      if (u.upRttMs) u.upRttMs += wave(t, i + 3, 4, 21);
    });
  };
  /** A copy of the answer [body] as the demo shows it: the mock has strange names, made-up versions and a log of everything. */
  const shown = (path: string, body: unknown): unknown => {
    const copy = JSON.parse(JSON.stringify(body ?? null).replaceAll(NASTY, "kitchen-radio").replaceAll("HaLow-Mock", "HaLow-Farm")) as unknown;
    switch (path) {
      case "/api/rpc/status": {
        const s = copy as Status;
        clients(s.clients);
        if (s.usb) units(s.usb);
        break;
      }
      case "/api/rpc/usb_status":
        units(copy as UsbStatus);
        break;
      case "/api/rpc/upgrade_releases":
        return { current: VERSION, edition: "linux", releases: [] } satisfies Releases;
      case "/api/rpc/logs":
      case "/api/rpc/logs_before":
        return { lines: (copy as { lines: string[] }).lines.filter((l) => !l.includes(" is suspended: ")) };
    }
    return copy;
  };

  return {
    kept,
    handle(method, path, body) {
      if (method === "POST" && !READS.has(path)) kept.calls.push({ t: now(), path, body });
      const a = pi.handle(method, path, body, "segap-ui");
      return a.status === 200 ? { status: 200, body: shown(path, a.body) } : a;
    },
  };
}
