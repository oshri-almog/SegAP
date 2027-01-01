package apply

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// mt1300 is the GL-MT1300 as segapd sees it: radio1 carries the router's Wi-Fi uplink.
func mt1300(t *testing.T) *render.SysInfo {
	t.Helper()
	si, err := render.LoadSysInfo(filepath.Join("..", "..", "testdata", "golden", "one-group-2g", "sysinfo.json"))
	if err != nil {
		t.Fatal(err)
	}
	return si
}

// freeRadios: no Wi-Fi uplink, SegAP is the only user of both radios.
func freeRadios(t *testing.T) *render.SysInfo {
	t.Helper()
	si, err := render.LoadSysInfo(filepath.Join("..", "..", "testdata", "golden", "see-each-other", "sysinfo.json"))
	if err != nil {
		t.Fatal(err)
	}
	return si
}

type groupSpec struct {
	id, name, third string
	extra           string
}

func cfgJSON(top string, groups ...groupSpec) string {
	var gs []string
	for _, g := range groups {
		gs = append(gs, `{"id":"`+g.id+`","name":"`+g.name+`","password":"password-`+g.id+`","gateway":"192.168.`+g.third+`.1",`+
			`"prefix":24,"dhcpStart":"192.168.`+g.third+`.100","dhcpEnd":"192.168.`+g.third+`.200","dns1":"1.1.1.1","dns2":"8.8.8.8"`+g.extra+`}`)
	}
	if top != "" {
		top += ","
	}
	return `{` + top + `"ssid":"SegAP","channel":6,"bssid":"02:00:00:00:00:01","groups":[` + strings.Join(gs, ",") + `]}`
}

func two(top string) string {
	return cfgJSON(top, groupSpec{"g1", "Home", "10", ""}, groupSpec{"g2", "Guest", "20", `,"devicesSeeEachOther":false`})
}

func parse(t *testing.T, js string) *config.Config {
	t.Helper()
	c, err := config.Parse([]byte(js))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func planFor(t *testing.T, js string, si *render.SysInfo) *render.Plan {
	t.Helper()
	c := parse(t, js)
	p := render.Render(c, si)
	if probs := append(config.Validate(c), p.Problems...); len(probs) > 0 {
		t.Fatalf("problems: %v", probs)
	}
	return p
}

func router(t *testing.T, si *render.SysInfo) (*system.Fake, *Engine) {
	t.Helper()
	f := system.NewFake()
	f.SeedFromSysInfo(si)
	e := NewEngine(f, DefaultPaths(), t.Logf)
	e.SetApplied(&render.Plan{})
	return f, e
}

func mustApply(t *testing.T, e *Engine, p *render.Plan) *Report {
	t.Helper()
	rep, err := e.Apply(p)
	if err != nil {
		t.Fatal(err)
	}
	return rep
}

func uciValue(f *system.Fake, cfg, sec, opt string) string {
	for _, s := range f.UCI.Sections(cfg) {
		if s.Name == sec {
			return s.Get(opt)
		}
	}
	return ""
}

func ownCount(f *system.Fake, cfg string) int {
	n := 0
	for _, s := range f.UCI.Sections(cfg) {
		if strings.HasPrefix(s.Name, "segap_") {
			n++
		}
	}
	return n
}

// ops are the recorded calls without segapd's own bookkeeping (state and port map in /tmp/segap).
func ops(f *system.Fake) []string {
	var out []string
	for _, c := range f.Calls {
		if strings.HasPrefix(c, "cat > /tmp/segap/state.json") || strings.HasPrefix(c, "cat > /tmp/segap/ports.json") {
			continue
		}
		out = append(out, c)
	}
	return out
}

func calls(f *system.Fake) string { return strings.Join(ops(f), "\n") }

func index(f *system.Fake, prefix string) int {
	for i, c := range f.Calls {
		if strings.HasPrefix(c, prefix) {
			return i
		}
	}
	return -1
}

func TestFirstApply(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	rep := mustApply(t, e, planFor(t, two(""), si))
	for _, want := range []string{
		"ip link add name br-sg-g1 address 02:5e:", "ip link add name br-sg-g2 address 02:5e:", "echo 0 > /proc/sys/net/ipv4/conf/br-sg-g1/send_redirects",
		"echo 1 > /proc/sys/net/ipv6/conf/br-sg-g1/disable_ipv6", "ip addr replace 192.168.10.1/24 dev br-sg-g1",
		"cat > /tmp/dnsmasq.d/segap.conf", "/etc/init.d/dnsmasq restart", "fw4 reload", "nft -f /tmp/segap/segap.nft",
		"wifi reload radio0", "cat > /etc/segap/radio-orig.json",
	} {
		if !f.HasCall(want) {
			t.Errorf("missing %q in\n%s", want, calls(f))
		}
	}
	for _, never := range []string{"wifi reload radio1", "ifup", "ifdown", "/etc/init.d/network", "ubus call network reload", "uci batch", "uci commit"} {
		if f.HasCall(never) {
			t.Errorf("forbidden or unexpected %q", never)
		}
	}
	if !rep.Changed || !rep.FirewallReloaded || !rep.DnsmasqRestarted || strings.Join(rep.ReloadedRadios, ",") != "radio0" {
		t.Fatalf("%+v", rep)
	}
	if uciValue(f, "wireless", "segap_ap_2g", "ssid") != "SegAP" || uciValue(f, "wireless", "radio0", "channel") != "6" ||
		uciValue(f, "wireless", "radio0", "htmode") != "HT20" || ownCount(f, "firewall") != 10 {
		t.Fatalf("UCI:\n%s", f.UCI.Show("wireless"))
	}
	// The firewall is in place before the Wi-Fi comes up; the bridges before both.
	if !(index(f, "ip link add name br-sg-g1") < index(f, "fw4 reload") && index(f, "fw4 reload") < index(f, "wifi reload radio0")) {
		t.Fatalf("order:\n%s", calls(f))
	}
	// hotplug's port map is written before the Wi-Fi reload.
	if index(f, "cat > /tmp/segap/ports.json") > index(f, "wifi reload radio0") {
		t.Fatal("ports map written after the reload")
	}
}

func TestNoopReapplyMakesNoCalls(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, two(""), si))
	f.Reset()
	rep := mustApply(t, e, planFor(t, two(""), si))
	if len(f.Calls) != 0 || rep.Changed {
		t.Fatalf("no-op apply made calls:\n%s", calls(f))
	}
	// Also from the state file, as after a daemon restart.
	e2 := NewEngine(f, DefaultPaths(), t.Logf)
	if e2.Applied() == nil {
		t.Fatal("state not loaded")
	}
	mustApply(t, e2, planFor(t, two(""), si))
	if len(f.Calls) != 0 {
		t.Fatalf("calls after a daemon restart:\n%s", calls(f))
	}
}

