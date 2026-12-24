package render

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// aclRouter: wan and lan zones, three networks (g3 switched off), a board that is the router on eth1 (u1, behind it
// 192.168.150.0/24), one unplugged (u2).
func aclRouter() *SysInfo {
	return &SysInfo{
		Radios:     []Radio{{Name: "radio0", Band: "2g", Channel: "6", Htmode: "HT20"}},
		Interfaces: []Iface{{Name: "lan", Up: true, Device: "br-lan", Addrs: []string{"192.168.8.1/24"}}, {Name: "wan", Up: true, Device: "wan", Gateway: "192.168.1.1", Default: true}},
		Zones:      []Zone{{Name: "lan", Networks: []string{"lan"}}, {Name: "wan", Networks: []string{"wan", "wwan"}, Masq: true}},
		LanDevice:  "br-lan",
		Usb: &UsbInfo{Netdevs: []string{"eth1"}, Links: []UsbLinkInfo{{ID: "u1", Mode: "RC32_ROUTER", State: "up", Iface: "eth1", IP: "192.168.172.100",
			Prefix: 24, Peer: "192.168.172.1", Subnet: "192.168.172.0/24", Remotes: []string{"192.168.150.0/24"}, Inet: true, Table: 61000}}},
	}
}

func aclConfig(t *testing.T, groupExtra map[string]string, acl string) *config.Config {
	t.Helper()
	var gs []string
	for i, id := range []string{"g1", "g2", "g3"} {
		third := fmt.Sprint(10 * (i + 1))
		gs = append(gs, `{"id":"`+id+`","name":"N`+id+`","password":"password-`+id+`","gateway":"192.168.`+third+`.1","prefix":24,`+
			`"dhcpStart":"192.168.`+third+`.100","dhcpEnd":"192.168.`+third+`.200"`+groupExtra[id]+`}`)
	}
	js := `{"ssid":"S","channel":6,"bssid":"02:00:00:00:00:01","groups":[` + strings.Join(gs, ",") + `],
	 "staticLeases":[{"mac":"AA:BB:CC:00:00:01","groupId":"g1","ip":"192.168.10.20"}],
	 "usbLinks":[{"id":"u1","name":"B1","serial":"2A84859D0F1E","mode":"RC32_ROUTER","internetSource":true},
	             {"id":"u2","name":"B2","serial":"2A84859D0F1F","mode":"RC32_ROUTER"}],
	 "acl":` + acl + `}`
	c, err := config.Parse([]byte(js))
	if err != nil {
		t.Fatal(err)
	}
	if probs := config.Validate(c); len(probs) > 0 {
		t.Fatalf("problems: %v", probs)
	}
	return c
}

func off(id string) map[string]string { return map[string]string{id: `,"enabled":false`} }

func aclSections(p *Plan) []Section {
	var out []Section
	for _, s := range p.Firewall {
		if strings.HasPrefix(s.Name, "segap_acl_") {
			out = append(out, s)
		}
	}
	return out
}

func get(s Section, name string) string {
	for _, o := range s.Opts {
		if o.Name == name {
			return strings.Join(o.Values, " ")
		}
	}
	return ""
}

