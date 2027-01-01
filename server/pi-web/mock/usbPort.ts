/*
 * A pretend USB port for the mock and the tests: usb_port_get, _set, _keep and _revert as openwrt/PI-USB-PORT-DESIGN.md
 * describes them, with made-up devices. The port is unplugged 2 seconds after the answer to a change, is back 2 seconds
 * later, and has the old role again after 3 minutes; what leaves the cable alone is stored at once. The page's own
 * checks stand for segapd's.
 */
import { type UsbPending, type UsbPort, type UsbPortConfig, type UsbPortState, type UsbRole, RESCUE_ADDRESS, fieldProblems, needsKeep } from "../src/pages/usbport/usbPort";
import type { Answer } from "./pi";

const KEEP_S = 180;
/** From the answer to the unplug, until the port runs again, and until the connected device is seen again. */
const UNPLUG_MS = 2000;
const MADE_MS = 4000;
const SEEN_MS = 6000;
/** The address the board picks for LAN by itself, and the one a connected device gives it in WAN. */
const LAN_ADDRESS = "192.168.201.1";
const LEASE = "192.168.137.20";

export type Board = "mangopi" | "zero2w" | "pi3" | "alone" | "stopped";

export const BOARDS: Record<Board, string> = {
  mangopi: "MangoPi with a computer",
  alone: "MangoPi, nothing plugged in yet",
  stopped: "MangoPi, SegAP stopped",
  zero2w: "Pi Zero 2 W, port not switched on",
  pi3: "Pi 3, no device port",
};

const UNSUPPORTED: Partial<Record<Board, { reason: string; hint: string }>> = {
  zero2w: {
    reason: "The USB data port is not switched on as a device port.",
    hint: "Add the line dtoverlay=dwc2 to /boot/firmware/config.txt and restart the board.\nIt is the board's only data port: a USB Wi-Fi adapter, HaLow board or cable adapter on it stops working.",
  },
  pi3: { reason: "A Raspberry Pi 3 has no USB port that can act as a device.", hint: "" },
};

export const usbPortConfig = (role: UsbRole = "off"): UsbPortConfig => ({
  role,
  lan: { ip: "", offerGateway: true, internet: true, homeNetwork: true, homeRoute: false, canReach: [] },
  wan: { dhcp: true, ip: "", prefix: 24, gateway: "", dns1: "", dns2: "", prefer: "last" },
  manage: true,
  hostMaySwitch: true,
});

export interface UsbPortMock {
  /** The answer to a usb_port_ method; null: not one of them. */
  rpc: (method: string, params: Record<string, unknown>) => Answer | null;
  stored: () => UsbPortConfig;
}

/** The address on the cable with the settings [c]; `known`: also before the connected device gave one. */
function addressOf(c: UsbPortConfig, known: boolean): string {
  if (c.role === "off") return RESCUE_ADDRESS;
  if (c.role === "lan") return c.lan.ip || LAN_ADDRESS;
  return c.wan.dhcp ? (known ? LEASE : "") : c.wan.ip;
}

export function createUsbPort({ board = "mangopi", config: first = usbPortConfig(), now = Date.now }: { board?: Board; config?: UsbPortConfig; now?: () => number } = {}): UsbPortMock {
  let config = first;
  /** The last change of the cable: what was on it, and when the answer to it went out. */
  let cable = { was: first, at: -SEEN_MS };
  let pending: { prev: UsbPortConfig; end: number } | null = null;

  const put = (next: UsbPortConfig) => {
    cable = { was: config, at: now() };
    config = next;
  };
  const back = () => {
    if (!pending) return;
    if (now() >= cable.at + UNPLUG_MS) put(pending.prev);
    else {
      config = pending.prev; // nothing happened to the cable yet
      cable.at = -SEEN_MS;
    }
    pending = null;
  };
  const ok = (body: unknown): Answer => ({ status: 200, body });
  const error = (message: string): Answer => ({ status: 400, body: { error: message } });

  const pendingNow = (): UsbPending | null =>
    pending && { from: pending.prev.role, to: config.role, secondsLeft: Math.ceil((pending.end - now()) / 1000), newAddress: addressOf(config, false) };

  const made = () => now() >= cable.at + MADE_MS;
  /** segapd says the new settings only once the change is made. */
  const inForce = () => (pending && !made() ? pending.prev : config);

  const state = (): UsbPortState => {
    const plugged = now() < cable.at + UNPLUG_MS;
    if (!plugged && !made()) return { role: "off", address: "", prefix: 0, hostName: "", hostAddress: "", link: "never", sshOnly: false, internet: "none", notice: "The USB port is not running." };
    const c = plugged ? cable.was : config;
    const seen = board !== "alone" && now() >= cable.at + SEEN_MS;
    const never = board === "alone";
    const address = addressOf(c, seen);
    return {
      role: c.role,
      address,
      prefix: c.role === "off" ? 28 : c.role === "wan" && !c.wan.dhcp ? c.wan.prefix : 24,
      hostName: never || c.role === "wan" ? "" : "example-laptop",
      hostAddress: never ? "" : c.role === "wan" ? (c.wan.dhcp ? "192.168.137.1" : c.wan.gateway) : address.replace(/\d+$/, c.role === "off" ? "2" : "100"),
      link: never ? "never" : seen ? "seen" : "now-unknown",
      sshOnly: c.role === "off",
      internet: c.role === "off" ? "none" : c.role === "wan" ? (seen ? "on" : "none") : !c.lan.internet ? "off" : board === "stopped" ? "stopped" : "on",
      notice: c.role === "lan" && c.lan.internet && board === "stopped" ? "No internet over USB while SegAP is stopped." : "",
    };
  };

  return {
    rpc(method, params) {
      if (pending && now() >= pending.end) back();
      switch (method) {
        case "usb_port_get": {
          const no = UNSUPPORTED[board];
          const answer: UsbPort = { supported: !no, reason: no?.reason ?? "", hint: no?.hint ?? "", config: inForce(), state: state(), pending: pendingNow() };
          return ok(answer);
        }
        case "usb_port_set": {
          if (UNSUPPORTED[board]) return error("this board has no device port");
          if (pending) return error("another change of the USB port waits to be kept");
          const next = params["config"] as UsbPortConfig;
          const problem = Object.values(fieldProblems(next, null))[0];
          if (problem) return error(problem);
          if (!needsKeep(config, next)) {
            config = next;
            return ok({ pending: null });
          }
          pending = { prev: config, end: now() + KEEP_S * 1000 };
          put(next);
          return ok({ pending: pendingNow() });
        }
        case "usb_port_keep":
          if (!pending) return error("no change waits to be kept");
          if (!made()) return error("the change isn't made yet: wait a moment");
          pending = null;
          return ok({});
        case "usb_port_revert":
          if (!pending) return error("no change waits to be kept");
          back();
          return ok({});
        default:
          return null;
      }
    },
    stored: () => config,
  };
}
