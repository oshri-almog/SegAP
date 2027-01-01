/* The Pi's Wi-Fi radios in plain words, and which of them SegAP uses (linux/compile radio.go chooses). */
import { CHANNELS_24GHZ, CHANNELS_5GHZ } from "@web/lib/phoneConfig";
import type { Band, NetInfo, PlatformInfo, PlatformSettings, Radio } from "../types";
import { bandName } from "./words";

export const builtIn = (r: Radio): boolean => r.bus !== "usb";
export const radioName = (r: Radio): string => (builtIn(r) ? "Built-in Wi-Fi" : `USB Wi-Fi adapter${r.netdev ? ` (${r.netdev})` : ""}`);

/**
 * The radios as they will be in [country]. The Pi lists the channels of the country in force, and without one no 5 GHz at
 * all. What another country allows only the Pi knows (validate): until then every band that a radio has is possible, and
 * every width.
 */
export function radiosIn(info: Pick<PlatformInfo, "radios" | "platform" | "systemCountry">, country: string): Radio[] {
  if (country === "" || country === (info.platform.country || info.systemCountry)) return info.radios;
  const all = { "2g": CHANNELS_24GHZ, "5g": CHANNELS_5GHZ };
  return info.radios.map((r) => (r.ap ? { ...r, widths: undefined, bands: Object.fromEntries((r.hwBands ?? []).map((b) => [b, all[b]])) } : r));
}

const channels = (r: Radio, band: Band): number[] => r.bands[band] ?? [];
/** The bands an access point may use on it now. */
export const bandsOf = (r: Radio): Band[] => (["2g", "5g"] as const).filter((b) => r.ap && channels(r, b).length > 0);
export const canRun = (r: Radio, band?: Band): boolean => (band ? bandsOf(r).includes(band) : bandsOf(r).length > 0);

/**
 * The radio for [band], one of the [bands] that are wanted: the chosen one, else a free USB adapter that keeps several networks
 * apart, a weak one only when there is no other. Null: none.
 */
export function radioFor(band: Band, radios: readonly Radio[], settings: PlatformSettings, bands: readonly Band[] = [band]): Radio | null {
  const mac = settings.radios[band]?.toLowerCase();
  if (mac) return radios.find((r) => r.permMac === mac && canRun(r, band)) ?? null;
  const taken = Object.entries(settings.radios).filter(([b]) => b !== band).map(([, m]) => m?.toLowerCase());
  const weak = (r: Radio) => (r.weak ? 1 : 0);
  const free = radios
    .filter((r) => !builtIn(r) && r.apVlan && r.inUse === "" && !taken.includes(r.permMac))
    .sort((a, b) => weak(a) - weak(b) || bandsOf(a).length - bandsOf(b).length || a.permMac.localeCompare(b.permMac));
  if (bands.length > 1 && taken.length === 0) {
    // two radios for two bands, if there are two
    const pairs = free.flatMap((a) => free.filter((b) => a !== b && canRun(a, "2g") && canRun(b, "5g")).map((b) => ({ "2g": a, "5g": b })));
    const best = pairs.sort((a, b) => weak(a["2g"]) + weak(a["5g"]) - weak(b["2g"]) - weak(b["5g"]))[0];
    if (best) return best[band];
  }
  return free.find((r) => canRun(r, band)) ?? null;
}

/** The channel widths the radio of each band takes; a band is absent where that is not known. */
export const widthsFor = (radios: readonly Radio[], settings: PlatformSettings, bands?: readonly Band[]): Partial<Record<Band, number[]>> =>
  Object.fromEntries((["2g", "5g"] as const).flatMap((b) => {
    const w = radioFor(b, radios, settings, bands)?.widths?.[b];
    return w ? [[b, w]] : [];
  }));

/** Whether both bands can run at once: each needs a radio of its own. */
export function bothBands(radios: readonly Radio[]): boolean {
  return radios.some((a) => radios.some((b) => a !== b && canRun(a, "2g") && canRun(b, "5g")));
}

/** The Pi's own connection to the internet is only on this radio. */
export function onlyConnection(r: Radio, net: NetInfo | undefined): boolean {
  const up = (net?.uplinks ?? []).filter((u) => u.default && u.up);
  return up.length > 0 && up.every((u) => (u.device ?? u.name) === r.netdev);
}

/** Who uses a radio already: a connection's name, or null. "unknown: …" is what the Pi says when it can't tell. */
export function usedBy(r: Radio): string | null {
  if (r.inUse === "") return null;
  return r.inUse.startsWith("unknown") ? "maybe a connection of its own" : r.inUse;
}

/** What is wrong with a radio as an access point, or null. */
export const weakness = (r: Radio): string | null => (r.weak ? `This Wi-Fi ${r.weak}.` : null);

/** What to know about a radio before choosing it. */
export function radioFacts(r: Radio): string[] {
  const out: string[] = [];
  if (!r.ap) return ["It can't be an access point, so SegAP can't use it."];
  const bands = bandsOf(r);
  const closed = (r.hwBands ?? []).filter((b) => !bands.includes(b));
  out.push(bands.length > 0 ? bands.map(bandName).join(" and ") : "No band may be used here");
  if (closed.length > 0) out.push(`${closed.map(bandName).join(" and ")} is not allowed for an access point in this country`);
  out.push(r.apVlan ? "several networks" : "one network only");
  if (r.clientLimit > 0) out.push(`about ${r.clientLimit} devices at a time`);
  const used = usedBy(r);
  if (used) out.push(`used by the Pi itself: ${used}`);
  return out;
}

export const ONE_NETWORK = "This Wi-Fi can run only one network. Switch the others off, or plug in a USB Wi-Fi adapter for several networks.";
export const NO_RADIO = "No Wi-Fi in this Pi can be used for SegAP. Plug in a USB Wi-Fi adapter that can be an access point. It shows up here by itself after a few seconds.";