func TestDhcpChangeOnlyRestartsDnsmasq(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, two(""), si))
	f.Reset()
	changed := strings.Replace(two(""), `"dhcpEnd":"192.168.20.200"`, `"dhcpEnd":"192.168.20.150"`, 1)
	rep := mustApply(t, e, planFor(t, changed, si))
	o := ops(f)
	if len(o) != 2 || !strings.HasPrefix(o[0], "cat > /tmp/dnsmasq.d/segap.conf") || o[1] != "/etc/init.d/dnsmasq restart" {
		t.Fatalf("calls:\n%s", calls(f))
	}
	if !strings.Contains(o[0], "dhcp-range=set:sg-g2,192.168.20.100,192.168.20.150,") || rep.FirewallReloaded || len(rep.ReloadedRadios) > 0 {
		t.Fatal(o[0])
	}
}

func TestWifiChangesReloadOnlyTheirRadio(t *testing.T) {
	// SSID change on a 2.4 GHz-only config: radio0 only.
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, two(""), si))
	f.Reset()
	rep := mustApply(t, e, planFor(t, strings.Replace(two(""), `"ssid":"SegAP"`, `"ssid":"Other"`, 1), si))
	if strings.Join(rep.ReloadedRadios, ",") != "radio0" || f.HasCall("wifi reload radio1") || f.HasCall("fw4") || f.HasCall("/etc/init.d/dnsmasq") || f.HasCall("nft") {
		t.Fatalf("%+v\n%s", rep, calls(f))
	}
	if uciValue(f, "wireless", "segap_ap_2g", "ssid") != "Other" {
		t.Fatal("ssid not written")
	}

	// Both bands, both radios free: a 2.4 GHz channel change reloads radio0, a 5 GHz one radio1.
	si = freeRadios(t)
	both := two(`"bands":["2g","5g"]`)
	f, e = router(t, si)
	mustApply(t, e, planFor(t, both, si))
	f.Reset()
	rep = mustApply(t, e, planFor(t, strings.Replace(both, `"channel":6`, `"channel":11`, 1), si))
	if strings.Join(rep.ReloadedRadios, ",") != "radio0" {
		t.Fatalf("%+v\n%s", rep, calls(f))
	}
	f.Reset()
	rep = mustApply(t, e, planFor(t, strings.Replace(both, `"channel":6`, `"channel":11,"channel5":149`, 1), si))
	if strings.Join(rep.ReloadedRadios, ",") != "radio1" || uciValue(f, "wireless", "radio1", "channel") != "149" {
		t.Fatalf("%+v\n%s", rep, calls(f))
	}

	// radio1 carries the Wi-Fi uplink: its channel isn't SegAP's to set, so a 5 GHz channel change does nothing.
	si = mt1300(t)
	f, e = router(t, si)
	mustApply(t, e, planFor(t, both, si))
	f.Reset()
	rep = mustApply(t, e, planFor(t, strings.Replace(both, `"channel":6`, `"channel":6,"channel5":149`, 1), si))
	if rep.Changed || len(ops(f)) != 0 {
		t.Fatalf("%+v\n%s", rep, calls(f))
	}
	if uciValue(f, "wireless", "radio1", "channel") != "44" {
		t.Fatal("the uplink radio's channel was changed")
	}
	// A change that does touch it warns about the uplink.
	rep = mustApply(t, e, planFor(t, strings.Replace(both, `"ssid":"SegAP"`, `"ssid":"Other"`, 1), si))
	if len(rep.Warnings) != 1 || !strings.Contains(rep.Warnings[0], "radio1") {
		t.Fatalf("%+v", rep)
	}
}

