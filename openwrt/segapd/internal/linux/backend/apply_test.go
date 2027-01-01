package backend

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// group is one network of a test's config: id, the subnet's third number, password, and more JSON (",..." or "").
type group struct {
	id    string
	third int
	pw    string
	more  string
}

// The devices of g1 and g3 see each other, those of g2 don't.
var g1, g2, g3 = group{"g1", 10, "password-one", ""}, group{"g2", 20, "password-two", `,"devicesSeeEachOther":false`}, group{"g3", 30, "password-three", ""}

// cfg is a config; head is JSON before the groups (`"bands":["5g"],` or "").
func cfg(head string, groups ...group) json.RawMessage {
	var list []string
	for _, g := range groups {
		list = append(list, fmt.Sprintf(`{"id":"%[1]s","name":"Net %[1]s","password":"%[2]s","gateway":"192.168.%[3]d.1","prefix":24,`+
			`"dhcpStart":"192.168.%[3]d.100","dhcpEnd":"192.168.%[3]d.200","dns1":"1.1.1.1","internet":true%[4]s}`, g.id, g.pw, g.third, g.more))
	}
	return json.RawMessage(`{"ssid":"SegAP",` + head + `"groups":[` + strings.Join(list, ",") + `]}`)
}

const only5, only24, both = `"bands":["5g"],`, `"bands":["2g"],`, `"bands":["2g","5g"],`

func (p *pi) apply(c json.RawMessage, platform string) (*apply.ApplyResult, error) {
	in := apply.ApplyParams{Config: c}
	if platform != "" {
		in.Platform = json.RawMessage(platform)
	}
	res, err := p.c.Apply(in)
	if err == nil && !res.OK {
		err = fmt.Errorf("problems: %+v", res.Problems)
	}
	return res, err
}

func (p *pi) mustApply(c json.RawMessage, platform string) *apply.ApplyResult {
	p.t.Helper()
	res, err := p.apply(c, platform)
	if err != nil {
		p.t.Fatal(err)
	}
	return res
}

// keep applies, confirms and waits until the guard is content.
func (p *pi) keep(c json.RawMessage, platform string) *apply.ApplyResult {
	p.t.Helper()
	res := p.mustApply(c, platform)
	if err := p.c.Confirm(res.Token); err != nil {
		p.t.Fatal(err)
	}
	p.run(3)
	p.sleep(160 * time.Second) // (that many ticks make the tests slow)
	p.run(5)
	if id, _, _ := p.c.Pending(); id != "" {
		p.t.Fatal("the change is still pending")
	}
	return res
}

const us = `{"country":"US"}`

// fresh is a new device with segapd just started.
func fresh(t *testing.T) *pi {
	p := newPi(t, dual(), only2g()).daemon()
	p.c.Init()
	return p
}