func TestAclSectionsComeFirstInOrder(t *testing.T) {
	c := aclConfig(t, off("g3"), `{"rev":"7.1","rules":[
	 {"id":"r1","action":"allow","src":[{"group":"g2"}],"dst":[{"group":"g1","mac":"aa:bb:cc:00:00:01"}],"proto":"tcp","ports":["631","9100"]},
	 {"id":"r2","action":"deny","src":[{"group":"g1"}],"dst":[{"group":"g2"},{"self":true}],"proto":"any"},
	 {"id":"r3","action":"allow","src":[{"group":"g2","mac":"aa:bb:cc:00:00:02"}],"dst":[{"cidr":"8.8.8.8"}],"proto":"tcp udp","ports":["53"]}]}`)
	p := Render(c, aclRouter())
	var names []string
	for _, s := range p.Firewall[:6] {
		names = append(names, s.Name+"="+s.Type)
	}
	if want := []string{"segap_acl_c1=ipset", "segap_acl_1=rule", "segap_acl_2=rule", "segap_acl_3=rule", "segap_acl_4=rule", "segap_z_g1=zone"}; !reflect.DeepEqual(names, want) {
		t.Fatalf("order %v", names)
	}
	set := p.Firewall[0]
	if get(set, "name") != "segap_acl_c1" || get(set, "family") != "ipv4" || get(set, "match") != "dest_ip" || get(set, "loadfile") != "/tmp/segap/acl/c1" {
		t.Fatalf("set %+v", set)
	}
	r1 := p.Firewall[1]
	for k, v := range map[string]string{"name": "SegAP ACL r1", "src": "sg_g2", "dest": "sg_g1", "ipset": "segap_acl_c1", "family": "ipv4",
		"proto": "tcp", "dest_port": "631 9100", "target": "ACCEPT"} {
		if get(r1, k) != v {
			t.Errorf("r1 %s = %q, want %q", k, get(r1, k), v)
		}
	}
	// proto any is "all": fw4's default would be tcp and udp only.
	if r2 := p.Firewall[2]; get(r2, "proto") != "all" || get(r2, "target") != "REJECT" || get(r2, "dest") != "sg_g2" {
		t.Fatalf("r2 %+v", r2)
	}
	// The router itself: an input rule (no dest).
	if self := p.Firewall[3]; get(self, "dest") != "" || get(self, "src") != "sg_g1" {
		t.Fatalf("self %+v", self)
	}
	r3 := p.Firewall[4]
	if get(r3, "src_mac") != "aa:bb:cc:00:00:02" || get(r3, "dest") != "*" || get(r3, "dest_ip") != "8.8.8.8/32" || get(r3, "proto") != "tcp udp" {
		t.Fatalf("r3 %+v", r3)
	}
	if p.Acl == nil || p.Acl.Rev != "7.1" || p.Acl.Rules != 3 || p.Acl.Sections != 4 || len(p.Acl.Skipped) != 0 {
		t.Fatalf("acl %+v", p.Acl)
	}
	if want := []AclSet{{Name: "segap_acl_c1", Group: "g1", MAC: "aa:bb:cc:00:00:01", Subnet: "192.168.10.0/24", Fixed: []string{"192.168.10.20"},
		File: "/tmp/segap/acl/c1", Rules: []string{"r1"}}}; !reflect.DeepEqual(p.Acl.Sets, want) {
		t.Fatalf("sets %+v", p.Acl.Sets)
	}
}

func TestAclSkipsWhatTheRouterCantEnforce(t *testing.T) {
	c := aclConfig(t, off("g3"), `{"rules":[
	 {"id":"a","action":"allow","src":[{"group":"g9"},{"group":"g3"},{"internet":true},{"self":true}],"dst":[{"group":"g1"}]},
	 {"id":"b","action":"allow","src":[{"group":"g1"}],"dst":[{"link":"u2"},{"link":"u9"},{"group":"g1","mac":"aa:bb:cc:00:00:09"}]},
	 {"id":"c","action":"deny","src":[{"cidr":"10.0.0.0/8"}],"dst":[{"internet":true},{"self":true},{"tailnet":"100.64.0.0/10"}]},
	 {"id":"d","action":"allow","src":[{"link":"u1"}],"dst":[{"link":"u1","cidr":"192.168.150.0/24"},{"tailnet":"100.64.0.0/10"}]},
	 {"id":"e","action":"allow","src":[{"cidr":"192.168.20.128/25"}],"dst":[{"group":"g2"}]}]}`)
	p := Render(c, aclRouter())
	want := []string{
		"a: network g9 isn't on this router", "a: network g3 is switched off", "a: the internet can't be a source", "a: the router itself can't be a source",
		"b: USB link u2 isn't plugged in", "b: USB link u9 isn't on this router",
		"b: both sides are on network g1: its devices reach each other directly, not through the firewall",
		"c: neither side is a network or HaLow link of this router",
		"d: both sides are behind USB link u1", "d: a HaLow link has no access to the tailnet on a router",
		"e: its source is inside the destination",
	}
	if !reflect.DeepEqual(p.Acl.Skipped, want) {
		t.Fatalf("skipped:\n%s", strings.Join(p.Acl.Skipped, "\n"))
	}
	if len(aclSections(p)) != 0 || p.Acl.Sections != 0 {
		t.Fatalf("sections %+v", aclSections(p))
	}
	// Nothing in force: no LAN guard for the links either.
	if strings.Contains(p.Nft, `iifname "eth1" oifname "br-lan"`) {
		t.Fatal("LAN guard without rules")
	}
}

