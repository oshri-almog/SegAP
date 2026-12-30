/*
 * segapd's words for the home user's page. Its messages are written for people, but some name parts of the system. A
 * message that is not known here is shown as it came.
 */

/** Joins sentences: a capital at the start, a full stop at the end. */
export function sentence(text: string): string {
  const t = text.trim();
  if (t === "") return "";
  const first = /^[a-z][a-z]*(\s|$)/.test(t) ? t.charAt(0).toUpperCase() + t.slice(1) : t;
  return /[.!?…]$/.test(first) ? first : `${first}.`;
}

const RULES: [RegExp, string][] = [
  [/RC32/g, "HaLow board"],
  [/\bthe (Raspberry Pi|device)'s web page\b/g, "the page Wi-Fi"], // "device" on other boards (segapd's platform.Word)
  [/\bRaspberry Pi\b/g, "Pi"],
  [/\bsegap-2g\b/g, "Wi-Fi on 2.4 GHz"],
  [/\bsegap-5g\b/g, "Wi-Fi on 5 GHz"],
  [/\bAP\/VLAN support\b/g, "support for several networks (AP/VLAN)"],
  [/\bAP\/VLAN\b(?! *\))/g, "support for several networks"],
];

/** A message of segapd in the page's words. */
export function plain(message: string): string {
  let t = message;
  for (const [re, to] of RULES) t = t.replace(re, to);
  return sentence(t);
}

/** Why a network can't run at the moment: its addresses are used by a network the Pi is connected to. */
export function suspendedText(reason: string): string {
  const m = /^its subnet (\S+) overlaps the network on (\S+)/.exec(reason);
  if (!m) return plain(reason);
  return `Its addresses (${m[1]}) are also used in the network the Pi is connected to (${m[2]}). It comes back by itself when that ends, or give it other addresses.`;
}

export const BAND_NAMES: Record<string, string> = { "2g": "2.4 GHz", "5g": "5 GHz" };
export const bandName = (band: string): string => BAND_NAMES[band] ?? band;

/** The kind of a connection of the Pi, by its name. */
export function uplinkName(name: string): string {
  if (/^(eth|en)/.test(name)) return "Network cable";
  if (/^wl/.test(name)) return "Wi-Fi";
  if (/^(usb|rndis)/.test(name)) return "USB";
  if (/^(wwan|ppp)/.test(name)) return "Mobile network";
  if (/^(wg|tun|tap)/.test(name)) return "VPN";
  return "Connection";
}