func addDev(f *system.Fake, name string) {
	f.Dirs["/sys/class/net"] = append(f.Dirs["/sys/class/net"], name)
}

func TestSeeEachOtherTogglesPortSettings(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, two(""), si))
	// A device joined Guest: hostapd made the VLAN port and hotplug attached it.
	addDev(f, "segap-2g-v2")
	if filter, err := AttachPort(f, render.Port{Name: "segap-2g-v2", Bridge: "br-sg-g2", Isolated: true, DropLocal: true}); err != nil || filter != nil {
		t.Fatal(filter, err)
	}
	f.Reset()
	rep := mustApply(t, e, planFor(t, strings.Replace(two(""), `"devicesSeeEachOther":false`, `"devicesSeeEachOther":true`, 1), si))
	want := []string{
		"tc filter del dev segap-2g-v2 egress",
		"ip link set dev segap-2g-v2 master br-sg-g2",
		"echo 0 > /sys/class/net/segap-2g-v2/brport/hairpin_mode",
		"echo 0 > /sys/class/net/segap-2g-v2/brport/isolated",
		"echo 1 > /proc/sys/net/ipv6/conf/segap-2g-v2/disable_ipv6",
		"ip link set dev segap-2g-v2 up",
	}
	if calls(f) != strings.Join(want, "\n") || len(rep.ReloadedRadios) > 0 {
		t.Fatalf("calls:\n%s", calls(f))
	}
}

func TestDeletedGroupDetachesMovedPortsBeforeReload(t *testing.T) {
	si := mt1300(t)
	three := cfgJSON("", groupSpec{"g1", "A", "10", ""}, groupSpec{"g2", "B", "20", ""}, groupSpec{"g3", "C", "30", ""})
	f, e := router(t, si)
	mustApply(t, e, planFor(t, three, si))
	addDev(f, "segap-2g-v2")
	addDev(f, "segap-2g-v3")
	f.Reset()
	// B is deleted: C becomes VLAN 2, so segap-2g-v2 now belongs to C.
	mustApply(t, e, planFor(t, cfgJSON("", groupSpec{"g1", "A", "10", ""}, groupSpec{"g3", "C", "30", ""}), si))
	d2, d3, reload := index(f, "ip link set dev segap-2g-v2 nomaster"), index(f, "ip link set dev segap-2g-v3 nomaster"), index(f, "wifi reload radio0")
	if d2 < 0 || d3 < 0 || reload < 0 || d2 > reload || d3 > reload {
		t.Fatalf("calls:\n%s", calls(f))
	}
	// Not attached to C's bridge now: hostapd re-creates it for C's devices and hotplug attaches that one.
	if f.HasCall("ip link set dev segap-2g-v2 master") {
		t.Fatal("old port attached to the new bridge")
	}
	if del := index(f, "ip link del br-sg-g2"); del < reload {
		t.Fatal("bridge removed before the Wi-Fi reload")
	}
	var ports []render.Port
	_ = json.Unmarshal(f.Files["/tmp/segap/ports.json"], &ports)
	if len(ports) != 2 || ports[1].Name != "segap-2g-v2" || ports[1].Bridge != "br-sg-g3" {
		t.Fatalf("%+v", ports)
	}
	if index(f, "cat > /tmp/segap/ports.json") > reload {
		t.Fatal("ports map written after the reload")
	}
}

func setIface(si *render.SysInfo, ifc render.Iface) {
	for i := range si.Interfaces {
		if si.Interfaces[i].Name == ifc.Name {
			si.Interfaces[i] = ifc
		}
	}
}

func TestUplinkChangesTouchOnlyRoutes(t *testing.T) {
	si := mt1300(t)
	pinned := cfgJSON("", groupSpec{"g1", "Wired", "10", `,"uplink":"wan"`}, groupSpec{"g2", "Strict", "20", `,"uplink":"wwan","uplinkStrict":true`})
	f, e := router(t, si)
	mustApply(t, e, planFor(t, pinned, si))
	for _, want := range []string{
		"ip rule add pref 941 iif br-sg-g1 lookup main suppress_prefixlength 0", "ip rule add pref 961 iif br-sg-g1 lookup 61101",
		"ip route replace default via 192.168.112.1 dev wan table 61101", "ip route replace default via 192.168.8.1 dev wlan-sta0 table 61102",
	} {
		if !f.HasCall(want) {
			t.Fatalf("missing %q:\n%s", want, calls(f))
		}
	}
	// wan goes down (not strict): its table empties, the group falls back to the router's own routing.
	f.Reset()
	setIface(si, render.Iface{Name: "wan"})
	mustApply(t, e, planFor(t, pinned, si))
	if calls(f) != "ip route flush table 61101" {
		t.Fatalf("calls:\n%s", calls(f))
	}
	// wwan goes down (strict): no internet.
	f.Reset()
	setIface(si, render.Iface{Name: "wwan"})
	mustApply(t, e, planFor(t, pinned, si))
	if calls(f) != "ip route replace unreachable default table 61102" {
		t.Fatalf("calls:\n%s", calls(f))
	}
	// wan is back with another gateway.
	f.Reset()
	setIface(si, render.Iface{Name: "wan", Up: true, Device: "wan", Gateway: "192.168.112.254", Default: true, Addrs: []string{"192.168.112.101/24"}})
	mustApply(t, e, planFor(t, pinned, si))
	if calls(f) != "ip route replace default via 192.168.112.254 dev wan table 61101" {
		t.Fatalf("calls:\n%s", calls(f))
	}
	// Unpinned: rules go, table flushed.
	f.Reset()
	mustApply(t, e, planFor(t, two(""), si))
	for _, want := range []string{"ip rule del pref 941 iif br-sg-g1", "ip rule del pref 961 iif br-sg-g1", "ip route flush table 61101", "ip route flush table 61102"} {
		if !f.HasCall(want) {
			t.Fatalf("missing %q:\n%s", want, calls(f))
		}
	}
}