func TestAclInternetIsTheNetworksUplinkZones(t *testing.T) {
	share := `{"rules":[{"id":"i","action":"deny","src":[{"group":"g1"},{"group":"g2"},{"group":"g3"},{"link":"u1"}],"dst":[{"internet":true}]}]}`
	c := aclConfig(t, map[string]string{"g2": `,"uplink":"usb:u1"`, "g3": `,"uplink":"usb:u1","uplinkStrict":true`}, share)
	p := Render(c, aclRouter())
	var got []string
	for _, s := range aclSections(p) {
		got = append(got, get(s, "src")+">"+get(s, "dest"))
		if get(s, "dest_ip") != "!10.0.0.0/8 !172.16.0.0/12 !192.168.0.0/16 !100.64.0.0/10 !169.254.0.0/16" {
			t.Fatalf("not the internet: %+v", s)
		}
	}
	if want := []string{"sg_g1>wan", "sg_g2>su_u1", "sg_g2>wan", "sg_g3>su_u1", "su_u1>wan"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("zones %v", got)
	}
	// No uplink zone at all: skipped.
	si := aclRouter()
	si.Zones = si.Zones[:1]
	p = Render(aclConfig(t, nil, `{"rules":[{"id":"i","action":"deny","src":[{"group":"g1"}],"dst":[{"internet":true}]}]}`), si)
	if len(aclSections(p)) != 0 || len(p.Acl.Skipped) != 1 || !strings.Contains(p.Acl.Skipped[0], "no firewall zone for its uplinks") {
		t.Fatalf("%+v", p.Acl)
	}
}

// fw4 matches a '*' source in its forward chain, before every zone's chain: the parts of the subnet that are SegAP's
// networks become rules in their zones' chains, in order, and the '*' rule leaves them out.
func TestAclOutsideSourceSplitsAtSegapsNetworks(t *testing.T) {
	c := aclConfig(t, nil, `{"rules":[{"id":"o","action":"allow","src":[{"cidr":"192.168.0.0/16"}],"dst":[{"group":"g2"}],"proto":"icmp"}]}`)
	p := Render(c, aclRouter())
	var got []string
	for _, s := range aclSections(p) {
		got = append(got, get(s, "src")+" "+get(s, "src_ip")+" > "+get(s, "dest"))
	}
	want := []string{
		"sg_g1 192.168.0.0/16 > sg_g2",
		"sg_g3 192.168.0.0/16 > sg_g2",
		"su_u1 192.168.0.0/16 > sg_g2",
		"* 192.168.0.0/16 !192.168.10.0/24 !192.168.20.0/24 !192.168.30.0/24 !192.168.172.0/24 !192.168.150.0/24 > sg_g2",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parts:\n%s", strings.Join(got, "\n"))
	}
	// A subnet that doesn't touch SegAP's networks stays one '*' rule.
	c = aclConfig(t, nil, `{"rules":[{"id":"o","action":"allow","src":[{"tailnet":"100.64.0.0/10"}],"dst":[{"group":"g2"}]}]}`)
	if s := aclSections(Render(c, aclRouter())); len(s) != 1 || get(s[0], "src") != "*" || get(s[0], "src_ip") != "100.64.0.0/10" {
		t.Fatalf("%+v", s)
	}
}

// From an outside subnet to the router, the internet or another address: only the parts that are SegAP's networks and
// links (the rest would be the router's own traffic).
func TestAclOutsideSourceToTheRouterKeepsSegapsParts(t *testing.T) {
	c := aclConfig(t, nil, `{"rules":[{"id":"o","action":"deny","src":[{"cidr":"192.168.16.0/20"}],"dst":[{"self":true},{"tailnet":"100.64.0.0/10"}]},
	 {"id":"p","action":"allow","src":[{"cidr":"192.168.20.0/25"}],"dst":[{"internet":true}]}]}`)
	p := Render(c, aclRouter())
	var got []string
	for _, s := range aclSections(p) {
		got = append(got, get(s, "name")+": "+get(s, "src")+" "+get(s, "src_ip")+" > "+get(s, "dest")+" "+get(s, "dest_ip"))
	}
	want := []string{
		"SegAP ACL o: sg_g2 192.168.16.0/20 >  ",
		"SegAP ACL o: sg_g3 192.168.16.0/20 >  ",
		"SegAP ACL o: sg_g2 192.168.16.0/20 > * 100.64.0.0/10",
		"SegAP ACL o: sg_g3 192.168.16.0/20 > * 100.64.0.0/10",
		"SegAP ACL p: sg_g2 192.168.20.0/25 > wan !10.0.0.0/8 !172.16.0.0/12 !192.168.0.0/16 !100.64.0.0/10 !169.254.0.0/16",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("sections:\n%s", strings.Join(got, "\n"))
	}
	if !reflect.DeepEqual(p.Acl.Skipped, []string{"o: the part of 192.168.16.0/20 outside this router's networks and links is left out"}) {
		t.Fatalf("skipped %v", p.Acl.Skipped)
	}
}

