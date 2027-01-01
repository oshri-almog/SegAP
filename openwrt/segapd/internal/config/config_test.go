package config

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func group(id, gw string) *Group {
	pre := gw[:strings.LastIndexByte(gw, '.')]
	return &Group{
		ID: id, Name: strings.ToUpper(id), Password: "password-" + id, Gateway: gw, Prefix: 24,
		DhcpStart: pre + ".100", DhcpEnd: pre + ".200", LeaseHours: 12, Internet: true, DevicesSeeEachOther: true,
		DNS1: "1.1.1.1", DNS2: "8.8.8.8", CanReach: []string{}, Enabled: true,
	}
}

func cfg(groups ...*Group) *Config {
	c := Default()
	c.Groups = groups
	return c
}

func messages(ps []Problem) []string {
	var out []string
	for _, p := range ps {
		out = append(out, p.Message)
	}
	return out
}

func has(ps []Problem, sub string) bool {
	for _, p := range ps {
		if strings.Contains(p.Message, sub) {
			return true
		}
	}
	return false
}

func TestDefaultConfigIsValid(t *testing.T) {
	c := Default()
	if ps := Validate(c); len(ps) != 0 {
		t.Fatalf("default config has problems: %v", ps)
	}
	if c.SSID != "SegAP" || len(c.Groups) != 2 || c.Groups[1].DevicesSeeEachOther || c.Groups[1].LeaseHours != 2 {
		t.Fatalf("unexpected default: %+v", c)
	}
	if len(c.Profiles) != 1 || c.ActiveProfile != "p1" {
		t.Fatalf("default has no synced profile: %+v", c.Profiles)
	}
	if _, ok := NormalizeMAC(c.BSSID); !ok {
		t.Fatalf("default bssid %q", c.BSSID)
	}
	if c.Groups[0].Password == c.Groups[1].Password || len(c.Groups[0].Password) != 12 {
		t.Fatal("passwords not generated")
	}
}

func TestRoundTripKeepsUnknownKeys(t *testing.T) {
	in := `{"ssid":"Net","channel":11,"future":{"x":[1,2]},"groups":[{"id":"g1","name":"A","password":"password1",
	"gateway":"10.0.0.1","prefix":24,"dhcpStart":"10.0.0.10","dhcpEnd":"10.0.0.20","newGroupKey":"keep me","uplink":"wan"}],
	"staticLeases":[{"mac":"aa:bb:cc:dd:ee:ff","groupId":"g1","ip":"10.0.0.5","extra":true}],
	"profiles":[{"id":"p1","name":"Default","ssid":"Net","profileExtra":5}],"activeProfile":"p1",
	"usbLinks":[{"id":"u1","serial":"AABBCCDDEEFF","linkExtra":"x"},{"name":"no id: dropped"}],
	"bands":["2g","5g"],"location":{"lat":32.1,"lon":34.8}}`
	c, err := Parse([]byte(in))
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(c.Marshal(), &out); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(out["future"], map[string]any{"x": []any{1.0, 2.0}}) {
		t.Errorf("unknown top-level key lost: %v", out["future"])
	}
	g := out["groups"].([]any)[0].(map[string]any)
	if g["newGroupKey"] != "keep me" || g["uplink"] != "wan" {
		t.Errorf("group keys lost: %v", g)
	}
	if _, ok := g["uplinkStrict"]; ok {
		t.Error("an absent router field was written")
	}
	// Every app field is written with the app's default (ConfigStore.fromJson).
	if g["leaseHours"] != 12.0 || g["internet"] != true || g["dns1"] != "1.1.1.1" || g["dns2"] != "" || g["enabled"] != true {
		t.Errorf("group defaults: %v", g)
	}
	if out["staticLeases"].([]any)[0].(map[string]any)["extra"] != true {
		t.Error("lease key lost")
	}
	if out["profiles"].([]any)[0].(map[string]any)["profileExtra"] != 5.0 {
		t.Error("profile key lost")
	}
	links := out["usbLinks"].([]any)
	if len(links) != 1 || links[0].(map[string]any)["linkExtra"] != "x" || links[0].(map[string]any)["dns2"] != "8.8.8.8" {
		t.Errorf("links: %v", links)
	}
	if !reflect.DeepEqual(out["bands"], []any{"2g", "5g"}) || out["location"] == nil {
		t.Errorf("router fields: %v %v", out["bands"], out["location"])
	}
	if _, ok := out["width5"]; ok {
		t.Error("width5 written although absent")
	}
	if _, ok := out["engineMode"]; ok {
		t.Error("engineMode written although absent")
	}
	if out["maxClients"] != 10.0 || out["strictIsolation"] != true || out["iface"] != "swlan0" || out["wifiMode"] != "KEEP" {
		t.Errorf("top-level defaults: %v", out)
	}
	// A second round trip is stable.
	c2, _ := Parse(c.Marshal())
	if string(c2.Marshal()) != string(c.Marshal()) {
		t.Error("round trip not stable")
	}
}

