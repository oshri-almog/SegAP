package host

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const (
	// Mark is set on every packet that SegAP's table inet sgfw has accepted (and nowhere else).
	Mark = "0x1000000"

	chainIn  = "SEGAP-IN"
	chainFwd = "SEGAP-FWD"
)

// ConflictError names a program that SegAP can't run beside.
type ConflictError struct{ Program, Fix string }

func (e *ConflictError) Error() string {
	return "SegAP can't run beside " + e.Program + ": " + e.Fix
}

// Coexist lets SegAP's packets on devs through other firewalls (ufw, Docker, own iptables rules that drop the rest). An
// accept in sgfw doesn't stop a later drop, so iptables gets two chains in front, which accept only packets on devs that
// carry sgfw's mark: without sgfw they accept nothing. They are there only while an iptables chain needs them. devs are
// all interfaces sgfw judges. A *ConflictError names a program SegAP can't run beside. Nothing of another program is
// changed. It is meant to be called again every few seconds: other firewalls rebuild their rules at any time.
func Coexist(s system.System, devs []string) (warnings []string, err error) {
	for _, d := range devs {
		if !devRe.MatchString(d) {
			return nil, fmt.Errorf("%q is not an interface name", d)
		}
	}
	warnings, err = conflicts(s)
	if err != nil {
		return nil, err
	}
	rs, err := nftRules(s)
	if err != nil {
		return nil, err
	}
	tables, err := iptables(s, rs)
	if err != nil {
		return nil, err
	}
	w, err := rs.conflict(tables)
	if err != nil {
		return nil, err
	}
	warnings = append(warnings, w...)
	var u undo
	for _, t := range tables {
		if t.output {
			warnings = append(warnings, outputWarning("iptables, OUTPUT"))
		}
		text := t.want(devs)
		if text == "" {
			continue
		}
		u.add(func() error { return t.back(s) })
		if err := t.restore(s, text); err != nil {
			return nil, u.run(err)
		}
	}
	return warnings, nil
}

// CoexistOff removes the chains, from what the device holds (so also after a crash, and when they are gone already).
func CoexistOff(s system.System) error {
	rs, err := nftRules(s)
	if err != nil {
		return err
	}
	tables, err := iptables(s, rs)
	if err != nil {
		return err
	}
	var errs []string
	for _, t := range tables {
		if text := t.want(nil); text != "" {
			if err := t.restore(s, text); err != nil {
				errs = append(errs, err.Error())
			}
		}
	}
	return joined(errs)
}

// ---------------------------------------------------------------- iptables

// ipt is iptables' filter table as one of its two variants holds it. A device can have both (ufw through one, a script
// through the other), and then a packet has to pass both.
type ipt struct {
	variant string // nft | legacy
	rules   map[string][]string
	own     map[string]bool // SegAP's chains that exist
	need    map[string]bool // INPUT, FORWARD: something in it drops the rest
	output  bool            // OUTPUT drops the rest
}

// iptables reads the variants in use, without waking the other: asking iptables-legacy creates its table, and packets
// would then pass it for good.
func iptables(s system.System, rs *ruleset) ([]*ipt, error) {
	var out []*ipt
	if rs.has("ip", "filter", "INPUT") || rs.has("ip", "filter", "FORWARD") || rs.has("ip", "filter", "OUTPUT") ||
		rs.has("ip", "filter", chainIn) || rs.has("ip", "filter", chainFwd) {
		text, err := s.Query("iptables-nft", "-S")
		switch {
		case err == nil:
			out = append(out, parseIptables("nft", text))
		case strings.Contains(err.Error(), "incompatible") || missing(err):
			// Somebody's own nft table with iptables' names: judged with the other nft tables.
		default:
			return nil, err
		}
	}
	names, err := readTrim(s, "/proc/net/ip_tables_names")
	if err != nil && !system.IsNotExist(err) {
		return nil, err
	}
	if contains(strings.Fields(names), "filter") {
		text, err := s.Query("iptables-legacy", "-w", "5", "-S")
		if err != nil && !missing(err) {
			return nil, err
		}
		if err == nil {
			out = append(out, parseIptables("legacy", text))
		}
	}
	return out, nil
}

