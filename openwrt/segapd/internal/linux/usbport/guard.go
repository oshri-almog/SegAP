package usbport

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

// GuardTable is the port's own firewall table: what the cable reaches on the board itself, and that nothing gets through
// the board which SegAP's firewall hasn't let pass. It is there before the port is, also without the daemon. (Not
// "segap_usb": the engine looks for the text "inet segap" in `nft list tables` to see that its main table is loaded.)
const (
	GuardTable = "sgusb"
	guardDel   = "table inet " + GuardTable + "\ndelete table inet " + GuardTable + "\n"

	// passMark is compile.Mark: sgfw has let this packet pass.
	passMark = "0x01000000"
	// OnwardChain is the chain in sgfw of the role lan's zone "otg". While it is there the port offers itself as the
	// connected device's way to the internet and its DNS server.
	OnwardChain = "fw_otg"
	// dnsPort is the port's DNS server. Requests to port 53 are led there, so that it gets along with a Pi-hole.
	dnsPort = 10054
)

// guard are the facts the table is made of.
type guard struct {
	role   string // off | lan | wan as the port works now
	addr   string // the board's address, "" for none
	host   string // wan: the gateway, the one device that may manage the board
	manage bool
	onward bool // lan: sgfw takes care of what goes on
	ssh    []int
	web    []int // the web page's ports
}

func (g guard) text() string {
	var b strings.Builder
	line := func(format string, a ...any) { fmt.Fprintf(&b, format+"\n", a...) }
	ports := g.ssh
	if g.role != Off {
		ports = append(append([]int{}, g.ssh...), g.web...)
	}
	open := g.role == Off || g.manage

	line("#!/usr/sbin/nft -f\n# SegAP's USB port: written by segapd, do not edit.")
	b.WriteString(guardDel)
	line("\ntable inet %s {", GuardTable)
	line("\tchain input {")
	line("\t\ttype filter hook input priority filter - 3; policy accept;")
	line("\t\tiifname %q jump cable", Dev)
	line("\t}\n")
	line("\tchain cable {")
	if g.role != Off {
		// (Not in off: that role is the default, and connection tracking then stays out of the board's other links.)
		line("\t\tct state established,related accept")
	}
	// ICMP (by number: nft knows the names only from /etc/protocols), as in SegAP's networks for the port's own address
	// alone. The board's others are nobody's business on the cable.
	if g.addr != "" {
		line("\t\tip daddr %s meta l4proto 1 accept", g.addr)
	}
	line("\t\tip6 daddr { fe80::/10, ff02::/16 } meta l4proto 58 accept")
	if g.role == Wan {
		line("\t\tmeta nfproto ipv4 udp sport 67 udp dport 68 accept")
	} else {
		line("\t\tmeta nfproto ipv4 udp dport 67 accept")
	}
	if g.role == Lan && g.onward {
		line("\t\tip daddr %s meta l4proto { tcp, udp } th dport %d ct original proto-dst 53 accept", g.addr, dnsPort)
	}
	if open {
		switch {
		case g.addr == "":
		case g.role != Wan:
			line("\t\tip daddr %s tcp dport %s accept", g.addr, portSet(ports))
		case g.host != "":
			line("\t\tip saddr %s ip daddr %s tcp dport %s accept", g.host, g.addr, portSet(ports))
		}
		line("\t\tip6 saddr fe80::/10 ip6 daddr fe80::/10 tcp dport %s accept", portSet(ports))
	}
	line("\t\tdrop")
	line("\t}\n")

	line("\t# after sgfw, which marks what it lets pass")
	line("\tchain forward {")
	line("\t\ttype filter hook forward priority filter - 3; policy accept;")
	line("\t\tiifname %q jump onward", Dev)
	switch g.role {
	case Off:
		line("\t\toifname %q jump onward", Dev)
	case Lan:
		// Only answers go to the cable, whatever sgfw marks: after a change from wan it can be an old one for some time,
		// which still takes the port for a way to the internet.
		line("\t\toifname %q ct direction reply jump onward", Dev)
		line("\t\toifname %q drop", Dev)
	}
	line("\t}\n")
	line("\tchain onward {")
	switch g.role {
	case Lan:
		line("\t\tmeta mark & %s == %s accept", passMark, passMark)
	case Wan:
		// Not what the computer on the cable has opened itself, in lan before the change.
		line("\t\tct state established,related ct direction reply accept")
	}
	line("\t\tdrop")
	line("\t}")
	if g.role == Lan && g.onward {
		line("\n\tchain dns {")
		line("\t\ttype nat hook prerouting priority dstnat - 5; policy accept;")
		line("\t\tiifname %q ip daddr %s meta l4proto { tcp, udp } th dport 53 redirect to :%d", Dev, g.addr, dnsPort)
		line("\t}")
	}
	line("}")
	return b.String()
}