func TestWrongTypesReadAsDefaults(t *testing.T) {
	c, err := Parse([]byte(`{"ssid":5,"channel":"6","hidden":"yes","groups":[{"id":"g1","prefix":"24","canReach":["g2",3]}],"blockedMacs":["a",1]}`))
	if err != nil {
		t.Fatal(err)
	}
	if c.SSID != "" || c.Channel != 6 || c.Hidden || c.Groups[0].Prefix != 24 || !reflect.DeepEqual(c.Groups[0].CanReach, []string{"g2"}) {
		t.Fatalf("%+v %+v", c, c.Groups[0])
	}
	if !reflect.DeepEqual(c.BlockedMacs, []string{"a"}) {
		t.Fatal(c.BlockedMacs)
	}
	if _, err := Parse([]byte(`[1]`)); err == nil {
		t.Fatal("an array is not a config")
	}
	if _, err := Parse([]byte(`{`)); err == nil {
		t.Fatal("bad JSON accepted")
	}
}

func TestEffectiveBands(t *testing.T) {
	c := Default()
	if !reflect.DeepEqual(c.EffectiveBands(), []string{"2g"}) {
		t.Fatal(c.EffectiveBands())
	}
	c.Band5 = true
	if !reflect.DeepEqual(c.EffectiveBands(), []string{"5g"}) {
		t.Fatal(c.EffectiveBands())
	}
	c.Bands = []string{"2g", "5g"}
	if !reflect.DeepEqual(c.EffectiveBands(), []string{"2g", "5g"}) {
		t.Fatal(c.EffectiveBands())
	}
}

func TestNormalizeSyncsProfiles(t *testing.T) {
	c, _ := Parse([]byte(`{"ssid":"New","channel":3,"bssid":"","groups":[],"bands":["5g"],
	"profiles":[{"id":"p1","name":"Home","ssid":"Old","extra":1},{"id":"p2","name":"Away","ssid":"Away"}],"activeProfile":"p1"}`))
	c.Normalize()
	if _, ok := NormalizeMAC(c.BSSID); !ok {
		t.Fatal("no bssid")
	}
	var out map[string]any
	_ = json.Unmarshal(c.Marshal(), &out)
	p := out["profiles"].([]any)
	p1 := p[0].(map[string]any)
	if p1["ssid"] != "New" || p1["channel"] != 3.0 || p1["extra"] != 1.0 || p1["name"] != "Home" || !reflect.DeepEqual(p1["bands"], []any{"5g"}) {
		t.Fatalf("profile in use not synced: %v", p1)
	}
	if p[1].(map[string]any)["ssid"] != "Away" {
		t.Fatal("other profile changed")
	}
	// No profiles: "Default" is made; an unknown activeProfile picks the first.
	c, _ = Parse([]byte(`{"ssid":"X","groups":[]}`))
	c.Normalize()
	if len(c.Profiles) != 1 || c.Profiles[0].Name != "Default" || c.ActiveProfile != "p1" {
		t.Fatal(c.Profiles)
	}
	c, _ = Parse([]byte(`{"ssid":"X","groups":[],"profiles":[{"id":"a","name":"A","ssid":"Y"}],"activeProfile":"zz"}`))
	c.Normalize()
	if c.ActiveProfile != "a" || c.Profiles[0].SSID() != "X" {
		t.Fatal(c.ActiveProfile, c.Profiles[0].SSID())
	}
}

