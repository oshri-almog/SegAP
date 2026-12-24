package system

import (
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// Lease is one line of the dnsmasq leases file.
type Lease struct {
	Expiry   int64
	MAC      string
	IP       string
	Hostname string
}

// ParseLeases reads a dnsmasq leases file: "<expiry> <mac> <ip> <hostname|*> <client-id|*>".
func ParseLeases(text string) []Lease {
	var out []Lease
	for _, line := range strings.Split(text, "\n") {
		f := strings.Fields(line)
		if len(f) < 4 {
			continue
		}
		mac, ok := config.NormalizeMAC(f[1])
		if !ok || !config.ValidIPv4(f[2]) {
			continue
		}
		exp, _ := strconv.ParseInt(f[0], 10, 64)
		host := f[3]
		if host == "*" {
			host = ""
		}
		out = append(out, Lease{Expiry: exp, MAC: mac, IP: f[2], Hostname: host})
	}
	return out
}
