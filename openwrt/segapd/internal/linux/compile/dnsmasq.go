package compile

import (
	"fmt"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

// SegAP's own dnsmasq runs as two processes: one hands out addresses and does no DNS, the other forwards DNS and doesn't
// know the leases. So a device can't look up the names of devices on other networks.

// dnsmasq makes both configs from the renderer's lines. Its comments are not taken over: dnsmasq reads at most 1024
// characters of a line and takes the rest for the next one, and a network's name has no limit.
func (k *compiler) dnsmasq() {
	if len(k.p.Groups) == 0 {
		return
	}
	var dhcp, dns, ifs strings.Builder
	for _, g := range k.p.Groups {
		fmt.Fprintf(&ifs, "interface=%s\n", g.Bridge)
	}
	const head = "# SegAP's %s: written by segapd, do not edit.\n"

	fmt.Fprintf(&dhcp, head, "DHCP")
	dhcp.WriteString("port=0\n")
	common(&dhcp, "dhcp")
	dhcp.WriteString(ifs.String())
	// The leases are in memory: after a restart of the device its networks' devices must get their addresses back at once.
	dhcp.WriteString("dhcp-authoritative\n")
	dhcp.WriteString("dhcp-leasefile=" + platform.LeaseFile + "\n")
	hasDNS := map[string]bool{}
	for _, l := range strings.Split(k.p.Dnsmasq, "\n") {
		key, value, _ := strings.Cut(l, "=")
		switch {
		case l == "" || strings.HasPrefix(l, "#"):
		case key == "dhcp-range" || key == "dhcp-host":
			dhcp.WriteString(l + "\n")
		case key == "dhcp-option":
			dhcp.WriteString(l + "\n")
			if tag, opt, _ := strings.Cut(value, ","); strings.HasPrefix(opt, "6,") {
				hasDNS[tag] = true
			}
		default:
			k.problem("", "SegAP on this %s doesn't know the dnsmasq line %q", config.DeviceWord, l)
		}
	}
	// dnsmasq names itself as the DNS server when nothing is set, but with port=0 it has none to offer.
	for _, g := range k.p.Groups {
		if tag := "tag:sg-" + g.ID; !hasDNS[tag] {
			fmt.Fprintf(&dhcp, "dhcp-option=%s,6,%s\n", tag, k.gateway(g.ID))
		}
	}

	fmt.Fprintf(&dns, head, "DNS")
	fmt.Fprintf(&dns, "port=%d\n", DnsPort)
	common(&dns, "dns")
	dns.WriteString(ifs.String())
	// With an interface= line dnsmasq adds the loopback by itself; nothing on the device should ask here.
	dns.WriteString("except-interface=lo\n")
	dns.WriteString("no-hosts\n")
	dns.WriteString("resolv-file=/etc/resolv.conf\n")
	dns.WriteString("domain-needed\n")
	dns.WriteString("cache-size=1000\n")
	if !k.reachesPrivate() {
		// Names that point into private networks are of no use to anyone here, and a way to attack a browser.
		dns.WriteString("bogus-priv\nstop-dns-rebind\n")
	}
	k.file(DhcpConf, dhcp.String(), DhcpUnit)
	k.file(DnsConf, dns.String(), DnsUnit)
}

// common: only what is written here counts, not /etc/dnsmasq.conf (the unit names this file alone).
func common(b *strings.Builder, name string) {
	b.WriteString("bind-dynamic\n") // the bridges come and go, and other programs keep their own ports
	b.WriteString("pid-file=" + platform.RunDir + "/dnsmasq-" + name + ".pid\n")
}

// gateway is network id's gateway address.
func (k *compiler) gateway(id string) string {
	for _, b := range k.p.Bridges {
		if b.Group == id {
			ip, _, _ := strings.Cut(b.Addr, "/")
			return ip
		}
	}
	return ""
}

// reachesPrivate: some network may reach the home network or the tailnet, whose names have private addresses.
func (k *compiler) reachesPrivate() bool {
	for _, x := range k.p.Groups {
		if g := k.c.Group(x.ID); g != nil && (g.Tailscale || g.Internet && g.MayReachUplinkLan()) {
			return true
		}
	}
	// The access policy can open such an address as well.
	for _, s := range k.p.Firewall {
		if s.Type != "rule" || optionOf(s, "dest") != "*" || optionOf(s, "target") != "ACCEPT" || !strings.HasPrefix(optionOf(s, "src"), "sg") {
			continue
		}
		for _, o := range s.Opts {
			if o.Name != "dest_ip" {
				continue
			}
			for _, d := range o.Values {
				if overlapsAny(d, privateNets) {
					return true
				}
			}
		}
	}
	return false
}