// Ported from ModelTest.validationCatchesProblems / validationIfaceAndLeases.
func TestValidationCatchesProblems(t *testing.T) {
	a := group("g1", "192.168.10.1")
	b := group("g2", "192.168.10.1")
	b.Password = a.Password
	ps := Validate(cfg(a, b))
	if !has(ps, "overlapping") || !has(ps, "same password") {
		t.Fatal(messages(ps))
	}
	check := func(mut func(g *Group), sub string) {
		t.Helper()
		g := group("g1", "192.168.10.1")
		mut(g)
		var msgs []string
		for _, e := range GroupProblems(g) {
			msgs = append(msgs, e.msg)
		}
		if !strings.Contains(strings.Join(msgs, "|"), sub) {
			t.Errorf("want %q in %v", sub, msgs)
		}
	}
	check(func(g *Group) { g.Gateway = "192.168.10.150" }, "outside the DHCP range")
	check(func(g *Group) { g.DhcpEnd = "192.168.11.5" }, "inside")
	check(func(g *Group) { g.Gateway = "8.8.8.1" }, "private")
	check(func(g *Group) { g.Password = "short" }, "at least 8")
	check(func(g *Group) { g.Password = " leading space" }, "start or end with a space")
	check(func(g *Group) { g.DhcpStart = "192.168.10.0" }, "network or broadcast")
	check(func(g *Group) { g.LeaseHours = 169 }, "1-168")
	check(func(g *Group) { g.DNS2 = "1.2.3" }, "DNS 2")
	check(func(g *Group) { g.ExitNodeIP = "100.64.1.1"; g.DNS1 = "100.100.100.100" }, "public DNS")

	if ValidateSSID(strings.Repeat("x", 33)) == "" || ValidateSSID(strings.Repeat("שלום", 4)) != "" || ValidateSSID(strings.Repeat("שלום", 5)) == "" {
		t.Error("ssid byte length")
	}
	g := group("g1", "192.168.10.1")
	c := cfg(g)
	c.StaticLeases = []*StaticLease{{MAC: "aa:bb:cc:dd:ee:ff", GroupID: "g1", IP: "192.168.20.5"}}
	if !has(Validate(c), "outside") {
		t.Error("lease outside")
	}
	c.StaticLeases = []*StaticLease{{MAC: "aa:bb:cc:dd:ee:ff", GroupID: "g1", IP: "192.168.10.1"}}
	if !has(Validate(c), "gateway") {
		t.Error("lease on gateway")
	}
	// Android-only fields are ignored on the router.
	c = cfg(group("g1", "192.168.10.1"))
	for _, iface := range []string{"wlan0", "usb", "usb:0e:5e:a1:00:7c:31"} {
		c.Iface, c.BSSID, c.WifiMode = iface, "nope", "KEEP"
		if ps := Validate(c); len(ps) != 0 {
			t.Errorf("android-only fields checked: %v", ps)
		}
		if c2, err := Parse(c.Marshal()); err != nil || c2.Iface != iface {
			t.Errorf("iface %s not kept: %v", iface, err)
		}
	}
}