func TestAclClientSetsAreSharedAndNamedInOrder(t *testing.T) {
	c := aclConfig(t, nil, `{"rules":[
	 {"id":"a","action":"allow","src":[{"group":"g2"}],"dst":[{"group":"g1","mac":"aa:bb:cc:00:00:05"},{"group":"g1","mac":"aa:bb:cc:00:00:01"}]},
	 {"id":"b","action":"deny","src":[{"group":"g3"}],"dst":[{"group":"g1","mac":"aa:bb:cc:00:00:05"}]}]}`)
	p := Render(c, aclRouter())
	if len(p.Acl.Sets) != 2 || p.Acl.Sets[0].MAC != "aa:bb:cc:00:00:05" || len(p.Acl.Sets[0].Fixed) != 0 ||
		!reflect.DeepEqual(p.Acl.Sets[0].Rules, []string{"a", "b"}) || p.Acl.Sets[1].Fixed[0] != "192.168.10.20" {
		t.Fatalf("sets %+v", p.Acl.Sets)
	}
	s := aclSections(p)
	if get(s[2], "ipset") != "segap_acl_c1" || get(s[3], "ipset") != "segap_acl_c2" || get(s[4], "ipset") != "segap_acl_c1" {
		t.Fatalf("sections %+v", s)
	}
}

// An allow into the tailnet is routed and masqueraded like tailnet access; fw4 passes only what it allows.
func TestAclTailnetAllowIsRouted(t *testing.T) {
	c := aclConfig(t, nil, `{"rules":[
	 {"id":"t","action":"allow","src":[{"group":"g2","mac":"aa:bb:cc:00:00:02"}],"dst":[{"tailnet":"100.101.1.7/32"}],"proto":"tcp","ports":["22"]},
	 {"id":"d","action":"deny","src":[{"group":"g3"}],"dst":[{"tailnet":"100.64.0.0/10"}]}]}`)
	p := Render(c, aclRouter())
	var rules []string
	for _, r := range p.Rules {
		if r.To == TsTailnet {
			rules = append(rules, strings.Join(r.Args(), " "))
		}
	}
	if !reflect.DeepEqual(rules, []string{"pref 902 to 100.64.0.0/10 iif br-sg-g2 lookup 52"}) {
		t.Fatalf("rules %v", rules)
	}
	if !strings.Contains(p.Nft, `oifname "tailscale0" ip saddr 192.168.20.0/24 masquerade`) {
		t.Fatalf("nft:\n%s", p.Nft)
	}
	for _, s := range p.Firewall {
		if strings.HasSuffix(s.Name, "_tailnet") {
			t.Fatalf("tailnet access rule %s: the share isn't tailnet access", s.Name)
		}
	}
}