// up proves that band's access point runs with these passwords.
func (p *pi) up(band string, passwords ...string) *hostapd {
	p.t.Helper()
	h := p.hapd(band)
	if h == nil || !p.l.APs.State("segap-"+band).Up {
		p.t.Fatalf("the %s access point isn't up: %+v", band, p.l.APs.State("segap-"+band))
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	var have []string
	for _, l := range strings.Split(strings.TrimSpace(h.psk), "\n") {
		have = append(have, l[strings.LastIndex(l, " ")+1:])
	}
	if len(passwords) > 0 && !slices.Equal(have, passwords) {
		p.t.Errorf("%s has the passwords %q, want %q", band, have, passwords)
	}
	return h
}

func (p *pi) down(band string) {
	p.t.Helper()
	if p.hapd(band) != nil {
		p.t.Errorf("the %s access point runs", band)
	}
}

// A weak adapter is named in the answer to a change and in the status, not only among the device's radios.
func TestAWeakAdapterIsNamed(t *testing.T) {
	weak := dual()
	weak.Driver = "rtl8192cu"
	p := newPi(t, weak).daemon()
	p.c.Init()
	const text = "The Wi-Fi adapter wlan1 (rtl8192cu) often starts badly as an access point"
	res := p.mustApply(cfg(only5, g1), us)
	if n := strings.Count(strings.Join(res.Warnings, "\n"), text); n != 1 {
		t.Errorf("apply: %q", res.Warnings)
	}
	if w := p.c.Status().Warnings; strings.Count(strings.Join(w, "\n"), text) != 1 {
		t.Errorf("status: %q", w)
	}
}

func TestFirstApplyConfirmAndStop(t *testing.T) {
	p := fresh(t)
	before := p.state()
	res := p.mustApply(cfg(only5, g1, g2), us)
	if len(res.Warnings) > 0 {
		t.Errorf("warnings: %q", res.Warnings)
	}
	h := p.up("5g", g1.pw, g2.pw)
	if p.file("/etc/segap/platform.json") != us || p.reg != "US" {
		t.Error("the country isn't set")
	}
	if !strings.Contains(p.file("/etc/NetworkManager/conf.d/90-segap-radio.conf"), macDual) {
		t.Error("the radio isn't taken from NetworkManager")
	}
	if got := fmt.Sprintf("%s %s %s", p.devs["br-sg-g1"].addrs, p.devs["segap-5g-v1"].master, p.devs["segap-5g-v2"].master); got != "[192.168.10.1/24] br-sg-g1 br-sg-g2" {
		t.Error(got)
	}
	if p.file(netDir+"segap-5g-v2/brport/isolated") != "1" || p.chains["segap-5g-v2"] == "" {
		t.Error("the devices of a network aren't kept apart")
	}
	if !strings.Contains(p.nft["inet sgfw"], "chain fw_sg_g1") || p.nft["inet segap"] == "" || p.unit("segap-dnsmasq@dhcp.service").active != "active" ||
		p.unit("segap-dnsmasq@dns.service").active != "active" {
		t.Error("tables or dnsmasq are missing")
	}
	if p.file("/proc/sys/net/ipv4/ip_forward") != "1" || !strings.Contains(p.nft["inet sgfw"], "jump others") {
		t.Error("routing between other networks isn't closed")
	}
	if st := p.c.Status(); st.State != "running" || !st.Radios[0].Up || st.Radios[0].Channel != 36 || len(st.Warnings) != 0 {
		t.Errorf("%+v %q", st.Radios, st.Warnings)
	}
	if err := p.c.Confirm(res.Token); err != nil {
		t.Fatal(err)
	}
	if _, left, confirmed := p.c.Pending(); !confirmed || left < 100 {
		t.Errorf("a new country is watched for 150 seconds, not %d", left)
	}
	p.run(170)
	if id, _, _ := p.c.Pending(); id != "" || p.runs("segap-hostapd@5g.service") != 1 || p.hapd("5g") != h {
		t.Error("the change isn't kept, or something was started again")
	}
	if err := p.c.Stop(true); err != nil {
		t.Fatal(err)
	}
	p.same("after the stop", before)
	if p.reg != "US" {
		t.Error("the country is the device's own setting: a stop leaves it")
	}
	if err := p.c.Stop(true); err != nil {
		t.Errorf("a second stop: %v", err)
	}
	p.same("after the second stop", before)
	for f := range p.f.Files {
		if strings.HasPrefix(f, "/run/segap/") && (strings.Contains(f, "wifi") || strings.Contains(f, "host.json") || strings.Contains(f, "dirty")) {
			t.Errorf("%s is left", f)
		}
	}
}

func TestNotConfirmed(t *testing.T) {
	p := fresh(t)
	before := p.state()
	p.mustApply(cfg(only5, g1), us)
	p.run(61)
	p.same("after the time ran out", before)
	if p.c.Running() || p.file("/etc/segap/platform.json") != "" || p.reg != "00" {
		t.Errorf("not as before: %q %s", p.file("/etc/segap/platform.json"), p.reg)
	}

	// The same with a change of a running SegAP.
	p.keep(cfg(only5, g1), us)
	p.mustApply(cfg(only5, g1, g2), `{"country":"DE"}`)
	p.up("5g", g1.pw, g2.pw)
	if p.reg != "DE" {
		t.Error("the new country isn't in force")
	}
	p.run(61)
	p.up("5g", g1.pw)
	if p.reg != "US" || p.file("/etc/segap/platform.json") != us || p.devs["br-sg-g2"] != nil || !p.c.Running() {
		t.Error("not as before")
	}
	p.run(200)
	p.up("5g", g1.pw)
}

func TestWhatAnApplyLeavesAlone(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(both, g1, g2), us)
	ap5, ap2, dhcp := p.up("5g"), p.up("2g"), "segap-dnsmasq@dhcp.service"
	fw := p.called("nft -f /run/segap/sgfw.nft")

	// The same again: nothing at all.
	from := len(p.f.Calls)
	p.keep(cfg(both, g1, g2), "")
	for _, c := range p.f.Calls[from:] {
		if !strings.HasPrefix(c, "cat > /etc/segap/") && !strings.HasPrefix(c, "rm -f ") && !strings.HasPrefix(c, "cat > /run/segap/") {
			t.Errorf("the same plan again: %s", c)
		}
	}

	// A password: no restart.
	new1 := g1
	new1.pw = "password-new"
	p.keep(cfg(both, new1, g2), "")
	if p.up("5g", "password-new", g2.pw) != ap5 || p.up("2g", "password-new", g2.pw) != ap2 || ap5.reloads != 1 || ap2.reloads != 1 {
		t.Error("a new password starts nothing again")
	}
	if p.runs(dhcp) != 1 || p.called("nft -f /run/segap/sgfw.nft") != fw {
		t.Error("dnsmasq or the firewall was loaded again for a password")
	}

	// The transmit power: iw alone.
	p.keep(cfg(`"txPower":8,`+both, new1, g2), "")
	if p.up("5g") != ap5 || p.called("iw dev segap-5g set txpower limit 800") != 1 || p.called("iw dev segap-2g set txpower limit 800") != 1 {
		t.Error("the transmit power")
	}

	// A rule: the firewall alone, and the connections of that network end.
	open := new1
	open.more = `,"canReach":["g2"]`
	p.keep(cfg(`"txPower":8,`+both, open, g2), "")
	if p.up("5g") != ap5 || p.called("nft -f /run/segap/sgfw.nft") != fw+1 || p.called("conntrack -D -s 192.168.10.0/24") != 1 || p.called("conntrack -D -s 192.168.20.0/24") != 0 {
		t.Error("a rule")
	}

	// Whether devices see each other: no restart, but the rules at the ports.
	see := g2
	see.more = `,"devicesSeeEachOther":true`
	for _, x := range []struct {
		g        group
		isolated string
	}{{see, "0"}, {g2, "1"}} {
		res := p.mustApply(cfg(`"txPower":8,`+both, open, x.g), "") // looked at before any tick
		if p.up("5g") != ap5 || p.chains["segap-5g-v1"] != "" || (p.chains["segap-5g-v2"] == "") != (x.isolated == "0") ||
			p.file(netDir+"segap-5g-v2/brport/isolated") != x.isolated || p.file(netDir+"segap-5g-v2/brport/hairpin_mode") != "0" {
			t.Errorf("devices that see each other: %v", p.chains)
		}
		if err := p.c.Confirm(res.Token); err != nil {
			t.Fatal(err)
		}
		p.run(70)
	}

	// Blocked devices: no restart, neither for the first one nor for the last.
	for _, x := range []struct{ list, want string }{{`"02:00:00:00:0a:01"`, "02:00:00:00:0a:01"}, {`"02:00:00:00:0a:02"`, "02:00:00:00:0a:02"}, {"", ""}} {
		p.keep(cfg(`"txPower":8,"blockedMacs":[`+x.list+`],`+both, open, g2), "")
		if p.up("5g") != ap5 || p.up("2g") != ap2 {
			t.Fatalf("the blocked devices %q started an access point again", x.want)
		}
		for _, h := range []*hostapd{ap5, ap2} {
			if got := strings.TrimSpace(h.denied); got != x.want || strings.TrimSpace(p.file(h.deny)) != x.want {
				t.Errorf("%s has the blocked devices %q, want %q", h.ifname, got, x.want)
			}
		}
	}
	// A hostapd that doesn't take the list starts again: a blocked device doesn't stay.
	ap5.mu.Lock()
	ap5.stubborn = true
	ap5.mu.Unlock()
	p.keep(cfg(`"txPower":8,"blockedMacs":["02:00:00:00:0a:03"],`+both, open, g2), "")
	if h := p.up("5g"); h == ap5 || strings.TrimSpace(h.denied) != "02:00:00:00:0a:03" || p.up("2g") != ap2 {
		t.Error("a hostapd that doesn't take the list")
	}

	// One band less.
	p.keep(cfg(only5, open, g2), "")
	p.up("5g")
	p.down("2g")
	if p.devs["segap-2g"] != nil || p.file("/run/segap/wifi/segap-2g.psk") != "" {
		t.Error("the 2.4 GHz access point is left")
	}
	if strings.Contains(p.file("/etc/NetworkManager/conf.d/90-segap-radio.conf"), macTwo) {
		t.Error("the unused radio isn't given back")
	}
}