// Ported from ModelTest.aWholeConfigSavedAtOnceIsCheckedLikeEachEditorChecksItsPart.
func TestWholeConfigChecks(t *testing.T) {
	c := Default()
	off := *c.Groups[1]
	off.Enabled = false
	dup := off
	dup.ID = "g1"
	c2 := cfg(c.Groups[0], &dup)
	if !has(Validate(c2), "Duplicate network id g1") {
		t.Error("duplicate id of a switched-off network")
	}
	bad := off
	bad.ID = "G 2"
	if !has(Validate(cfg(c.Groups[0], &bad)), "bad internal id") {
		t.Error("bad id")
	}
	short := off
	short.Password = "short"
	if !has(Validate(cfg(c.Groups[0], &short)), "at least 8") {
		t.Error("switched-off network checked")
	}
	// Profiles: unique ids and names, a Wi-Fi name each (the one in use takes the config's own).
	c = Default()
	c.Profiles = append(c.Profiles, c.asProfile("p2", "Field", nil))
	if ps := Validate(c); len(ps) != 0 {
		t.Fatal(ps)
	}
	c.Profiles[1] = c.asProfile("p1", "Field", nil)
	if !has(Validate(c), "Duplicate profile id p1") {
		t.Error("duplicate profile id")
	}
	c.Profiles[1] = c.asProfile("p2", "default", nil)
	if !has(Validate(c), "already a profile with that name") {
		t.Error("duplicate profile name")
	}
	p := c.asProfile("p2", "Field", nil)
	p.raw.set("ssid", "")
	c.Profiles[1] = p
	if !has(Validate(c), "Profile Field: Network name is empty") {
		t.Error("profile ssid")
	}
	// All switched off (forStart).
	c = Default()
	c.Groups[0].Enabled, c.Groups[1].Enabled = false, false
	if !has(Validate(c), "All networks are switched off") {
		t.Error("all off")
	}
	// Reach.
	c = Default()
	c.Groups[0].CanReach = []string{"g9"}
	if !has(Validate(c), "no longer exists") {
		t.Error("unknown reach")
	}
	c.Groups[0].CanReach = []string{"g2"}
	if ps := Validate(c); len(ps) != 0 {
		t.Error(ps)
	}
	// Too many networks.
	var many []*Group
	for i := 1; i <= MaxGroups+1; i++ {
		many = append(many, group(fmt.Sprintf("g%d", i), fmt.Sprintf("192.168.%d.1", 10+i)))
	}
	if !has(Validate(cfg(many...)), "At most 8 networks") {
		t.Error("too many")
	}
}

func TestProblemPaths(t *testing.T) {
	g := group("g1", "192.168.10.1")
	g.Password = "x"
	c := cfg(group("g0", "192.168.20.1"), g)
	ps := Validate(c)
	if len(ps) != 1 || ps[0].Path != "groups[1].password" || ps[0].Message != "G1: Password must be at least 8 characters" {
		t.Fatal(ps)
	}
}

func usbBase() *Config {
	c := cfg(group("g1", "192.168.10.1"), group("g2", "192.168.20.1"))
	c.Groups[0].Name = "Home"
	return c
}

func rc32(id string, k int) *UsbLink {
	return &UsbLink{ID: id, Name: "RC32 " + id, Serial: fmt.Sprintf("AABBCCDDEE%02X", k), Mode: "RC32_ROUTER", Enabled: true,
		Gateway: fmt.Sprintf("10.48.%d.1", k), Prefix: 24, PeerIP: fmt.Sprintf("10.48.%d.2", k), DNS1: "1.1.1.1", DNS2: "8.8.8.8",
		Internet: true, CanReach: []string{}, RemoteSubnets: []string{}}
}

func phone(id string, k int) *UsbLink {
	l := rc32(id, k)
	l.Mode = "PHONE_ROUTER"
	return l
}

func usbErrs(links ...*UsbLink) []string {
	c := usbBase()
	c.UsbLinks = links
	var p problems
	validateUsbLinks(c, &p)
	return messages(p.list)
}

func contain(list []string, sub string) bool {
	return strings.Contains(strings.Join(list, "|"), sub)
}

