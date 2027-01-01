/* The networks of the settings: what one runs into, and other addresses for it. */
import { parseIpv4, formatIpv4, networkCidr, networkOf } from "@web/lib/ipv4";
import { type PhoneConfig, suggestNewGroup } from "@web/lib/phoneConfig";

/** [config] with network [id] in a free /24 that is not one of [taken]; devices with a fixed IP keep its last number. */
export function moveNetwork(config: PhoneConfig, id: string, taken: readonly string[]): PhoneConfig {
  const old = config.groups.find((g) => g.id === id);
  if (!old) return config;
  const to = suggestNewGroup(config, old.name, taken);
  const net = networkOf(parseIpv4(to.gateway)!, 24);
  const moved = (ip: string) => {
    const v = parseIpv4(ip);
    return v === null ? ip : formatIpv4(net + (v & 255));
  };
  const own = (dns: string) => (dns === old.gateway ? to.gateway : dns);
  return {
    ...config,
    groups: config.groups.map((g) => (g.id === id ? { ...g, gateway: to.gateway, prefix: 24, dhcpStart: to.dhcpStart, dhcpEnd: to.dhcpEnd, dns1: own(g.dns1), dns2: own(g.dns2) } : g)),
    staticLeases: config.staticLeases.map((l) => (l.groupId === id ? { ...l, ip: moved(l.ip) } : l)),
  };
}

export const cidrOf = (g: { gateway: string; prefix: number }): string => networkCidr(g.gateway, g.prefix);

/** The text of a QR code with which a phone joins a Wi-Fi. */
export function joinCode(ssid: string, password: string, hidden: boolean): string {
  const esc = (s: string) => s.replace(/([\\;,":])/g, "\\$1");
  return `WIFI:T:WPA;S:${esc(ssid)};P:${esc(password)};${hidden ? "H:true;" : ""};`;
}