// A network's devices are to be kept apart from now on, and in the same change one access point has to start anew, which can
// take 20 seconds: on the other one, which goes on, the rule is there before.
func TestDevicesAreKeptApartBeforeAnotherAccessPointStarts(t *testing.T) {
	p := fresh(t)
	see := g2
	see.more = `,"devicesSeeEachOther":true`
	p.keep(cfg(`"channel":1,`+both, g1, see), us)
	ap5, ap2 := p.up("5g"), p.up("2g")
	from := len(p.f.Calls)
	p.keep(cfg(`"channel":11,`+both, g1, g2), "")
	if p.up("2g") == ap2 || p.up("5g") != ap5 {
		t.Fatal("this test needs a change that starts the 2.4 GHz access point alone")
	}
	rule, start := -1, -1
	for i, c := range p.f.Calls[from:] {
		if rule < 0 && strings.Contains(c, "add rule netdev sgap segap-5g-v2 ") {
			rule = i
		}
		if start < 0 && strings.HasPrefix(c, "systemctl start --no-block segap-hostapd@2g") {
			start = i
		}
	}
	if rule < 0 || start < 0 || rule > start {
		t.Errorf("the rule of the running access point comes as call %d, the start of the other one is call %d", rule, start)
	}
}

func TestNetworksAddedAndRemoved(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1, g2), us)
	p.keep(cfg(only5, g1, g2, g3), "")
	p.up("5g", g1.pw, g2.pw, g3.pw)
	if p.devs["br-sg-g3"] == nil || p.devs["segap-5g-v3"].master != "br-sg-g3" || !strings.Contains(p.file("/run/segap/dnsmasq-dhcp.conf"), "192.168.30.100") {
		t.Error("the new network")
	}
	// The first goes: the others move to other numbers.
	p.keep(cfg(only5, g2, g3), "")
	p.up("5g", g2.pw, g3.pw)
	if p.devs["br-sg-g1"] != nil || p.devs["segap-5g-v1"].master != "br-sg-g2" || strings.Contains(p.nft["inet sgfw"], "g1") {
		t.Error("the removed network is left, or a port is in the wrong one")
	}
	if strings.Contains(strings.Join(p.rules, "\n"), "br-sg-g1") {
		t.Errorf("rules: %q", p.rules)
	}
}