// Ported from UsbLinkTest.alwaysRules / networksBehindTheRc32 / phoneRouterRules.
func TestUsbLinkRules(t *testing.T) {
	l := rc32("u1", 1)
	l.Name = " "
	if !contain(usbErrs(l), "u1: Name is empty") {
		t.Error("name")
	}
	l = rc32("u1", 1)
	l.Serial = "aabbccddeeff"
	if !contain(usbErrs(l), "serial") {
		t.Error("serial")
	}
	if !contain(usbErrs(rc32("U1", 1)), "bad internal id") || !contain(usbErrs(rc32("g1", 1)), "internal id g1 is used twice") {
		t.Error("ids")
	}
	a, b := rc32("u1", 1), rc32("u2", 2)
	a.Name, b.Name, b.Serial = "A", "B", a.Serial
	if got := usbErrs(a, b); !reflect.DeepEqual(got, []string{"A: is the same RC32 as B - each RC32 has one USB link"}) {
		t.Error(got)
	}
	var five []*UsbLink
	for i := 1; i <= 5; i++ {
		five = append(five, rc32(fmt.Sprintf("u%d", i), i))
	}
	if !contain(usbErrs(five...), "At most 4 USB links") || len(usbErrs(five[:4]...)) != 0 {
		t.Error("link count")
	}
	remote := func(link *UsbLink, s ...string) []string {
		link.RemoteSubnets = s
		return usbErrs(link)
	}
	if got := remote(rc32("u1", 1), "192.168.150.0/24", "10.20.0.0/16", "172.16.4.0/30"); len(got) != 0 {
		t.Error(got)
	}
	for _, tc := range []struct{ s, want string }{
		{"192.168.150.0", "is not a subnet"}, {"192.168.150.0/8", "/16 and /30"}, {"8.8.8.0/24", "private"},
		{"192.168.150.5/24", "(192.168.150.0/24)"}, {"192.168.10.0/24", "overlaps Home"},
	} {
		if got := remote(rc32("u1", 1), tc.s); len(got) != 1 || !strings.Contains(got[0], tc.want) {
			t.Errorf("%s: %v", tc.s, got)
		}
	}
	if !contain(remote(phone("u1", 1), "10.48.1.0/24"), "the link's own subnet") {
		t.Error("own subnet")
	}
	ok := phone("u1", 1)
	ok.Name = "Roof"
	if got := usbErrs(ok); len(got) != 0 {
		t.Fatal(got)
	}
	mut := func(f func(l *UsbLink)) []string {
		l := phone("u1", 1)
		l.Name = "Roof"
		f(l)
		return usbErrs(l)
	}
	if !contain(mut(func(l *UsbLink) { l.PeerIP = "10.48.2.2" }), "inside 10.48.1.0/24") ||
		!contain(mut(func(l *UsbLink) { l.PeerIP = "10.48.1.1" }), "the gateway") ||
		!contain(mut(func(l *UsbLink) { l.PeerIP = "" }), "RC32 address is not") ||
		!contain(mut(func(l *UsbLink) { l.Gateway, l.PeerIP = "192.168.10.2", "192.168.10.3" }), "Roof: subnet 192.168.10.0/24 overlaps Home") ||
		!contain(mut(func(l *UsbLink) { l.Gateway, l.PeerIP = "192.168.170.1", "192.168.170.2" }), "RC32 boards use") {
		t.Error("phone router rules")
	}
	if got := mut(func(l *UsbLink) { l.Mode, l.Gateway, l.PeerIP, l.DNS1 = "RC32_ROUTER", "", "", "x" }); len(got) != 0 {
		t.Error(got)
	}
	// Fixed IPs are for Wi-Fi networks only.
	c := usbBase()
	c.UsbLinks = []*UsbLink{phone("u1", 1)}
	c.StaticLeases = []*StaticLease{{MAC: "aa:bb:cc:dd:ee:ff", GroupID: "u1", IP: "10.48.1.5"}}
	if !has(Validate(c), "only for Wi-Fi networks") {
		t.Error("fixed IP on a link")
	}
	// Groups may reach links.
	c = usbBase()
	c.UsbLinks = []*UsbLink{rc32("u1", 1)}
	c.Groups[0].CanReach = []string{"u1"}
	if ps := Validate(c); len(ps) != 0 {
		t.Error(ps)
	}
}

func TestUsbWarnings(t *testing.T) {
	c := usbBase()
	c.Groups = append(c.Groups, group("g3", "192.168.178.1"))
	c.Groups[2].Name = "Lab"
	if len(UsbWarnings(c)) != 0 {
		t.Fatal("no link, no warning")
	}
	c.UsbLinks = []*UsbLink{phone("u1", 1)}
	if len(UsbWarnings(c)) != 0 {
		t.Fatal("phone router: no warning")
	}
	c.UsbLinks = []*UsbLink{rc32("u1", 1)}
	w := UsbWarnings(c)
	if len(w) != 1 || !strings.HasPrefix(w[0], "Lab: 192.168.178.0/24") {
		t.Fatal(w)
	}
}

