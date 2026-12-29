package host

import (
	"errors"
	"strings"
	"testing"
)

var bridges = []string{"br-sg-g1", "sg1"}

func ufwBox(t *testing.T) *box {
	b := newBox(t)
	f := newFilter("DROP", "DROP")
	f.order = []string{"ufw-before-input", "ufw-before-forward"}
	f.rules["INPUT"] = []string{"-j ufw-before-input"}
	f.rules["FORWARD"] = []string{"-j ufw-before-forward"}
	f.rules["ufw-before-input"] = []string{"-i lo -j ACCEPT"}
	b.ipt["nft"] = f
	return b
}

func dockerBox(t *testing.T) *box {
	b := newBox(t)
	f := newFilter("ACCEPT", "DROP")
	f.order = []string{"DOCKER-USER", "DOCKER-FORWARD"}
	f.rules["FORWARD"] = []string{"-j DOCKER-USER", "-j DOCKER-FORWARD"}
	b.ipt["nft"] = f
	return b
}

// both: ufw through the nft variant, a script of the user's through the legacy one.
func bothBox(t *testing.T) *box {
	b := ufwBox(t)
	f := newFilter("ACCEPT", "ACCEPT")
	f.rules["INPUT"] = []string{"-i eth0 -p tcp -m tcp --dport 22 -j ACCEPT", "-j REJECT --reject-with icmp-host-prohibited"}
	b.ipt["legacy"] = f
	b.Files["/proc/net/ip_tables_names"] = []byte("nat\nfilter\n")
	return b
}

func coexist(b *box) error { _, err := Coexist(b, bridges); return err }

func off(b *box) error { return CoexistOff(b) }

// let: each table's INPUT/FORWARD that drops has SegAP's jump first, and the chain accepts only marked packets.
func let(b *box, chains ...string) string {
	for v, f := range b.ipt {
		for _, h := range hooks {
			need := contains(chains, v+" "+h.hook)
			first := len(f.rules[h.hook]) > 0 && f.rules[h.hook][0] == "-j "+h.chain
			if first != need {
				return v + " " + h.hook + ": " + strings.Join(f.rules[h.hook], " / ")
			}
			for _, r := range f.rules[h.chain] {
				if !strings.HasSuffix(r, " -m mark --mark 0x1000000/0x1000000 -j ACCEPT") {
					return "it accepts more than marked packets: " + r
				}
			}
			if need != contains(f.order, h.chain) {
				return v + ": chain " + h.chain
			}
		}
	}
	return ""
}

func TestCoexistFailsAnywhere(t *testing.T) {
	everyFailure(t, ufwBox, coexist, func(b *box) string { return let(b, "nft INPUT", "nft FORWARD") }, off)
	everyFailure(t, dockerBox, coexist, func(b *box) string { return let(b, "nft FORWARD") }, off)
	everyFailure(t, bothBox, coexist, func(b *box) string { return let(b, "nft INPUT", "nft FORWARD", "legacy INPUT") }, off)
	everyFailure(t, newBox, coexist, func(b *box) string { return let(b) }, off)
}

func TestCoexistOffFailsAnywhere(t *testing.T) {
	for n := 1; ; n++ {
		b := bothBox(t)
		before := b.all()
		if err := coexist(b); err != nil {
			t.Fatal(err)
		}
		b.arm(n, n%2 == 0)
		_ = off(b)
		reached := b.calls >= n
		b.arm(0, false)
		if err := off(b); err != nil {
			t.Fatal(b.broke, err)
		}
		same(t, b.broke, b.all(), before)
		if !reached {
			break
		}
	}
}