// missing: the program isn't installed.
func missing(err error) bool { return strings.Contains(err.Error(), "executable file not found") }

func parseIptables(variant, text string) *ipt {
	t := &ipt{variant: variant, rules: map[string][]string{}, own: map[string]bool{}, need: map[string]bool{}}
	for _, line := range strings.Split(text, "\n") {
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		chain := f[1]
		drops := false
		switch f[0] {
		case "-P":
			drops = len(f) > 2 && f[2] != "ACCEPT"
			t.output = t.output || (drops && chain == "OUTPUT")
		case "-N":
			t.own[chain] = chain == chainIn || chain == chainFwd
		case "-A":
			rule := strings.Join(f[2:], " ")
			t.rules[chain] = append(t.rules[chain], rule)
			drops = dropsRest(rule) || strings.HasPrefix(target(rule), "ufw-")
			t.output = t.output || (dropsRest(rule) && chain == "OUTPUT")
		}
		t.need[chain] = t.need[chain] || drops
	}
	return t
}

// target is the chain or verdict a rule jumps to.
func target(rule string) string {
	f := strings.Fields(rule)
	for i := 0; i+1 < len(f); i++ {
		if f[i] == "-j" || f[i] == "-g" {
			return f[i+1]
		}
	}
	return ""
}

// dropsRest: the rule drops whatever reaches it.
func dropsRest(rule string) bool {
	return rule == "-j DROP" || rule == "-j REJECT" || strings.HasPrefix(rule, "-j REJECT --reject-with")
}

// ownRules are the rules of SegAP's chains, as iptables -S prints them.
func ownRules(chain string, devs []string) []string {
	const accept = " -m mark --mark " + Mark + "/" + Mark + " -j ACCEPT"
	var out []string
	for _, d := range devs {
		out = append(out, "-i "+d+accept)
		if chain == chainFwd {
			out = append(out, "-o "+d+accept)
		}
	}
	return out
}

var hooks = []struct{ hook, chain string }{{"INPUT", chainIn}, {"FORWARD", chainFwd}}

// want is the iptables-restore text that puts SegAP's chains in place where they are needed and away where not; "" when
// all is as wanted. The whole text takes effect at once or not at all.
func (t *ipt) want(devs []string) string {
	b := ""
	for _, h := range hooks {
		jump := "-j " + h.chain
		jumps, inFront := 0, true
		for i, r := range t.rules[h.hook] {
			if target(r) != h.chain {
				continue
			}
			if jumps++; jumps == 1 {
				for _, before := range t.rules[h.hook][:i] {
					inFront = inFront && !mayDrop(before)
				}
			}
		}
		if len(devs) == 0 || !t.need[h.hook] {
			for i := 0; i < jumps; i++ {
				b += "-D " + h.hook + " " + jump + "\n"
			}
			if t.own[h.chain] {
				b += "-F " + h.chain + "\n-X " + h.chain + "\n"
			}
			continue
		}
		rules := ownRules(h.chain, devs)
		if jumps == 1 && inFront && strings.Join(rules, "\n") == strings.Join(t.rules[h.chain], "\n") {
			continue
		}
		b += ":" + h.chain + " - [0:0]\n" // made, or emptied
		for _, r := range rules {
			b += "-A " + h.chain + " " + r + "\n"
		}
		if jumps == 1 && inFront {
			continue
		}
		for i := 0; i < jumps; i++ {
			b += "-D " + h.hook + " " + jump + "\n"
		}
		b += "-I " + h.hook + " 1 " + jump + "\n"
	}
	return b
}

// mayDrop: a rule in front of SegAP's that can drop its packets. Others (fail2ban's) may stay in front: moving to the
// top each time would be a race with programs that do the same.
func mayDrop(rule string) bool {
	to := target(rule)
	return dropsRest(rule) || strings.HasPrefix(to, "ufw-") || strings.HasPrefix(to, "DOCKER")
}