func TestStopRemovesEverything(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	before := map[string]string{"wireless": f.UCI.Show("wireless"), "firewall": f.UCI.Show("firewall")}
	mustApply(t, e, planFor(t, cfgJSON("", groupSpec{"g1", "Home", "10", `,"uplink":"wan"`}, groupSpec{"g2", "Guest", "20", ""}), si))
	f.Queries["ip -4 rule show"] = "0:\tfrom all lookup local\n0:\tfrom all to 192.168.8.0/24 lookup main\n" +
		"891:\tfrom all to 192.168.10.0/24 lookup main\n892:\tfrom all to 192.168.20.0/24 lookup main\n" +
		"941:\tfrom all iif br-sg-g1 lookup main suppress_prefixlength 0\n" +
		"961:\tfrom all iif br-sg-g1 lookup 61101\n1001:\tfrom all iif wan lookup 1\n1370:\tfrom all lookup 52\n"
	f.Queries["ip -4 route show table all"] = "default via 192.168.112.1 dev wan table 61101\ndefault via 192.168.112.1 dev wan table 1\n"
	f.Queries["nft list tables"] = "table inet fw4\ntable inet segap\n"
	f.Reset()
	if err := e.Stop(); err != nil {
		t.Fatal(err)
	}
	for cfg, show := range before {
		if f.UCI.Show(cfg) != show {
			t.Errorf("%s not as before:\n%s\nwas:\n%s", cfg, f.UCI.Show(cfg), show)
		}
	}
	for _, want := range []string{
		"wifi reload radio0", "ip link del br-sg-g1", "ip link del br-sg-g2", "ip rule del pref 941 iif br-sg-g1 lookup main suppress_prefixlength 0",
		"ip rule del pref 961 iif br-sg-g1 lookup 61101", "ip route flush table 61101", "rm -f /tmp/dnsmasq.d/segap.conf",
		"/etc/init.d/dnsmasq restart", "fw4 reload", "nft delete table inet segap", "rm -f /etc/segap/radio-orig.json",
		"ip rule del pref 891 to 192.168.10.0/24 lookup main", "ip rule del pref 892 to 192.168.20.0/24 lookup main",
	} {
		if !f.HasCall(want) {
			t.Errorf("missing %q:\n%s", want, calls(f))
		}
	}
	for _, never := range []string{"ip rule del pref 0 ", "ip rule del pref 1001", "ip rule del pref 1370", "ip route flush table 1\n", "wifi reload radio1"} {
		if f.HasCall(never) {
			t.Errorf("touched what isn't SegAP's: %q", never)
		}
	}
	for _, d := range f.Dirs["/sys/class/net"] {
		if strings.HasPrefix(d, "br-sg") {
			t.Errorf("bridge %s left", d)
		}
	}
	for p := range f.Files {
		if strings.HasPrefix(p, "/tmp/segap/") || strings.HasPrefix(p, "/tmp/dnsmasq.d/") || p == "/etc/segap/radio-orig.json" {
			t.Errorf("file %s left", p)
		}
	}
	// Stopping again finds nothing to do.
	delete(f.Queries, "ip -4 rule show")
	f.Queries["ip -4 route show table all"] = ""
	f.Queries["nft list tables"] = "table inet fw4\n"
	f.Reset()
	if err := e.Stop(); err != nil || len(f.Calls) != 0 {
		t.Fatalf("%v\n%s", err, calls(f))
	}
}

func TestRebootReconcilesFromTheRouter(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	p := planFor(t, two(""), si)
	mustApply(t, e, p)
	// Reboot: /tmp and the bridges are gone; UCI and /etc/segap stay.
	for path := range f.Files {
		if strings.HasPrefix(path, "/tmp/") {
			delete(f.Files, path)
		}
	}
	f.Dirs = map[string][]string{}
	f.Reset()
	e = NewEngine(f, DefaultPaths(), t.Logf)
	if e.Applied() != nil {
		t.Fatal("state survived the reboot")
	}
	mustApply(t, e, planFor(t, two(""), si))
	for _, want := range []string{"ip link add name br-sg-g1 address", "cat > /tmp/dnsmasq.d/segap.conf", "/etc/init.d/dnsmasq restart", "nft -f"} {
		if !f.HasCall(want) {
			t.Errorf("missing %q:\n%s", want, calls(f))
		}
	}
	// netifd and fw4 brought SegAP's committed sections up at boot: no reloads.
	if f.HasCall("wifi reload") || f.HasCall("fw4 reload") || f.HasCall("uci") {
		t.Fatalf("needless reload after reboot:\n%s", calls(f))
	}
}