func TestRouterFields(t *testing.T) {
	c := Default()
	c.Bands = []string{"5g", "5g"}
	if !has(Validate(c), "Bands must be") {
		t.Error("duplicate band")
	}
	c.Bands = []string{}
	if !has(Validate(c), "Bands must be") {
		t.Error("no band")
	}
	c = Default()
	w := 160
	c.Width5 = &w
	if !has(Validate(c), "20, 40 or 80") {
		t.Error("width")
	}
	c = Default()
	for _, u := range []string{"auto", "wan", "wwan", "tethering", "modem_1_1_2"} {
		u := u
		c.Groups[0].Uplink = &u
		if ps := Validate(c); len(ps) != 0 {
			t.Errorf("%s: %v", u, ps)
		}
	}
	for _, u := range []string{"lan", "loopback", "segap_x", "w an", "usb:u1"} {
		u := u
		c.Groups[0].Uplink = &u
		if len(Validate(c)) == 0 {
			t.Errorf("uplink %q accepted", u)
		}
	}
	c = Default()
	c.SSID = "bad\nname"
	if !has(Validate(c), "control characters") {
		t.Error("control characters")
	}
	c, _ = Parse(Default().Marshal())
	c.raw.set("location", map[string]float64{"lat": 32, "lon": 35})
	if ps := Validate(c); len(ps) != 0 {
		t.Error(ps)
	}
	c.raw.set("location", nil)
	if ps := Validate(c); len(ps) != 0 {
		t.Error(ps)
	}
	c.raw.set("location", "here")
	if !has(Validate(c), "Location") {
		t.Error("location")
	}
}

func TestIPv4Helpers(t *testing.T) {
	for _, s := range []string{"1.2.3", "01.2.3.4", "1.2.3.256", "a.b.c.d", " ", "1.2.3.4.5"} {
		if ValidIPv4(s) {
			t.Errorf("%q valid", s)
		}
	}
	if v, ok := ParseIPv4(" 10.0.0.1 "); !ok || FormatIPv4(v) != "10.0.0.1" {
		t.Error("trim")
	}
	ip, p, ok := ParseCIDR("192.168.1.7/24")
	if !ok || p != 24 || FormatIPv4(Network(ip, p)) != "192.168.1.0" || FormatIPv4(Broadcast(ip, p)) != "192.168.1.255" {
		t.Error("cidr")
	}
	if m, ok := NormalizeMAC("AA-BB-CC-DD-EE-FF"); !ok || m != "aa:bb:cc:dd:ee:ff" {
		t.Error("mac")
	}
	if _, ok := NormalizeMAC("aa:bb:cc:dd:ee"); ok {
		t.Error("short mac")
	}
	for i := 0; i < 50; i++ {
		m := RandomLocalMAC()
		var b0 int
		fmt.Sscanf(m[:2], "%x", &b0)
		if _, ok := NormalizeMAC(m); !ok || b0&3 != 2 {
			t.Fatalf("random mac %s", m) // locally administered, unicast
		}
	}
	pub, _ := ParseIPv4("1.1.1.1")
	priv, _ := ParseIPv4("100.100.100.100")
	if !IsPublic(pub) || IsPublic(priv) {
		t.Error("public")
	}
}

// keepWidth24 is written only when on, and goes with the profile it belongs to.
func TestKeepWidth24(t *testing.T) {
	c, err := Parse([]byte(`{"ssid":"S","channel":0,"keepWidth24":true,"activeProfile":"p1","profiles":[
		{"id":"p1","name":"A","ssid":"S","channel":0,"keepWidth24":true},{"id":"p2","name":"B","ssid":"T","channel":6}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if !c.KeepWidth24 || !strings.Contains(string(c.Marshal()), `"keepWidth24": true`) {
		t.Fatalf("lost: %s", c.Marshal())
	}
	b, err := c.SelectProfile("p2")
	if err != nil {
		t.Fatal(err)
	}
	if b.KeepWidth24 || b.Channel != 6 {
		t.Fatalf("profile p2 took p1's radio: %+v", b)
	}
	a, err := b.SelectProfile("p1")
	if err != nil || !a.KeepWidth24 || a.Channel != 0 {
		t.Fatalf("back to p1: %v %+v", err, a)
	}
}