// back puts SegAP's chains back as t found them.
func (t *ipt) back(s system.System) error {
	rs, err := nftRules(s)
	if err != nil {
		return err
	}
	all, err := iptables(s, rs)
	if err != nil {
		return err
	}
	for _, now := range all {
		if now.variant != t.variant {
			continue
		}
		b := ""
		for _, h := range hooks {
			if strings.Join(now.rules[h.chain], "\n") == strings.Join(t.rules[h.chain], "\n") && now.own[h.chain] == t.own[h.chain] &&
				strings.Join(now.rules[h.hook], "\n") == strings.Join(t.rules[h.hook], "\n") {
				continue
			}
			for _, r := range now.rules[h.hook] {
				if target(r) == h.chain {
					b += "-D " + h.hook + " -j " + h.chain + "\n"
				}
			}
			if t.own[h.chain] {
				b += ":" + h.chain + " - [0:0]\n"
				for _, r := range t.rules[h.chain] {
					b += "-A " + h.chain + " " + r + "\n"
				}
			} else if now.own[h.chain] {
				b += "-F " + h.chain + "\n-X " + h.chain + "\n"
			}
			for i, r := range t.rules[h.hook] {
				if target(r) == h.chain {
					b += fmt.Sprintf("-I %s %d %s\n", h.hook, i+1, r)
				}
			}
		}
		if b != "" {
			return t.restore(s, b)
		}
	}
	return nil
}

func (t *ipt) restore(s system.System, text string) error {
	return s.ExecInput("*filter\n"+text+"COMMIT\n", "iptables-"+t.variant+"-restore", "-w", "5", "--noflush")
}

// ---------------------------------------------------------------- nft

// ruleset is what `nft -j list ruleset` says, as far as it matters here: the chains, and which of them end in a drop.
type ruleset struct{ chains []*nftChain }

type nftChain struct {
	Family, Table, Name, Type, Hook, Policy string
	drops                                   bool // a rule without a condition drops the rest
}

func nftRules(s system.System) (*ruleset, error) {
	var doc struct {
		Nftables []struct {
			Chain *nftChain
			Rule  *struct {
				Family, Table, Chain string
				Expr                 []map[string]json.RawMessage
			}
		}
	}
	// -t: without the elements of sets, which can be thousands (block lists).
	if err := queryJSON(s, &doc, "nft", "-j", "-t", "list", "ruleset"); err != nil {
		return nil, err
	}
	rs := &ruleset{}
	for _, o := range doc.Nftables {
		if o.Chain != nil {
			rs.chains = append(rs.chains, o.Chain)
		}
	}
	for _, o := range doc.Nftables {
		if o.Rule == nil {
			continue
		}
		if c := rs.chain(o.Rule.Family, o.Rule.Table, o.Rule.Chain); c != nil {
			c.drops = c.drops || unconditionalDrop(o.Rule.Expr)
		}
	}
	return rs, nil
}

func unconditionalDrop(expr []map[string]json.RawMessage) bool {
	drop := false
	for _, e := range expr {
		for k := range e {
			switch k {
			case "drop", "reject":
				drop = true
			case "counter", "log":
			default:
				return false
			}
		}
	}
	return drop
}

func (rs *ruleset) chain(family, table, name string) *nftChain {
	for _, c := range rs.chains {
		if c.Family == family && c.Table == table && c.Name == name {
			return c
		}
	}
	return nil
}

func (rs *ruleset) has(family, table, chain string) bool {
	return rs.chain(family, table, chain) != nil
}

// ownTables are SegAP's.
var ownTables = map[string]bool{"inet segap": true, "inet sgfw": true, "bridge sgbr": true}