// What an allow sends into a board that is the router passes SegAP's own check of private destinations; the LAN
// never reaches a link (or the reverse) once a share is in force.
func TestAclIntoABoardAndTheLan(t *testing.T) {
	c := aclConfig(t, map[string]string{"g1": `,"canReach":["u1"]`}, `{"rules":[
	 {"id":"a","action":"allow","src":[{"group":"g1"},{"group":"g2"}],"dst":[{"link":"u1","cidr":"192.168.150.0/24"}],"proto":"tcp","ports":["80"]},
	 {"id":"b","action":"allow","src":[{"cidr":"10.20.0.0/16"}],"dst":[{"link":"u1"}]},
	 {"id":"c","action":"deny","src":[{"group":"g3"}],"dst":[{"link":"u1"}]}]}`)
	p := Render(c, aclRouter())
	for _, want := range []string{
		"\t\tiifname \"br-sg-g1\" ip daddr { 192.168.172.0/24, 192.168.150.0/24 } return\n\t\tiifname \"br-sg-g2\" ip daddr { 192.168.172.0/24, 192.168.150.0/24 } return\n" +
			"\t\tip saddr 10.20.0.0/16 ip daddr { 192.168.172.0/24, 192.168.150.0/24 } return\n",
		"\t\tiifname \"eth1\" oifname \"br-lan\" counter drop\n\t\tiifname \"br-lan\" oifname \"eth1\" counter drop\n",
	} {
		if !strings.Contains(p.Nft, want) {
			t.Fatalf("missing\n%s\nin\n%s", want, p.Nft)
		}
	}
	if strings.Contains(p.Nft, "br-sg-g3\" ip daddr") {
		t.Fatal("a deny opened usb_out")
	}
}

func TestAclLimit(t *testing.T) {
	var rules []string
	for i := 0; i < MaxAclSections+2; i++ {
		rules = append(rules, fmt.Sprintf(`{"id":"r%d","action":"deny","src":[{"group":"g1"}],"dst":[{"cidr":"10.%d.%d.0/24"}]}`, i, i/256, i%256))
	}
	p := Render(aclConfig(t, nil, `{"rules":[`+strings.Join(rules, ",")+`]}`), aclRouter())
	if p.Acl.Sections != MaxAclSections || len(aclSections(p)) != MaxAclSections || len(p.Acl.Skipped) != 2 ||
		p.Acl.Skipped[0] != fmt.Sprintf("r%d: over this router's limit of %d access rules", MaxAclSections, MaxAclSections) {
		t.Fatalf("%d sections, skipped %v", p.Acl.Sections, p.Acl.Skipped)
	}
}

func TestNoAclNoChange(t *testing.T) {
	c := aclConfig(t, nil, `null`)
	p := Render(c, aclRouter())
	if p.Acl != nil || len(aclSections(p)) != 0 || strings.Contains(p.Nft, "oifname \"br-lan\" counter drop\n\t\tiifname \"br-lan\" oifname \"eth1\"") {
		t.Fatal("a plan without a share has its parts")
	}
	// An empty share: reported, nothing rendered.
	p = Render(aclConfig(t, nil, `{"rev":"3","rules":[]}`), aclRouter())
	if p.Acl == nil || p.Acl.Rev != "3" || p.Acl.Rules != 0 || len(aclSections(p)) != 0 {
		t.Fatalf("%+v", p.Acl)
	}
}

func TestAclNamesFitFw4(t *testing.T) {
	if n := AclName(MaxAclSections); len(n) > 31 || !strings.HasPrefix(n, "segap_") {
		t.Fatal(n)
	}
	if n := AclSetName(MaxAclSections); len(n) > 31 || !strings.HasPrefix(n, "segap_acl_c") || strings.HasPrefix(AclName(1), "segap_acl_c") {
		t.Fatal(n)
	}
}

// The golden case's report (the lite edition checks the same list: test/lite/unit.lua).
var aclBasicSkipped = []string{
	"r8: network g4 is switched off",
	"r8: network g9 isn't on this router",
	"r9: the internet can't be a source",
	"r9: the router itself can't be a source",
	"r10: both sides are on network g1: its devices reach each other directly, not through the firewall",
	"r12: neither side is a network or HaLow link of this router",
	"r14: the part of 192.168.16.0/20 outside this router's networks and links is left out",
}

func TestAclGoldenReport(t *testing.T) {
	dir := filepath.Join("..", "..", "testdata", "golden", "acl-basic")
	data, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	c, err := config.Parse(data)
	if err != nil {
		t.Fatal(err)
	}
	si, err := LoadSysInfo(filepath.Join(dir, "sysinfo.json"))
	if err != nil {
		t.Fatal(err)
	}
	p := Render(c, si)
	if p.Acl.Rev != "7.3f2a" || p.Acl.Rules != 14 || p.Acl.Sections != 16 || !reflect.DeepEqual(p.Acl.Skipped, aclBasicSkipped) {
		t.Fatalf("rev %q rules %d sections %d skipped:\n%s", p.Acl.Rev, p.Acl.Rules, p.Acl.Sections, strings.Join(p.Acl.Skipped, "\n"))
	}
}