func TestFailedApplyForcesReloadsNextTime(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	f.Fail["fw4 reload"] = system.ErrFake
	if _, err := e.Apply(planFor(t, two(""), si)); err == nil {
		t.Fatal("no error")
	}
	if e.Applied() != nil || f.Files["/tmp/segap/state.json"] != nil || f.Files["/tmp/segap/dirty"] == nil {
		t.Fatal("state after a failure")
	}
	delete(f.Fail, "fw4 reload")
	f.Reset()
	mustApply(t, e, planFor(t, two(""), si))
	// UCI was committed before fw4 reload failed: it matches, but the reloads still happen.
	if !f.HasCall("fw4 reload") || !f.HasCall("wifi reload radio0") || f.Files["/tmp/segap/dirty"] != nil {
		t.Fatalf("calls:\n%s", calls(f))
	}
}

// ends is a router on which segapd ends right after it took away the mark of an unfinished apply.
type ends struct {
	*system.Fake
	next *Engine // the segapd after that, as it finds things
}

func (f *ends) Remove(path string) error {
	err := f.Fake.Remove(path)
	if path == DefaultPaths().DirtyFile && f.next == nil {
		f.next = NewEngine(f.Fake, DefaultPaths(), func(string, ...any) {})
	}
	return err
}

func TestTheMarkGoesAfterTheState(t *testing.T) {
	si := mt1300(t)
	f, first := router(t, si)
	mustApply(t, first, planFor(t, cfgJSON("", groupSpec{"g1", "Home", "10", ""}), si))
	f.Files["/tmp/segap/dirty"] = []byte("1\n")
	r := &ends{Fake: f}
	e := NewEngine(r, DefaultPaths(), t.Logf)
	mustApply(t, e, planFor(t, two(""), si))
	if r.next == nil {
		t.Fatal("the mark stayed")
	}
	if p := r.next.Applied(); p == nil || len(p.Bridges) != 2 {
		t.Fatalf("the next segapd takes an older plan for what runs: %+v", p)
	}
}

func TestLeasesFeedTheAntiSpoofSets(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	fixed := strings.Replace(two(""), `"groups":`, `"staticLeases":[{"mac":"AA:BB:CC:00:00:01","groupId":"g1","ip":"192.168.10.5"}],"groups":`, 1)
	f.Files["/tmp/dhcp.leases"] = []byte("1 02:00:00:00:00:0a 192.168.10.137 phone *\n1 02:00:00:00:00:0b 192.168.81.130 lan-host *\n")
	mustApply(t, e, planFor(t, fixed, si))
	nft := string(f.Files["/tmp/segap/segap.nft"])
	if !strings.Contains(nft, "elements = { aa:bb:cc:00:00:01 . 192.168.10.5 }") ||
		!strings.Contains(nft, "add element inet segap ok_g1 { 02:00:00:00:00:0a . 192.168.10.137 }") ||
		strings.Contains(nft, "192.168.81.130") {
		t.Fatalf("nft file:\n%s", nft)
	}
	f.Reset()
	if err := e.SyncLeases(false); err != nil || len(f.Calls) != 0 {
		t.Fatalf("unchanged leases: %v %s", err, calls(f))
	}
	f.Files["/tmp/dhcp.leases"] = []byte("1 02:00:00:00:00:0a 192.168.10.137 phone *\n1 02:00:00:00:00:0c 192.168.20.140 guest *\n")
	if err := e.SyncLeases(false); err != nil {
		t.Fatal(err)
	}
	want := "nft -f - <<'EOF'\nflush set inet segap ok_g1\nadd element inet segap ok_g1 { aa:bb:cc:00:00:01 . 192.168.10.5, 02:00:00:00:00:0a . 192.168.10.137 }\n" +
		"flush set inet segap ok_g2\nadd element inet segap ok_g2 { 02:00:00:00:00:0c . 192.168.20.140 }\nEOF"
	if calls(f) != want {
		t.Fatalf("calls:\n%s\nwant:\n%s", calls(f), want)
	}
}

func TestMaintenance(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, two(""), si))
	// A port hotplug missed is attached (after the quiet time that follows a Wi-Fi reload).
	addDev(f, "segap-2g-v1")
	f.Reset()
	e.EnsurePorts()
	if len(f.Calls) != 0 {
		t.Fatal("attached during the quiet time")
	}
	e.quietUntil = time.Time{}
	e.EnsurePorts()
	if !f.HasCall("ip link set dev segap-2g-v1 master br-sg-g1") || !f.HasCall("echo 0 > /sys/class/net/segap-2g-v1/brport/hairpin_mode") {
		t.Fatalf("calls:\n%s", calls(f))
	}
	f.Reset()
	e.EnsurePorts()
	if len(f.Calls) != 0 {
		t.Fatalf("attached twice:\n%s", calls(f))
	}
	// The nft table is loaded again if something removed it.
	f.Queries["nft list tables"] = "table inet fw4\ntable inet segap\n"
	e.EnsureNft()
	if len(f.Calls) != 0 {
		t.Fatal("reloaded a present table")
	}
	f.Queries["nft list tables"] = "table inet fw4\n"
	e.EnsureNft()
	if !f.HasCall("nft -f /tmp/segap/segap.nft") {
		t.Fatalf("calls:\n%s", calls(f))
	}
}