// The networks' leases become fixed neighbour entries and fill the access policy's client sets.
func TestLeasesAndThePolicysSets(t *testing.T) {
	const dev = "02:00:00:00:0b:07"
	acl := fmt.Sprintf(`"acl":{"rev":"r1","rules":[{"id":"a1","action":"allow","src":[{"group":"g1"}],"dst":[{"group":"g2","mac":%q}],"proto":"tcp","ports":["80"]}]},`, dev)
	p := fresh(t)
	fixed := `"staticLeases":[{"mac":"02:00:00:00:0A:01","groupId":"g1","ip":"192.168.10.20","label":""}],`
	c := cfg(fixed+acl+only5, g1, g2)
	if parsed, err := config.Parse(c); err != nil || parsed.ACL() == nil {
		t.Skip("the policy's form in this test is wrong", err)
	}
	p.keep(c, us)
	set := ""
	for _, s := range p.c.Engine.Applied().Acl.Sets {
		set = s.Name
	}
	if set == "" || p.sets[set] != "" {
		t.Fatalf("sets %+v %v", p.c.Engine.Applied().Acl, p.sets)
	}
	if p.neigh["br-sg-g1 192.168.10.20"] != "02:00:00:00:0a:01" {
		t.Errorf("the fixed address has no neighbour entry: %v", p.neigh)
	}
	p.put("/run/segap/dhcp.leases", "1799999999 "+dev+" 192.168.20.101 phone *\n")
	p.run(3)
	if p.sets[set] != "192.168.20.101" || p.neigh["br-sg-g2 192.168.20.101"] != dev {
		t.Errorf("%v %v", p.sets, p.neigh)
	}
	// A flush by somebody else: filled again without a change of the leases.
	p.flush()
	p.run(2)
	if p.nft["inet sgfw"] == "" || p.nft["inet segap"] == "" || p.sets[set] != "192.168.20.101" || p.chains["segap-5g-v2"] == "" {
		t.Errorf("after a flush: %v %v %v", len(p.nft), p.sets, p.chains)
	}
	// Another address: the old entry goes, and its connections.
	p.put("/run/segap/dhcp.leases", "1799999999 "+dev+" 192.168.20.102 phone *\n")
	p.run(3)
	if p.sets[set] != "192.168.20.102" || p.neigh["br-sg-g2 192.168.20.101"] != "" || p.neigh["br-sg-g2 192.168.20.102"] != dev {
		t.Errorf("%v %v", p.sets, p.neigh)
	}
	if p.called("conntrack -D -s 192.168.10.0/24") != 1 {
		t.Error("the connections to the old address go on")
	}
	// An apply that loads the table again keeps the set filled.
	open := g1
	open.more = `,"canReach":["g2"]`
	p.keep(cfg(fixed+acl+only5, open, g2), "")
	if p.sets[set] != "192.168.20.102" {
		t.Error("an apply emptied the set")
	}
}

