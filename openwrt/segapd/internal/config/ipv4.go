package config

import (
	"crypto/rand"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// IPv4 helpers, ported from the app's model/Ipv4.kt (addresses as uint32).

// ParseIPv4 accepts a dotted quad exactly as the app does: four decimal parts 0-255, no leading zeros, no spaces
// inside (the text is trimmed).
func ParseIPv4(text string) (uint32, bool) {
	parts := strings.Split(strings.TrimSpace(text), ".")
	if len(parts) != 4 {
		return 0, false
	}
	var v uint32
	for _, p := range parts {
		if p == "" || len(p) > 3 {
			return 0, false
		}
		for _, c := range p {
			if c < '0' || c > '9' {
				return 0, false
			}
		}
		if len(p) > 1 && p[0] == '0' {
			return 0, false
		}
		n, _ := strconv.Atoi(p)
		if n > 255 {
			return 0, false
		}
		v = v<<8 | uint32(n)
	}
	return v, true
}

// ValidIPv4 reports whether text is a well-formed IPv4 address.
func ValidIPv4(text string) bool {
	_, ok := ParseIPv4(text)
	return ok
}

// FormatIPv4 is the dotted-quad form of v.
func FormatIPv4(v uint32) string {
	return fmt.Sprintf("%d.%d.%d.%d", v>>24&255, v>>16&255, v>>8&255, v&255)
}

func clampPrefix(prefix int) int {
	if prefix < 0 {
		return 0
	}
	if prefix > 32 {
		return 32
	}
	return prefix
}

// Mask is the netmask of prefix (clamped to 0-32).
func Mask(prefix int) uint32 {
	p := clampPrefix(prefix)
	if p == 0 {
		return 0
	}
	return ^uint32(0) << (32 - p)
}

// Network is the network address of ip/prefix.
func Network(ip uint32, prefix int) uint32 { return ip & Mask(prefix) }

// Broadcast is the broadcast address of ip/prefix.
func Broadcast(ip uint32, prefix int) uint32 { return Network(ip, prefix) | ^Mask(prefix) }

// InSubnet reports whether ip is inside net/prefix.
func InSubnet(ip, net uint32, prefix int) bool { return Network(ip, prefix) == Network(net, prefix) }

// IsPrivate is true for the RFC 1918 ranges.
func IsPrivate(ip uint32) bool {
	a, b := ip>>24&255, ip>>16&255
	return a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168)
}

var notPublic = []struct {
	net    string
	prefix int
}{
	{"0.0.0.0", 8}, {"10.0.0.0", 8}, {"100.64.0.0", 10}, {"127.0.0.0", 8}, {"169.254.0.0", 16},
	{"172.16.0.0", 12}, {"192.168.0.0", 16}, {"198.18.0.0", 15}, {"224.0.0.0", 3},
}

// IsPublic is true for addresses a Tailscale exit node forwards (see Ipv4.isPublic).
func IsPublic(ip uint32) bool {
	for _, n := range notPublic {
		v, _ := ParseIPv4(n.net)
		if InSubnet(ip, v, n.prefix) {
			return false
		}
	}
	return true
}

// ParseCIDR parses "a.b.c.d/p"; the address need not be the network address.
func ParseCIDR(text string) (uint32, int, bool) {
	parts := strings.Split(strings.TrimSpace(text), "/")
	if len(parts) != 2 {
		return 0, 0, false
	}
	ip, ok := ParseIPv4(parts[0])
	if !ok {
		return 0, 0, false
	}
	p := parts[1]
	if p == "" || len(p) > 2 {
		return 0, 0, false
	}
	for _, c := range p {
		if c < '0' || c > '9' {
			return 0, 0, false
		}
	}
	n, _ := strconv.Atoi(p)
	if n > 32 {
		return 0, 0, false
	}
	return ip, n, true
}

// Overlaps reports whether a/aPrefix and b/bPrefix share any address.
func Overlaps(a uint32, aPrefix int, b uint32, bPrefix int) bool {
	p := aPrefix
	if bPrefix < p {
		p = bPrefix
	}
	return Network(a, p) == Network(b, p)
}

// CIDR is "network/prefix" of gateway/prefix, or "" when the gateway is not valid.
func CIDR(gateway string, prefix int) string {
	gw, ok := ParseIPv4(gateway)
	if !ok {
		return ""
	}
	return fmt.Sprintf("%s/%d", FormatIPv4(Network(gw, prefix)), prefix)
}

var macRe = regexp.MustCompile(`^([0-9a-f]{2}:){5}[0-9a-f]{2}$`)

// NormalizeMAC returns the lower-case colon form of a MAC address ("AA-BB-..." accepted), as Mac.normalize.
func NormalizeMAC(text string) (string, bool) {
	t := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(text)), "-", ":")
	if !macRe.MatchString(t) {
		return "", false
	}
	return t, true
}

// RandomLocalMAC is a random locally administered unicast MAC address.
func RandomLocalMAC() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	b[0] = b[0]&0xFC | 0x02
	return fmt.Sprintf("%02x:%02x:%02x:%02x:%02x:%02x", b[0], b[1], b[2], b[3], b[4], b[5])
}

const passwordAlphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"

// GeneratePassword is a random password from the app's alphabet (Passwords.generate).
func GeneratePassword(length int) string {
	b := make([]byte, length)
	_, _ = rand.Read(b)
	out := make([]byte, length)
	for i := range b {
		out[i] = passwordAlphabet[int(b[i])%len(passwordAlphabet)]
	}
	return string(out)
}