func TestRadioOriginalsComeBack(t *testing.T) {
	si := freeRadios(t)
	f, e := router(t, si)
	// Both radios managed, with a power limit.
	mustApply(t, e, planFor(t, two(`"bands":["2g","5g"],"txPower":14,"width5":40`), si))
	if uciValue(f, "wireless", "radio1", "htmode") != "VHT40" || uciValue(f, "wireless", "radio1", "txpower") != "14" {
		t.Fatal(f.UCI.Show("wireless"))
	}
	// Back to 2.4 GHz only: radio1 gets its own settings back (no txpower option at all, as before).
	f.Reset()
	mustApply(t, e, planFor(t, two(`"txPower":14`), si))
	if uciValue(f, "wireless", "radio1", "htmode") != "VHT80" || uciValue(f, "wireless", "radio1", "channel") != "44" ||
		uciValue(f, "wireless", "radio1", "txpower") != "" || !f.HasCall("wifi reload radio1") {
		t.Fatalf("%s\n%s", f.UCI.Show("wireless"), calls(f))
	}
	var orig map[string]render.RadioSettings
	_ = json.Unmarshal(f.Files["/etc/segap/radio-orig.json"], &orig)
	if _, ok := orig["radio1"]; ok || orig["radio0"].Htmode != "HT40" {
		t.Fatalf("%+v", orig)
	}
	// Power back to the default: the option is deleted (it exists now).
	f.Reset()
	mustApply(t, e, planFor(t, two(""), si))
	if !f.HasCall("uci -t /tmp/segap/.uci batch <<'EOF'\ndelete wireless.segap_ap_2g") || uciValue(f, "wireless", "radio0", "txpower") != "" {
		t.Fatalf("%s", calls(f))
	}
}

func TestTurnsOnForwarding(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	f.Files["/proc/sys/net/ipv4/ip_forward"] = []byte("0\n")
	mustApply(t, e, planFor(t, two(""), si))
	if f.Calls[0] != "echo 1 > /proc/sys/net/ipv4/ip_forward" {
		t.Fatalf("calls:\n%s", calls(f))
	}
	f.Reset()
	mustApply(t, e, planFor(t, strings.Replace(two(""), `"ssid":"SegAP"`, `"ssid":"X"`, 1), si))
	if f.HasCall("echo 1 > /proc/sys/net/ipv4/ip_forward") {
		t.Fatal("written again")
	}
}

// wifiStatus is `ubus call network.wireless status` with the router's own AP and SegAP's on radio0.
const wifiStatus = `{"radio0":{"up":true,"pending":false,"interfaces":[` +
	`{"section":"default_radio0","ifname":"wlan0","config":{"mode":"ap"}},` +
	`{"section":"segap_ap_2g","ifname":"segap-2g","config":{"mode":"ap"}},` +
	`{"section":"guest2g","config":{"mode":"ap","disabled":true}}]},` +
	`"radio1":{"up":true,"interfaces":[{"section":"default_radio1","ifname":"wlan1","config":{"mode":"ap"}}]}}`

func TestWifiThatComesBackKeepsTheApply(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	f.Queries["ubus call network.wireless status"] = wifiStatus
	f.Queries["ubus list hostapd.*"] = "hostapd.wlan0\nhostapd.segap-2g\nhostapd.wlan1\n"
	mustApply(t, e, planFor(t, two(""), si))
}

func TestWifiThatDoesNotComeBackFailsTheApply(t *testing.T) {
	// A GL-AXT1800 (ath11k): hostapd can't add SegAP's network and gives up on the radio, the router's own Wi-Fi
	// (wlan0) with it. The apply fails at once on hostapd's "Interface initialization failed".
	si := mt1300(t)
	f, e := router(t, si)
	f.Queries["ubus call network.wireless status"] = wifiStatus
	f.Queries["ubus list hostapd.*"] = "hostapd.wlan1\n"
	logs := 0
	q := f.OnQuery
	f.OnQuery = func(argv []string) (string, bool) {
		if len(argv) == 1 && argv[0] == "logread" {
			logs++
			if logs == 1 { // before the reload
				return "Thu Dec 24 12:16:27 2026 daemon.info hostapd: wlan1: STA x WPA: group key handshake completed (RSN)\n", true
			}
			return "Thu Dec 24 12:20:53 2026 daemon.err hostapd: Could not set interface segap-2g flags (UP): Resource busy\n" +
				"Thu Dec 24 12:20:53 2026 daemon.err hostapd: Failed to add BSS (BSSID=96:83:c4:25:9e:3a)\n" +
				"Thu Dec 24 12:20:53 2026 daemon.err hostapd: Interface initialization failed\n", true
		}
		if q != nil {
			return q(argv)
		}
		return "", false
	}
	f.Queries["uci -q get wireless.radio0.beacon_int"] = "20\n"
	slept := 0
	e.Sleep = func(time.Duration) { slept++ }
	_, err := e.Apply(planFor(t, two(""), si))
	if err == nil || !strings.Contains(err.Error(), "didn't come back") || !strings.Contains(err.Error(), "wlan0, segap-2g") ||
		!strings.Contains(err.Error(), "Resource busy") || !strings.Contains(err.Error(), "radio0's beacon interval is 20") || slept != 0 {
		t.Fatalf("%v (slept %d)", err, slept)
	}
}