// conflict finds a chain of somebody's own nft rules that drops what it doesn't know, SegAP's packets among it: there
// is no place for an accept of SegAP's without changing that table. (IPv6 chains don't matter: SegAP's networks have
// none.)
func (rs *ruleset) conflict(tables []*ipt) (warnings []string, err error) {
	iptNft := false
	for _, t := range tables {
		iptNft = iptNft || t.variant == "nft"
	}
	for _, c := range rs.chains {
		if c.Type != "filter" || (c.Policy != "drop" && !c.drops) || ownTables[c.Family+" "+c.Table] ||
			(c.Family != "ip" && c.Family != "inet" && c.Family != "bridge") {
			continue
		}
		if iptNft && c.Family == "ip" && c.Table == "filter" && (c.Name == "INPUT" || c.Name == "FORWARD" || c.Name == "OUTPUT") {
			continue // iptables' own: Coexist's chains
		}
		where := fmt.Sprintf("chain %s of the nftables table %s %s", c.Name, c.Family, c.Table)
		switch c.Hook {
		case "prerouting", "input", "forward":
			return nil, &ConflictError{Program: "a firewall that drops what it doesn't know (" + where + ")",
				Fix: "remove its drop policy or rule. The firewall ufw works together with SegAP"}
		case "output":
			warnings = append(warnings, outputWarning(where))
		}
	}
	return warnings, nil
}

func outputWarning(where string) string {
	return "The firewall on this " + config.DeviceWord + " also drops what the device itself sends (" + where +
		"): let DHCP answers (UDP from port 67) out on SegAP's bridges (br-sg...), else no device there gets an address"
}

// ---------------------------------------------------------------- programs

// Conflicts looks for programs that SegAP can't run beside; the error is a *ConflictError then. Coexist does it too.
func Conflicts(s system.System) error {
	if _, err := conflicts(s); err != nil {
		return err
	}
	rs, err := nftRules(s)
	if err != nil {
		return err
	}
	tables, err := iptables(s, rs)
	if err != nil {
		return err
	}
	_, err = rs.conflict(tables)
	return err
}

func conflicts(s system.System) (warnings []string, err error) {
	if system.Exists(s, "/etc/raspap") {
		return nil, &ConflictError{Program: "RaspAP", Fix: "both make access points and change the same settings. Remove RaspAP first"}
	}
	units := []struct{ unit, name, fix string }{
		{"firewalld.service", "firewalld", "it drops the packets of SegAP's networks. Switch it off (sudo systemctl disable --now firewalld) or use ufw"},
		{"systemd-networkd.service", "systemd-networkd", "SegAP needs NetworkManager for the device's own connections. Switch it off (sudo systemctl disable --now systemd-networkd) once NetworkManager runs them"},
		{"hostapd.service", "another access point (hostapd.service)", "switch it off (sudo systemctl disable --now hostapd)"},
	}
	argv := []string{"systemctl", "is-active"}
	for _, u := range units {
		argv = append(argv, u.unit)
	}
	// A line per unit. (The exit code says only that one of them isn't active.)
	out, _ := s.Query(argv...)
	for i, state := range strings.Fields(out) {
		if i < len(units) && state == "active" {
			return nil, &ConflictError{Program: units[i].name, Fix: units[i].fix}
		}
	}
	devs, err := wifiDevs(s)
	if err != nil {
		return nil, err
	}
	for _, d := range devs {
		if d.Type == "AP" && !ownDev(d.Name) {
			return nil, &ConflictError{Program: "the hotspot on " + d.Name,
				Fix: "switch it off (NetworkManager: sudo nmcli device disconnect " + d.Name + ", and no autoconnect in its profile)"}
		}
	}
	return dhcpServers(s)
}

// dhcpServers warns of a program that answers DHCP on every interface, SegAP's networks included.
func dhcpServers(s system.System) ([]string, error) {
	out, err := s.Query("ss", "-H", "-ulnp", "sport = :67")
	if err != nil {
		return nil, err
	}
	var warnings []string
	for _, k := range parseSS(out) {
		if k.host != "0.0.0.0" && k.host != "*" && k.host != "::" {
			continue // on one address or interface
		}
		if k.zone != "" || strings.Contains(cgroup(s, k.pid), "segap") {
			continue
		}
		name := k.program
		if name == "" {
			name = "a program"
		}
		if w := name + " is a DHCP server on every interface of this " + config.DeviceWord + ": limit it to its own interface, or switch its DHCP off"; !contains(warnings, w) {
			warnings = append(warnings, w)
		}
	}
	return warnings, nil
}

func cgroup(s system.System, pid string) string {
	v, _ := readTrim(s, "/proc/"+pid+"/cgroup")
	return v
}