func portSet(ports []int) string {
	var s []string
	seen := map[int]bool{}
	for _, n := range ports {
		if !seen[n] {
			seen[n] = true
			s = append(s, strconv.Itoa(n))
		}
	}
	return "{ " + strings.Join(s, ", ") + " }"
}

// openPorts are the ports of SSH and of the web page: those that are set now, and those of st. A program listens on its
// old port until it is started again, and somebody may be logged in there: a port once open stays so until the USB port
// is taken down or the board restarts.
func (p *Port) openPorts(st *State) (ssh, web []int) {
	return union(st.SSH, p.sshPorts()), union(st.Web, []int{platform.WebPort(p.Sys)})
}

func union(a, b []int) []int {
	var out []int
	for _, n := range append(slices.Clone(a), b...) {
		if !slices.Contains(out, n) {
			out = append(out, n)
		}
	}
	return out
}

// guardText is the table for the port as st describes it, with its openPorts.
func (p *Port) guardText(st *State) string {
	ssh, web := p.openPorts(st)
	return guard{role: st.Role, addr: st.Address, host: st.Gateway, manage: st.Config.Manage, onward: st.Onward, ssh: ssh, web: web}.text()
}

// loadGuard loads it. nft takes the file as one step: there is no moment without a table.
func (p *Port) loadGuard(st *State) error {
	if err := p.Sys.WriteFile(guardFile, []byte(p.guardText(st))); err != nil {
		return err
	}
	if err := p.Sys.Exec("nft", "-f", guardFile); err != nil {
		_ = p.Sys.Remove(guardFile) // it says what is loaded
		return fmt.Errorf("the USB port's firewall can't be loaded: %w", err)
	}
	return nil
}

// guardCurrent: the table was loaded with all of st's openPorts.
func (p *Port) guardCurrent(st *State) bool {
	data, err := p.Sys.ReadFile(guardFile)
	return err == nil && string(data) == p.guardText(st)
}

func (p *Port) guardThere() bool {
	_, err := p.Sys.Query("nft", "list", "chain", "inet", GuardTable, "cable")
	return err == nil
}

// onwardThere: SegAP runs with the port in its firewall.
func (p *Port) onwardThere() bool {
	_, err := p.Sys.Query("nft", "list", "chain", "inet", "sgfw", OnwardChain)
	return err == nil
}

// sshPorts are sshd's ports (22 when its settings name none).
func (p *Port) sshPorts() []int {
	const dir = "/etc/ssh/sshd_config.d"
	files := []string{"/etc/ssh/sshd_config"}
	names, _ := p.Sys.ListDir(dir)
	for _, n := range names {
		if strings.HasSuffix(n, ".conf") {
			files = append(files, dir+"/"+n)
		}
	}
	var out []int
	for _, f := range files {
		data, _ := p.Sys.ReadFile(f)
		for _, l := range strings.Split(string(data), "\n") {
			w := strings.Fields(l)
			if len(w) > 0 && strings.EqualFold(w[0], "Match") {
				break
			}
			if len(w) >= 2 && strings.EqualFold(w[0], "Port") {
				if n, err := strconv.Atoi(w[1]); err == nil && n > 0 && n < 65536 {
					out = append(out, n)
				}
			}
		}
	}
	if len(out) == 0 {
		return []int{22}
	}
	return out
}
