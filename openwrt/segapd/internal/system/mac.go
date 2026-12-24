package system

import (
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// LanMAC is the router's own MAC for the management server (hello device.mac, server/NODE-NAMING.md: the last four
// hex digits name its Tailscale machines): the LAN's (network.lan's device, else br-lan), else the first physical
// ethernet interface's by name (not virtual, not wireless, not on USB: a HaLow board's), never one of SegAP's own
// (its bridges, the Tailscale nodes' links). Lower case with colons; "" when none has one.
func LanMAC(s System) string {
	var lan []string
	if out, err := s.Query("uci", "-q", "show", "network"); err == nil {
		lan = append(lan, LanDeviceFromUCI(ParseUCIShow(out)))
	}
	for _, d := range append(lan, "br-lan") {
		if !segapNetdev(d) {
			if m := netdevMAC(s, d); m != "" {
				return m
			}
		}
	}
	devs, _ := s.ListDir("/sys/class/net")
	for _, d := range devs {
		if d == "lo" || segapNetdev(d) || strings.TrimSpace(readText(s, "/sys/class/net/"+d+"/type")) != "1" {
			continue
		}
		link, err := s.Readlink("/sys/class/net/" + d)
		if err != nil || strings.Contains(link, "/virtual/") || strings.Contains(link, "/usb") {
			continue
		}
		if Exists(s, "/sys/class/net/"+d+"/wireless") || Exists(s, "/sys/class/net/"+d+"/phy80211") {
			continue
		}
		if m := netdevMAC(s, d); m != "" {
			return m
		}
	}
	return ""
}

// segapNetdev: an interface SegAP made (its bridges, its APs and VLAN ports, the Tailscale nodes' veth links) or a
// Tailscale one.
func segapNetdev(d string) bool {
	if strings.HasPrefix(d, "br-sg") || strings.HasPrefix(d, "segap") || strings.HasPrefix(d, "tailscale") {
		return true
	}
	if strings.HasPrefix(d, "sg") && len(d) > 2 {
		rest := strings.TrimSuffix(d[2:], "p")
		return rest != "" && strings.Trim(rest, "0123456789") == ""
	}
	return false
}

func readText(s System, path string) string {
	data, err := s.ReadFile(path)
	if err != nil {
		return ""
	}
	return string(data)
}

// netdevMAC is an interface's MAC, "" when it has none (or an all-zero one).
func netdevMAC(s System, d string) string {
	m, ok := config.NormalizeMAC(readText(s, "/sys/class/net/"+d+"/address"))
	if !ok || m == "00:00:00:00:00:00" {
		return ""
	}
	return m
}