func TestWifiStillStartingIsWaitedForThenFails(t *testing.T) {
	// No failure in the log: the check waits for WifiWait, then the apply fails.
	si := mt1300(t)
	f, e := router(t, si)
	f.Queries["ubus call network.wireless status"] = wifiStatus
	f.Queries["ubus list hostapd.*"] = "hostapd.wlan0\nhostapd.wlan1\n"
	clk := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	e.Now = func() time.Time { return clk }
	e.Sleep = func(d time.Duration) { clk = clk.Add(d) }
	e.WifiWait = 5 * time.Second
	_, err := e.Apply(planFor(t, two(""), si))
	if err == nil || !strings.Contains(err.Error(), "hostapd doesn't run segap-2g") || !clk.After(time.Date(2026, 12, 24, 12, 0, 4, 0, time.UTC)) {
		t.Fatalf("%v at %v", err, clk)
	}
}

func TestALowBeaconIntervalOnASharedRadioIsWarnedAbout(t *testing.T) {
	// The GL-AXT1800's radios run the router's own Wi-Fi with beacon_int 20: ath11k refuses a second network then.
	si := mt1300(t)
	si.Radios[0].Ifaces = []render.WifiIface{{Section: "default_radio0", Mode: "ap", Ifname: "wlan0", Network: "lan"}}
	si.Radios[0].BeaconInt = "20"
	p := planFor(t, two(""), si)
	if !strings.Contains(strings.Join(p.Warnings, "\n"), "radio0's beacon interval is 20") {
		t.Fatalf("%q", p.Warnings)
	}
	si.Radios[0].BeaconInt = "100"
	if p := planFor(t, two(""), si); strings.Contains(strings.Join(p.Warnings, "\n"), "beacon interval") {
		t.Fatalf("%q", p.Warnings)
	}
}

// The router's own Tailscale can accept a tailnet route that covers a group's subnet (another SegAP sharing the
// same default 192.168.10.0/24, say): its "lookup 52" rule comes before main, and replies to the group's clients
// went into the tunnel (GL-AXT1800: DHCP worked, nothing else). Each group's subnet is looked up in main first.
func TestTrafficToAGroupStaysOnItsBridge(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, two(""), si))
	for _, want := range []string{"ip rule add pref 891 to 192.168.10.0/24 lookup main", "ip rule add pref 892 to 192.168.20.0/24 lookup main"} {
		if !f.HasCall(want) {
			t.Fatalf("missing %q:\n%s", want, calls(f))
		}
	}
	// Applying the same groups again changes nothing; dropping one removes only its rule.
	f.Reset()
	mustApply(t, e, planFor(t, two(""), si))
	if strings.Contains(calls(f), "ip rule") {
		t.Fatalf("calls:\n%s", calls(f))
	}
	f.Reset()
	mustApply(t, e, planFor(t, cfgJSON("", groupSpec{"g1", "Home", "10", ""}), si))
	if !f.HasCall("ip rule del pref 892 to 192.168.20.0/24 lookup main") || strings.Contains(calls(f), "pref 891") {
		t.Fatalf("calls:\n%s", calls(f))
	}
}

func TestLocalRulesAreOwned(t *testing.T) {
	rules := system.ParseIPRules("891:\tfrom all to 192.168.10.0/24 lookup main\n0:\tfrom all to 192.168.8.0/24 lookup main\n" +
		"895:\tfrom all lookup main\n896:\tfrom all to 10.0.0.0/8 lookup 52\n897:\tfrom all to 10.1.0.0/16 iif eth0 lookup main\n")
	want := []bool{true, false, false, false, false}
	for i, r := range rules {
		if ownRule(r) != want[i] {
			t.Errorf("%s: own %v", r.Text, !want[i])
		}
	}
	args := strings.Join(render.Rule{Pref: rules[0].Pref, To: rules[0].To, Iif: rules[0].Iif, Table: rules[0].Table}.Args(), " ")
	if args != "pref 891 to 192.168.10.0/24 lookup main" {
		t.Errorf("%s", args)
	}
}

// A GL-MT1300 with its 2.4 GHz radio switched off in the router's settings: SegAP runs on 5 GHz.
const wifiOneOff = `{"radio0":{"up":false,"disabled":true,"interfaces":[{"section":"segap_ap_2g","config":{"mode":"ap"}}]},` +
	`"radio1":{"up":true,"interfaces":[{"section":"segap_ap_5g","ifname":"segap-5g","config":{"mode":"ap"}}]}}`