func TestCoexistAgain(t *testing.T) {
	b := ufwBox(t)
	check := func(what string, devs []string, chains ...string) {
		t.Helper()
		if _, err := Coexist(b, devs); err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		if s := let(b, chains...); s != "" {
			t.Fatalf("%s: %s", what, s)
		}
	}
	check("first", bridges, "nft INPUT", "nft FORWARD")
	calls := len(b.Calls)
	f := b.ipt["nft"]
	state := f.String()
	check("again", bridges, "nft INPUT", "nft FORWARD")
	if len(b.Calls) != calls || f.String() != state {
		t.Error("a second look changed something")
	}
	// Another network.
	check("more", append([]string{"br-sg-g2"}, bridges...), "nft INPUT", "nft FORWARD")
	if n := len(f.rules[chainFwd]); n != 6 {
		t.Errorf("%d rules for 3 interfaces", n)
	}
	// fail2ban went in front: it stays there.
	f.rules["INPUT"] = append([]string{"-p tcp -m multiport --dports 22 -j f2b-sshd"}, f.rules["INPUT"]...)
	if _, err := Coexist(b, bridges); err != nil || !strings.Contains(f.rules["INPUT"][0], "f2b") {
		t.Error("fail2ban's rule was moved", err)
	}
	f.rules["INPUT"] = f.rules["INPUT"][1:]
	// Docker started later and went in front.
	f.rules["FORWARD"] = append([]string{"-j DOCKER-USER"}, f.rules["FORWARD"]...)
	check("docker in front", bridges, "nft INPUT", "nft FORWARD")
	if strings.Count(strings.Join(f.rules["FORWARD"], "\n"), chainFwd) != 1 {
		t.Error("two jumps")
	}
	// ufw reload with flushed chains.
	f.rules["INPUT"], f.rules["FORWARD"] = []string{"-j ufw-before-input"}, []string{"-j ufw-before-forward"}
	check("flushed", bridges, "nft INPUT", "nft FORWARD")
	// ufw switched off: nothing needs the chains any more.
	f.policy["INPUT"], f.policy["FORWARD"] = "ACCEPT", "ACCEPT"
	f.rules["INPUT"], f.rules["FORWARD"] = []string{"-j " + chainIn}, []string{"-j " + chainFwd}
	check("ufw off", bridges)
	if len(f.rules["INPUT"]) != 0 {
		t.Error("the jump is still there")
	}
}

func TestCoexistNoIptables(t *testing.T) {
	b := newBox(t)
	b.Files["/proc/net/ip_tables_names"] = []byte("\n")
	if w, err := Coexist(b, bridges); err != nil || len(w) != 0 || len(b.Calls) != 0 {
		t.Errorf("%v %v %v", w, err, b.Calls)
	}
	if _, err := Coexist(b, []string{"br-sg;reboot"}); err == nil {
		t.Error("a bad name")
	}
}

func chainJSON(family, table, name, hook, policy string) string {
	return `{"chain": {"family": "` + family + `", "table": "` + table + `", "name": "` + name + `", "handle": 1, "type": "filter", "hook": "` + hook +
		`", "prio": 0, "policy": "` + policy + `"}}, `
}

func TestConflicts(t *testing.T) {
	for name, tc := range map[string]struct {
		set  func(*box)
		want string // in the error; "": none
	}{
		"nothing":   {func(b *box) {}, ""},
		"firewalld": {func(b *box) { b.active = "active\ninactive\ninactive\n" }, "firewalld"},
		"networkd":  {func(b *box) { b.active = "inactive\nactive\ninactive\nactive\n" }, "NetworkManager and systemd-networkd at the same time"},
		"hostapd":   {func(b *box) { b.active = "inactive\ninactive\nactive\n" }, "hostapd.service"},
		"hostapd@": {func(b *box) {
			b.active = "inactive\ninactive\ninactive\nactive\ninactive\nactive\n"
			b.hostapds = "hostapd@wlan7.service loaded active running Access point for wlan7\n"
		}, "another access point (hostapd@wlan7.service): switch it off (sudo systemctl disable --now hostapd@wlan7.service)"},
		"hostapd@, but it doesn't run": {func(b *box) { b.active = "inactive\ninactive\ninactive\nactive\nfailed\n" }, ""},
		"raspap":                       {func(b *box) { b.Files["/etc/raspap/raspap.php"] = nil }, "RaspAP"},
		"hotspot":                      {func(b *box) { b.iwDev = "phy#0\n\tInterface wlan0\n\t\tifindex 3\n\t\ttype AP\n" }, "wlan0"},
		"its own access point": {func(b *box) {
			b.iwDev = "phy#0\n\tInterface segap-5g\n\t\ttype AP\n\tInterface wlan0\n\t\ttype managed\n"
		}, ""},
		"own rules, input":   {func(b *box) { b.nft = chainJSON("inet", "filter", "input", "input", "drop") }, "table inet filter"},
		"own rules, forward": {func(b *box) { b.nft = chainJSON("ip", "mine", "fwd", "forward", "drop") }, "chain fwd"},
		"a last drop": {func(b *box) {
			b.nft = chainJSON("inet", "filter", "input", "input", "accept") +
				`{"rule": {"family": "inet", "table": "filter", "chain": "input", "handle": 5, "expr": [{"counter": {"packets": 0, "bytes": 0}}, {"drop": null}]}}, `
		}, "table inet filter"},
		"a drop with a condition": {func(b *box) {
			b.nft = chainJSON("inet", "filter", "input", "input", "accept") +
				`{"rule": {"family": "inet", "table": "filter", "chain": "input", "handle": 5, "expr": [{"match": {"op": "==", "left": {"meta": {"key": "iifname"}}, "right": "eth0"}}, {"drop": null}]}}, `
		}, ""},
		"IPv6 only": {func(b *box) { b.nft = chainJSON("ip6", "filter", "INPUT", "input", "drop") }, ""},
		"SegAP's":   {func(b *box) { b.nft = chainJSON("inet", "sgfw", "input", "input", "drop") }, ""},
	} {
		b := newBox(t)
		tc.set(b)
		before := b.all()
		for _, err := range []error{Conflicts(b), coexist(b)} {
			var c *ConflictError
			if tc.want == "" {
				if err != nil {
					t.Errorf("%s: %v", name, err)
				}
			} else if !errors.As(err, &c) || !strings.Contains(err.Error(), tc.want) {
				t.Errorf("%s: %v", name, err)
			}
		}
		same(t, name, b.all(), before)
	}
}

