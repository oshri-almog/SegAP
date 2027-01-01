package config

import (
	"regexp"
	"strings"
)

// Tailscale per network (P3-SPEC.md): a group has its own node exactly when it uses an exit node (with internet
// access on) or shares its subnet. Access to the tailnet through the router's own Tailscale (Group.Tailscale) is
// separate and needs no node.

// UsesExitNode: the group's internet goes through a Tailscale exit node (only with internet access on, as the
// app's ConfigWriter writes it).
func (g *Group) UsesExitNode() bool { return trimSpace(g.ExitNodeIP) != "" && g.Internet }

// HasTsNode: SegAP runs a Tailscale node for the group (Group.hasTailscaleInstance in the app).
func (g *Group) HasTsNode() bool { return g.UsesExitNode() || g.ShareSubnet }

// ExitIP is the exit node's address as configured, in dotted form ("" when none is used).
func (g *Group) ExitIP() string {
	if !g.UsesExitNode() {
		return ""
	}
	if v, ok := ParseIPv4(g.ExitNodeIP); ok {
		return FormatIPv4(v)
	}
	return trimSpace(g.ExitNodeIP)
}

var dashes = regexp.MustCompile(`-+`)

// TailscaleHostname is the device name of the group's node in the tailnet: "segap-" and the network's name as a
// DNS label (lower case, every other character '-', at most 50), else its id (Group.tailscaleHostname in the app).
func (g *Group) TailscaleHostname() string {
	var b strings.Builder
	for _, r := range strings.ToLower(g.Name) {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	// Trim after truncating: a DNS label can't end with '-'.
	slug := strings.Trim(dashes.ReplaceAllString(b.String(), "-"), "-")
	if len(slug) > 50 {
		slug = slug[:50]
	}
	slug = strings.Trim(slug, "-")
	if slug == "" {
		slug = g.ID
	}
	return "segap-" + slug
}

// TailscaleStorage is the router field "tailscaleStorage": the mounted filesystem (an SD card, a USB drive) that
// holds SegAP's storage folder "segap/" ("" = found under /mnt by itself).
func (c *Config) TailscaleStorage() string { return trimSpace(c.raw.str("tailscaleStorage", "")) }

var storagePathRe = regexp.MustCompile(`^/[A-Za-z0-9._/-]{1,200}$`)

// storageProblem checks "tailscaleStorage": an absolute path of plain characters, not the router's flash or RAM.
func storageProblem(c *Config) string {
	raw, ok := c.raw["tailscaleStorage"]
	if !ok || kind(raw) == 'z' {
		return ""
	}
	if kind(raw) != 's' {
		return "Tailscale storage must be a folder path such as /mnt/sda1"
	}
	p := strings.TrimRight(c.TailscaleStorage(), "/")
	switch {
	case c.TailscaleStorage() == "":
		return ""
	case !storagePathRe.MatchString(c.TailscaleStorage()) || strings.Contains(p, "/..") || strings.Contains(p, "/./") || strings.Contains(p, "//"):
		return "Tailscale storage must be an absolute folder path of letters, digits and . _ - / (such as /mnt/sda1)"
	case p == "" || under(p, "/etc", "/tmp", "/var", "/proc", "/sys", "/dev", "/overlay", "/rom", "/usr", "/bin", "/sbin", "/lib", "/www", "/root"):
		return "Tailscale storage must be an SD card or USB drive (such as /mnt/sda1), not the " + DeviceWord + "'s own flash or memory"
	}
	return ""
}

// under reports whether p is one of the roots or inside one.
func under(p string, roots ...string) bool {
	for _, r := range roots {
		if p == r || strings.HasPrefix(p, r+"/") {
			return true
		}
	}
	return false
}
