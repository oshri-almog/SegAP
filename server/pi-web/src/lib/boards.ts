/* HaLow boards on USB in plain words: a link's state with what can be done about it, and a board's own state. */
import type { UsbLinkMode } from "@web/lib/phoneConfig";
import type { BoardSummary, LinkStatus } from "../types";
import { plain } from "./words";

export const PI_IS_ROUTER: UsbLinkMode = "PHONE_ROUTER";
export const BOARD_IS_ROUTER: UsbLinkMode = "RC32_ROUTER";

/** Who gives whom the connection. */
export const modeName = (mode: string): string => (mode === PI_IS_ROUTER ? "gets its connection from the Pi" : "the Pi joins its network");

export interface LinkLine {
  text: string;
  tone: "ok" | "wait" | "off" | "problem";
  /** A button that mends it: tell the board its role again, or move its addresses. */
  fix?: "setup" | "lan" | "move";
}

/** A link's state (LuCI's linkLine). */
export function linkLine(l: LinkStatus): LinkLine {
  if (l.op) return { text: plain(l.op.replace(/\s*\(about 15 s\)/, "").replace(/\.\.\.$/, "") + ", about 15 seconds"), tone: "wait" };
  if (!l.enabled) return { text: "Switched off", tone: "off" };
  const piRouter = l.mode === PI_IS_ROUTER;
  switch (l.state) {
    case "stopped":
      return { text: "SegAP is stopped", tone: "off" };
    case "absent":
      return { text: "Not plugged in, or its USB networking is off", tone: "off" };
    case "starting":
      return { text: piRouter ? "Setting it up…" : "Getting an address from the board…", tone: "wait" };
    case "noaddr":
      if (l.reason === "no_lease_wrong_mode") return { text: "The board gives the Pi no address: it is set to the other direction", tone: "problem", fix: "lan" };
      return { text: "Getting an address from the board…", tone: "wait" };
    case "up":
      if (l.reason === "no_peer_yet") return { text: "Waiting for the board…", tone: "wait" };
      if (l.reason === "no_peer_wrong_mode") return { text: "The board does not answer: it is set to the other direction, or has another address", tone: "problem", fix: "setup" };
      if (l.reason === "remote_conflict") return { text: "Connected. A network behind the board uses the same addresses as one here, so it can't be reached", tone: "problem" };
      if (l.inet === false) return { text: "Connected, but the board has no internet", tone: "problem" };
      return { text: l.inet ? "Connected, with internet" : "Connected", tone: "ok" };
    case "error":
      if (l.reason === "subnet_conflict") {
        return piRouter
          ? { text: "Its addresses are used by another network already. Choose other ones with Edit", tone: "problem" }
          : { text: "The board uses the same addresses as a network here", tone: "problem", fix: "move" };
      }
      return { text: "SegAP can't set up the connection to this board. Check its settings with Edit", tone: "problem" };
    default:
      return { text: String(l.state), tone: "off" };
  }
}

export const FIXES: Record<NonNullable<LinkLine["fix"]>, string> = {
  setup: "Set up the board",
  lan: "Set up the board",
  move: "Give the board other addresses",
};

export const HALOW_MODES: Record<string, string> = {
  off: "Off",
  ap: "Base (access point)",
  sta: "Joins a base",
  mesh_gw: "Mesh, with the way out",
  mesh_point: "Mesh point",
};
export const WIFI_MODES: Record<string, string> = { off: "Off", ap: "Own Wi-Fi", sta: "Joins a Wi-Fi", apsta: "Both" };
export const nameOf = (names: Record<string, string>, key: string): string => names[key] ?? key;

/** What a board says of itself, as short facts. */
export function boardFacts(s: BoardSummary | undefined): string[] {
  if (!s) return [];
  return [
    s.fw && `firmware ${s.fw}`,
    s.halowMode && `HaLow: ${nameOf(HALOW_MODES, s.halowMode)}${s.halowSsid ? ` "${s.halowSsid}"` : ""}`,
    s.halowMode && s.halowMode !== "off" && (s.halowConnected ? "HaLow connected" : "HaLow not connected"),
    s.halowRssi !== undefined && `${s.halowRssi} dBm`,
    s.paused && "being updated, or in safe mode",
  ].filter((x): x is string => typeof x === "string" && x !== "");
}
