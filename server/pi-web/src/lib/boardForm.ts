/* A HaLow board's own settings as a form, and what of it is sent: only what changed (usb/boardops.go checks it). */
import { SECRET_MASK } from "@segap/shared";
import { obj, str } from "@web/lib/json";
import type { Json } from "../types";

export interface BoardForm {
  hostname: string;
  halowMode: string;
  halowSsid: string;
  /** Masked: unchanged. */
  halowPass: string;
  /** No password: everyone can join. */
  halowOpen: boolean;
  region: string;
  wifiMode: string;
  apSsid: string;
  apPass: string;
  apOpen: boolean;
  admin: string;
  adminAgain: string;
}

/** Where each field is in the board's configuration. */
const KEYS = {
  hostname: ["sys", "hostname"],
  halowMode: ["halow", "mode"],
  halowSsid: ["halow", "ssid"],
  halowPass: ["halow", "pass"],
  region: ["halow", "region"],
  wifiMode: ["wifi", "mode"],
  apSsid: ["wifi", "ap_ssid"],
  apPass: ["wifi", "ap_pass"],
} as const satisfies Partial<Record<keyof BoardForm, readonly [string, string]>>;
type Field = keyof typeof KEYS;

export function readBoard(config: Json): BoardForm {
  const at = (key: Field) => str(obj(config, KEYS[key][0]), KEYS[key][1]) ?? "";
  return {
    hostname: at("hostname"), halowMode: at("halowMode") || "off", halowSsid: at("halowSsid"), halowPass: at("halowPass"), halowOpen: at("halowPass") === "", region: at("region"),
    wifiMode: at("wifiMode") || "off", apSsid: at("apSsid"), apPass: at("apPass"), apOpen: at("apPass") === "", admin: "", adminAgain: "",
  };
}

/** What board_set gets. A masked password is not sent: the board keeps it. */
export function boardChanges(before: BoardForm, now: BoardForm): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  const put = (part: string, key: string, value: string) => ((out[part] ??= {})[key] = value);
  for (const [field, [part, key]] of Object.entries(KEYS) as [Field, readonly [string, string]][]) {
    const open = (field === "halowPass" && now.halowOpen) || (field === "apPass" && now.apOpen);
    const value = open ? "" : now[field].trim() === "" ? "" : field === "hostname" || field === "region" ? now[field].trim() : now[field];
    if (value !== before[field] && value !== SECRET_MASK) put(part, key, value);
  }
  if (now.admin !== "") put("sys", "admin_pass", now.admin);
  return out;
}

export function boardProblems(before: BoardForm, f: BoardForm): string[] {
  const out: string[] = [];
  const wpa = (open: boolean, v: string, was: string) => open || (v === SECRET_MASK && was === SECRET_MASK) || /^[ -~]{8,63}$/.test(v);
  if (!/^[A-Za-z0-9-]{1,31}$/.test(f.hostname.trim())) out.push("Name of the board: 1 to 31 letters, digits or -");
  if (f.halowMode !== "off" && f.halowSsid === "") out.push("Enter the HaLow name");
  if (f.halowMode !== "off" && !wpa(f.halowOpen, f.halowPass, before.halowPass)) out.push("HaLow password: 8 to 63 characters");
  if (f.halowMode !== "off" && !/^[A-Z]{2,3}$/.test(f.region.trim())) out.push("Region: 2 or 3 capital letters, such as EU");
  const ap = f.wifiMode === "ap" || f.wifiMode === "apsta";
  if (ap && f.apSsid === "") out.push("Enter the name of the board's Wi-Fi");
  if (ap && !wpa(f.apOpen, f.apPass, before.apPass)) out.push("Wi-Fi password: 8 to 63 characters");
  if (f.admin !== "" && !/^[ -~]{4,63}$/.test(f.admin)) out.push("Password of the board's page: 4 to 63 English letters, digits and signs");
  if (f.admin !== f.adminAgain) out.push("The two passwords of the board's page are not the same");
  return out;
}
