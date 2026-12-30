package host

import (
	"strings"
	"testing"
)

// Rules that drop the rest without saying so in one plain line.
func TestCoexistHiddenDrops(t *testing.T) {
	for name, tc := range map[string]struct {
		order  []string
		rules  map[string][]string
		chains []string
	}{
		"with a remark": {rules: map[string][]string{
			"INPUT":   {`-m comment --comment "say \"no\" -j ACCEPT" -j DROP`},
			"FORWARD": {"-m comment --comment last -j REJECT --reject-with icmp-port-unreachable"},
		}, chains: []string{"nft INPUT", "nft FORWARD"}},
		"a chain that logs and drops": {order: []string{"LOGGING", "LOGDROP"}, rules: map[string][]string{
			"INPUT":   {"-i lo -j ACCEPT", "-j LOGGING"},
			"LOGGING": {"-m limit --limit 2/min -j LOG", "-g LOGDROP"},
			"LOGDROP": {"-j DROP"},
		}, chains: []string{"nft INPUT"}},
		"a chain that returns first": {order: []string{"MINE"}, rules: map[string][]string{
			"INPUT": {"-j MINE"}, "MINE": {"-j RETURN", "-j DROP"},
		}},
		"a chain with a condition": {order: []string{"MINE"}, rules: map[string][]string{
			"INPUT": {"-j MINE"}, "MINE": {"-i eth0 -j DROP"},
		}},
		"a drop in front of SegAP's": {order: []string{chainIn, "LOGDROP"}, rules: map[string][]string{
			"INPUT": {"-j LOGDROP", "-j " + chainIn}, "LOGDROP": {"-j DROP"},
		}, chains: []string{"nft INPUT"}},
	} {
		b := newBox(t)
		f := newFilter("ACCEPT", "ACCEPT")
		f.order = tc.order
		f.rules = tc.rules
		b.ipt["nft"] = f
		if err := coexist(b); err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if s := let(b, tc.chains...); s != "" {
			t.Errorf("%s: %s", name, s)
		}
	}
	b := newBox(t)
	b.ipt["nft"] = newFilter("ACCEPT", "ACCEPT")
	b.ipt["nft"].rules["OUTPUT"] = []string{"-m comment --comment last -j DROP"}
	if w, err := Coexist(b, bridges); err != nil || len(w) != 1 {
		t.Error("no warning about OUTPUT:", w, err)
	}
}