func TestCoexistWarnings(t *testing.T) {
	b := ufwBox(t)
	b.ipt["nft"].policy["OUTPUT"] = "DROP"
	b.ssu = `UNCONN 0 0 0.0.0.0:67 0.0.0.0:* users:(("pihole-FTL",pid=500,fd=4))
UNCONN 0 0 0.0.0.0%virbr0:67 0.0.0.0:* users:(("dnsmasq",pid=501,fd=3))
UNCONN 0 0 0.0.0.0:67 0.0.0.0:* users:(("dnsmasq",pid=502,fd=3))
`
	b.Files["/proc/502/cgroup"] = []byte("0::/system.slice/system-segap\\x2ddnsmasq.slice/segap-dnsmasq@dhcp.service\n")
	w, err := Coexist(b, bridges)
	if err != nil || len(w) != 2 || !strings.Contains(w[0], "pihole-FTL") || !strings.Contains(w[1], "DHCP answers") {
		t.Errorf("%q %v", w, err)
	}
}

// ss names another user's program only to those who may look at it. SegAP's own DHCP server is known by its pid file then.
func TestAnUnnamedDHCPServer(t *testing.T) {
	const unnamed = "UNCONN 0 0 0.0.0.0:67 0.0.0.0:*\n"
	const named = `UNCONN 0 0 0.0.0.0:67 0.0.0.0:* users:(("dnsmasq",pid=502,fd=3))` + "\n"
	const onBridge = "UNCONN 0 0 0.0.0.0%br-sg-g1:67 0.0.0.0:*\n"
	const cgroup = "0::/system.slice/system-segap\\x2ddnsmasq.slice/segap-dnsmasq@dhcp.service\n"
	for _, c := range []struct{ name, ss, pid, comm, want string }{
		{"SegAP's own", unnamed, "502\n", "dnsmasq\n", ""},
		{"SegAP's own and another one", unnamed + unnamed, "502\n", "dnsmasq\n", "a program is a DHCP server"},
		{"SegAP's own is named, the other one isn't", unnamed + named, "502\n", "dnsmasq\n", "a program is a DHCP server"},
		{"SegAP's own on its only bridge, and another one", onBridge + unnamed, "502\n", "dnsmasq\n", "a program is a DHCP server"},
		{"the other way round", unnamed + onBridge, "502\n", "dnsmasq\n", "a program is a DHCP server"},
		{"SegAP's own on its only bridge", onBridge, "502\n", "dnsmasq\n", ""},
		{"SegAP's own and a DHCP server on a bridge of somebody else", unnamed + strings.Replace(onBridge, "br-sg-g1", "br-x", 1), "502\n", "dnsmasq\n", ""},
		{"SegAP has none", unnamed, "", "", "a program is a DHCP server"},
		{"SegAP's ended", unnamed, "502\n", "", "a program is a DHCP server"},
		{"its number is another program's now", unnamed, "502\n", "bash\n", "a program is a DHCP server"},
		{"a broken file", unnamed, "../502\n", "dnsmasq\n", "a program is a DHCP server"},
		{"a named one of somebody else", strings.Replace(named, "502", "77", 1), "502\n", "dnsmasq\n", "dnsmasq is a DHCP server"},
	} {
		b := newBox(t)
		b.ssu = c.ss
		b.Files["/proc/502/cgroup"] = []byte(cgroup)
		if c.pid != "" {
			b.Files[dhcpPid] = []byte(c.pid)
		}
		if c.comm != "" {
			b.Files["/proc/502/comm"] = []byte(c.comm)
		}
		w := strings.Join(dhcpServers(b), "\n")
		if c.want == "" && w != "" || !strings.HasPrefix(w, c.want) || strings.Contains(w, "\n") {
			t.Errorf("%s: %q", c.name, w)
		}
	}
}