// The web page is on another port: SegAP's networks don't get to that one, whatever the access policy allows.
func TestTheWebPagesPort(t *testing.T) {
	p := newPi(t, dual(), only2g())
	p.gui = 9443
	p.daemon().c.Init()
	p.keep(cfg(only5, g1), us)
	if fw := p.nft["inet sgfw"]; !strings.Contains(fw, "tcp dport { 22, 9443 }") || strings.Contains(fw, "8443") {
		t.Error(fw)
	}
}

// noRoot is a System whose user has only the three rights.
type noRoot struct{ system.System }

func (noRoot) AsksRoot() {}

// Without root a Tailscale node takes user namespaces. On a device that forbids them a network that is set to an exit node has no
// internet, rather than the plain one without a word; what is at home, and every other network, stays as it was.
func TestNoExitNodeNoInternet(t *testing.T) {
	exit := g2
	exit.more = `,"exitNodeIp":"100.101.102.103"`
	first := func(p *pi, n *render.Plan, id string) string {
		text := strings.TrimSpace(chain(n.Os.Fw, "fw_sg_"+id))
		if !strings.Contains(text, "oifname @uplinks goto ok") {
			p.t.Fatalf("%s: %s", id, text)
		}
		line, _, _ := strings.Cut(text, "\n")
		return line
	}
	for _, x := range []struct{ root, off bool }{{true, true}, {false, false}, {false, true}} {
		p := fresh(t)
		if !x.root {
			p.l.Sys = noRoot{p}
		}
		if x.off {
			p.f.Files["/proc/sys/kernel/unprivileged_userns_clone"] = []byte("0\n")
		}
		runs := x.root || !x.off
		c, err := config.Parse(cfg(only5, g1, exit))
		if err != nil {
			t.Fatal(err)
		}
		si, err := p.l.Collect(p.c.Engine)
		if err != nil {
			t.Fatal(err)
		}
		si.Platform = json.RawMessage(us)
		p.l.AdaptSysInfo(c, si)
		si.Ts = &render.TsInfo{Nodes: []render.TsNodeInfo{{ID: "g2", Slot: 1}}}
		n := render.Render(c, si)
		p.l.Compile(c, si, n)
		if n.Os == nil {
			t.Fatalf("%+v", n.Problems)
		}
		const open, shut = "ct state established,related goto ok", "ip daddr != @home4 goto no"
		if got := first(p, n, "g1"); got != open {
			t.Errorf("%+v: the other network: %s", x, got)
		}
		told := strings.Contains(strings.Join(n.Warnings, "\n"), "Net g2 has no internet: it is set to an exit node")
		if got := first(p, n, "g2"); runs && (got != open || told) || !runs && (got != shut || !told) {
			t.Errorf("%+v: %s, warnings %q", x, got, n.Warnings)
		}
	}
}