func TestNftDropsInAnotherChain(t *testing.T) {
	rule := func(chain, expr string) string {
		return `{"rule": {"family": "inet", "table": "mine", "chain": "` + chain + `", "handle": 5, "expr": [` + expr + `]}}, `
	}
	other := `{"chain": {"family": "inet", "table": "mine", "name": "rest", "handle": 2}}, `
	for name, tc := range map[string]struct {
		rules string
		want  bool
	}{
		"it goes on to one that drops": {rule("in", `{"counter": null}, {"jump": {"target": "rest"}}`) + rule("rest", `{"log": null}, {"drop": null}`), true},
		"only for one interface": {rule("in", `{"match": {"op": "==", "left": {"meta": {"key": "iifname"}}, "right": "eth0"}}, {"jump": {"target": "rest"}}`) +
			rule("rest", `{"drop": null}`), false},
		// nft 1.1.3 prints a jump to a chain without a name as text.
		"a statement without JSON": {rule("in", `"jump {\n\t\tip saddr 192.0.2.1 drop\n\t}"`), false},
	} {
		b := newBox(t)
		b.nft = chainJSON("inet", "mine", "in", "input", "accept") + other + tc.rules
		if err := Conflicts(b); (err != nil) != tc.want {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// Without the ping program nothing is known about the gateways, but a route that goes is still noticed.
func TestGuardWithoutPing(t *testing.T) {
	b := homeBox(t)
	b.noPing = true
	c := watch(t, b, GuardWindow)
	if reason, _ := c.run(30); reason != "" {
		t.Fatal(reason)
	}
	b.route(&b.routes4, viaWl, false)
	if reason, _ := c.run(10); !strings.Contains(reason, "wlan0") {
		t.Errorf("%q", reason)
	}
}

func TestGuardAlwaysEnds(t *testing.T) {
	b := homeBox(t)
	c := watch(t, b, GuardWindow)
	b.addrs = []string{"{"} // `ip` can't be read any more
	c.run(119)
	if c.g.Left() == 0 {
		t.Error("closed early")
	}
	if reason, _ := c.run(3); reason != "" || c.g.Left() != 0 {
		t.Error("the change stays open for ever:", reason, c.g.Left())
	}
	// A cable that is pulled and put in all the time.
	b = homeBox(t)
	c = watch(t, b, GuardWindow)
	for i := 0; i < 130; i++ {
		b.Files[sysNet+"/eth0/carrier"] = []byte([]string{"0", "0", "1", "1", "1", "1"}[i%6])
		b.silent["192.0.2.1"] = true
		if reason, _ := c.run(1); reason != "" {
			t.Fatal(reason)
		}
	}
	if c.g.Left() != 0 {
		t.Error("open for ever", c.g.Left())
	}
}

// The adapter was away for a moment (the hub started it anew) and needs its time for a new address.
func TestGuardAdapterBack(t *testing.T) {
	for _, away := range []int{0, 12} {
		b := homeBox(t)
		c := watch(t, b, GuardWindow)
		full := b.addrs[1]
		b.gone("eth0")
		b.routes4, b.routes6 = []string{viaWl}, nil
		if away > 0 {
			b.addrs = []string{lo, b.addrs[2]}
			if reason, _ := c.run(away); reason != "" {
				t.Fatal(reason)
			}
			b.addrs = []string{lo, "", b.addrs[1]}
		}
		b.iface("eth0", 30, "02:00:00:00:00:02")
		b.Files[sysNet+"/eth0/device/uevent"] = nil
		b.Files[sysNet+"/eth0/carrier"] = []byte("1\n")
		b.addrs[1] = addrJSON(30, "eth0", "02:00:00:00:00:02")
		if reason, _ := c.run(12); reason != "" {
			t.Fatalf("away for %d s: no time for a new address: %s", away, reason)
		}
		b.addrs[1] = strings.Replace(full, `"ifindex":2`, `"ifindex":30`, 1)
		b.routes4, b.routes6 = []string{viaEth, viaWl}, []string{via6}
		if reason, _ := c.run(100); reason != "" || c.g.Left() != 0 {
			t.Errorf("away for %d s: %s %v", away, reason, c.g.Left())
		}
	}
}

// At boot there was nothing to guard. A change a minute later must not go by that.
func TestRoutesBeforeTheFirstConnection(t *testing.T) {
	b := homeBox(t)
	addrs, routes4, routes6 := b.addrs, b.routes4, b.routes6
	b.addrs, b.routes4, b.routes6 = []string{lo}, nil, nil
	if r, err := RoutesBefore(b); err != nil || !r.Empty() {
		t.Fatal(r, err)
	}
	b.addrs, b.routes4, b.routes6 = addrs, routes4, routes6
	r, err := RoutesBefore(b)
	if err != nil || r.Empty() {
		t.Error("nothing would be guarded", r, err)
	}
	if kept, ok, _ := LoadRoutes(b); !ok || len(kept.Defaults) != len(r.Defaults) {
		t.Error("not kept", kept)
	}
}

// "98" is the kernel's mix of the system's country and an access point's.
func TestRestoreCountryFromAMix(t *testing.T) {
	b := regBox(t)
	b.country = "98"
	if err := RestoreCountry(b, "98"); err != nil || b.country != "98" || len(b.Calls) != 0 {
		t.Error("nothing was to be done", b.country, err)
	}
	b.Files["/sys/module/cfg80211/parameters/ieee80211_regdom"] = []byte("DE\n")
	b.country = "US"
	if err := RestoreCountry(b, "98"); err != nil || b.country != "DE" {
		t.Error("the system's own country is lost:", b.country, err)
	}
	b.Files["/sys/module/cfg80211/parameters/ieee80211_regdom"] = []byte("00\n")
	b.country = "US"
	if err := RestoreCountry(b, "99"); err != nil || b.country != "00" {
		t.Error(b.country, err)
	}
}

func TestReleaseDamagedRadioFile(t *testing.T) {
	for _, text := range []string{"[device-segap-radio]\nmatch-device=" + ownNames + "mac:" + adapter + "\nmanaged=0\n", ""} {
		b := adapterBox(t)
		b.Files[RadioFile] = []byte(text)
		if err := ReleaseHeld(b); err != nil {
			t.Error(err)
		}
		if _, ok := b.Files[RadioFile]; ok || !b.managed("wlan1") {
			t.Errorf("%q: NetworkManager never gets the radio back", text)
		}
	}
}

func TestNmcliWithoutDBus(t *testing.T) {
	b := adapterBox(t)
	b.noDBus = true
	if err := HoldRadio(b, adapter, true); err != nil || b.Files[RadioFile] == nil {
		t.Error(err)
	}
	if err := ReleaseHeld(b); err != nil || b.Files[RadioFile] != nil {
		t.Error("the radio stays NetworkManager's no more", err)
	}
}

// A change broke the home Wi-Fi and was undone: the connection may take a while to come back, but not forever.
func TestGuardAfterAnUndoneChange(t *testing.T) {
	for _, x := range []struct {
		back int // seconds until it is back
		lost bool
	}{{30, false}, {1000, true}} {
		b := homeBox(t)
		c := watch(t, b, GuardWindow)
		before, err := ReadRoutes(b)
		if err != nil {
			t.Fatal(err)
		}
		b.route(&b.routes4, viaWl, false)
		c.g.OpenAfterUndo(before, GuardWindow)
		reason, _ := c.run(min(x.back, 44))
		if reason != "" {
			t.Errorf("too early: %s", reason)
		}
		b.route(&b.routes4, viaWl, !x.lost)
		if reason, _ = c.run(30); (reason != "") != x.lost {
			t.Errorf("back after %d seconds: %q", x.back, reason)
		}
	}
}