func TestARadioSwitchedOffIsNotWaitedFor(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	f.Queries["ubus call network.wireless status"] = wifiOneOff
	f.Queries["ubus list hostapd.*"] = "hostapd.segap-5g\n"
	e.Sleep = func(time.Duration) { t.Fatal("waited") }
	if w, err := e.checkWifi([]string{"radio0", "radio1"}, 0); err != nil || w != "" {
		t.Fatalf("%q %v", w, err)
	}
	// Nothing on the air at all: that is a failure, and it says why.
	if _, err := e.checkWifi([]string{"radio0"}, 0); err != nil {
		t.Fatalf("SegAP runs on radio1: %v", err)
	}
	f.Queries["ubus call network.wireless status"] = `{"radio0":{"disabled":true,"interfaces":[{"section":"segap_ap_2g","config":{"mode":"ap"}}]}}`
	f.Queries["ubus list hostapd.*"] = ""
	if _, err := e.checkWifi([]string{"radio0"}, 0); err == nil || !strings.Contains(err.Error(), "radio0 is switched off") {
		t.Fatal(err)
	}
}

func TestOneFailedRadioDoesNotTakeTheOtherDown(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	f.Queries["ubus call network.wireless status"] = strings.Replace(wifiOneOff, `"disabled":true,`, "", 1)
	f.Queries["ubus list hostapd.*"] = "hostapd.segap-5g\n"
	clk := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	e.Now = func() time.Time { return clk }
	e.Sleep = func(d time.Duration) { clk = clk.Add(d) }
	w, err := e.checkWifi([]string{"radio0", "radio1"}, 0)
	if err != nil || !strings.Contains(w, "the Wi-Fi of radio0 didn't") {
		t.Fatalf("%q %v", w, err)
	}
	if waited := clk.Sub(time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)); waited < 60*time.Second {
		t.Fatalf("a GL-AR300M needs 52 s, gave up after %v", waited)
	}
}

// netifd gave the radio up because hostapd answered late (a busy GL-AR300M): the access point may still appear, but
// the radio, with the router's uplink, stays down until someone brings it up.
func TestFailedRadioIsBroughtUpAgain(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, two(""), si))
	const status = "ubus call network.wireless status"
	radio := func(state, sta string) string {
		return `{"radio0":{` + state + `,"interfaces":[{"section":"segap_ap_2g","ifname":"segap-2g","config":{"mode":"ap"}},` +
			`{"section":"sta"` + sta + `,"config":{"mode":"sta"}}]}}`
	}
	clk := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	e.Now = func() time.Time { return clk }
	e.Sleep = func(d time.Duration) { clk = clk.Add(d) }
	ups := func() (n int) {
		for _, c := range f.Calls {
			if c == "wifi up radio0" {
				n++
			}
		}
		return
	}
	run := func(d time.Duration) int {
		f.Reset()
		for end := clk.Add(d); clk.Before(end); clk = clk.Add(10 * time.Second) {
			e.EnsureWifi()
		}
		return ups()
	}
	const failed, up = `"up":false,"pending":false,"retry_setup_failed":true`, `"up":true,"pending":false,"retry_setup_failed":false`
	f.Queries["ubus list hostapd.*"] = "hostapd.segap-2g\n"
	f.Queries[status] = radio(up, `,"ifname":"wlan-sta0"`)
	if n := run(5 * time.Minute); n != 0 {
		t.Fatalf("healthy, brought up %d times", n)
	}
	f.Queries[status] = radio(failed, "")
	if n := run(40 * time.Second); n != 1 {
		t.Fatalf("gave up: %d", n)
	}
	if n := run(time.Hour); n < 3 || n > 7 {
		t.Fatalf("no growing pause: %d in an hour", n)
	}
	f.Queries[status] = radio(up, `,"ifname":"wlan-sta0"`)
	run(10 * time.Second)
	f.Queries[status] = radio(up, "") // up without the uplink
	if n := run(40 * time.Second); n != 1 {
		t.Fatalf("no uplink: %d", n)
	}
	// A start waits for it too, and doesn't take the late access point for success.
	f.Queries[status] = radio(failed, "")
	f.Reset()
	if _, err := e.checkWifi([]string{"radio0"}, 0); err == nil || ups() == 0 {
		t.Fatalf("%v, %d", err, ups())
	}
}

// hostapd's own lists (netifd loses the wifi-station sections when GL's repeater removes the uplink's section).
func TestPasswordListsAreSegapsOwn(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, two(""), si))
	psk := render.WifiDir + "/segap-2g.psk"
	want := string(f.Files[psk])
	if strings.Count(want, "vlanid=") != 2 || string(f.Files[render.WifiDir+"/segap-2g.vlan"]) != "1 segap-2g-v1\n2 segap-2g-v2\n" {
		t.Fatalf("%q", want)
	}
	f.Reset()
	mustApply(t, e, planFor(t, two(""), si))
	if f.HasCall("wifi reload") {
		t.Fatal("reloaded for nothing")
	}
	// Lost (a firmware upgrade keeps the config but not the lists): written again, and the radio restarts.
	delete(f.Files, psk)
	f.Reset()
	mustApply(t, e, planFor(t, two(""), si))
	if string(f.Files[psk]) != want || !f.HasCall("wifi reload radio0") {
		t.Fatalf("calls:\n%s", calls(f))
	}
	if err := e.Stop(); err != nil {
		t.Fatal(err)
	}
	if _, left := f.Files[psk]; left {
		t.Fatal("the passwords stay after a stop")
	}
}
