package compile

import (
	"encoding/hex"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

func golden(t *testing.T, name string) (*config.Config, *render.SysInfo, Options) {
	t.Helper()
	dir := filepath.Join(goldenDir, name)
	return loadConfig(t, dir), loadSysInfo(t, dir), loadOptions(t, dir)
}

func file(p *render.Plan, path string) string {
	if p.Os != nil {
		for _, f := range p.Os.Files {
			if f.Path == path {
				return f.Text
			}
		}
	}
	return ""
}

func allText(p *render.Plan) string {
	if p.Os == nil {
		return ""
	}
	s := p.Os.Fw
	for _, f := range p.Os.Files {
		s += f.Text
	}
	return s
}

func messages(p *render.Plan) string {
	var out []string
	for _, x := range p.Problems {
		out = append(out, x.Path+": "+x.Message)
	}
	return strings.Join(out, "\n")
}

// Every config the routers' golden cases hold compiles here too: no option of the renderer's is unknown.
func TestRouterConfigsCompile(t *testing.T) {
	_, _, o := golden(t, "two-radios")
	ran := 0
	for _, name := range goldenCases(t, routerDir) {
		t.Run(name, func(t *testing.T) {
			dir := filepath.Join(routerDir, name)
			c, si := loadConfig(t, dir), loadSysInfo(t, dir)
			// The router's own LAN and dnsmasq don't exist here.
			si.LanDevice = ""
			refused := len(config.Validate(c)) > 0
			p := plan(c, si, o)
			if refused {
				if p.Os != nil {
					t.Error("a config with problems was compiled")
				}
				return
			}
			if len(p.Problems) > 0 || p.Os == nil {
				t.Fatalf("problems:\n%s", messages(p))
			}
			ran++
			if len(p.Os.Radios) != len(c.EffectiveBands()) && len(p.Groups) > 0 {
				t.Errorf("%d access points for the bands %v", len(p.Os.Radios), c.EffectiveBands())
			}
			for _, s := range p.Firewall {
				if n := optionOf(s, "name"); strings.HasPrefix(n, "SegAP ACL ") && !strings.Contains(p.Os.Fw, `comment "`+n+`"`) {
					t.Errorf("%s (%s) is not in the firewall", s.Name, n)
				}
			}
		})
	}
	if ran < 15 {
		t.Errorf("only %d router configs were compiled", ran)
	}
}

// What compile doesn't know is refused, whichever part of the plan it is in.
func TestUnknownIsAProblem(t *testing.T) {
	sec := func(cfg, name, typ string, opts ...render.Opt) render.Section {
		return render.Section{Config: cfg, Name: name, Type: typ, Opts: opts}
	}
	opt := func(name string, v ...string) render.Opt { return render.Opt{Name: name, Values: v} }
	add := func(typ, name string, o render.Opt) func(*render.Plan) {
		return func(p *render.Plan) {
			for _, list := range [][]render.Section{p.Firewall, p.Wireless} {
				for i := range list {
					if list[i].Type == typ && (name == "" || list[i].Name == name) {
						list[i].Opts = append(append([]render.Opt{}, list[i].Opts...), o)
						return
					}
				}
			}
			t.Fatalf("no %s %s", typ, name)
		}
	}
	fw := func(s render.Section) func(*render.Plan) {
		return func(p *render.Plan) { p.Firewall = append(p.Firewall, s) }
	}
	for name, change := range map[string]func(*render.Plan){
		"rule option":        add("rule", "", opt("limit", "10/second")),
		"rule target":        add("rule", "", opt("target", "NOTRACK")),
		"rule family":        add("rule", "", opt("family", "ipv6")),
		"icmp type":          add("rule", "segap_r_g1_ping", opt("icmp_type", "redirect")),
		"zone option":        add("zone", "", opt("mtu_fix", "1")),
		"zone policy":        add("zone", "", opt("input", "ACCEPT")),
		"forwarding option":  add("forwarding", "", opt("family", "ipv4")),
		"forwarding dest":    add("forwarding", "", opt("dest", "lan")),
		"forwarding src":     add("forwarding", "", opt("src", "lan")),
		"firewall section":   fw(sec("firewall", "segap_x", "redirect", opt("src", "wan"))),
		"other config":       fw(sec("network", "segap_x", "rule")),
		"rule source":        fw(sec("firewall", "x", "rule", opt("src", "lan"), opt("proto", "all"), opt("target", "ACCEPT"))),
		"rule from anywhere": fw(sec("firewall", "x", "rule", opt("src", "*"), opt("proto", "all"), opt("target", "ACCEPT"))),
		"rule to anywhere":   fw(sec("firewall", "x", "rule", opt("src", "sg_g1"), opt("dest", "*"), opt("proto", "all"), opt("target", "ACCEPT"))),
		"rule protocol":      fw(sec("firewall", "x", "rule", opt("src", "sg_g1"), opt("proto", "sctp"), opt("target", "ACCEPT"))),
		"ports of icmp":      fw(sec("firewall", "x", "rule", opt("src", "sg_g1"), opt("proto", "icmp"), opt("dest_port", "1"), opt("target", "ACCEPT"))),
		"ports":              fw(sec("firewall", "x", "rule", opt("src", "sg_g1"), opt("proto", "tcp"), opt("dest_port", "!22"), opt("target", "ACCEPT"))),
		"client set":         fw(sec("firewall", "x", "rule", opt("src", "sg_g1"), opt("dest", "sg_g3"), opt("ipset", "other"), opt("proto", "all"), opt("target", "ACCEPT"))),
		"ipset option":       fw(sec("firewall", "x", "ipset", opt("name", "x"), opt("timeout", "9"))),
		"access point":       add("wifi-iface", "", opt("ieee80211w", "2")),
		"access point value": add("wifi-iface", "", opt("encryption", "sae")),
		"wifi-vlan":          add("wifi-vlan", "", opt("network", "lan")),
		"wifi-station":       add("wifi-station", "", opt("mac", "02:00:00:00:00:09")),
		"wireless section":   func(p *render.Plan) { p.Wireless = append(p.Wireless, sec("wireless", "x", "wifi-iface")) },
		"dnsmasq line":       func(p *render.Plan) { p.Dnsmasq += "dhcp-script=/bin/true\n" },
		"radio option": func(p *render.Plan) {
			p.RadioOpts = append(p.RadioOpts, render.RadioOpt{Radio: "wlan1", Option: "noscan", Value: "1"})
		},
		"radio mode": func(p *render.Plan) {
			p.RadioOpts = append(p.RadioOpts, render.RadioOpt{Radio: "wlan1", Option: "htmode", Value: "EHT320"})
		},
		"radio": func(p *render.Plan) { p.Bands[0].Radio = "wlan7" },
	} {
		t.Run(name, func(t *testing.T) {
			c, si, o := golden(t, "vlan")
			Adapt(c, si, o)
			p := render.Render(c, si)
			change(p)
			Compile(c, si, p, o)
			if len(p.Problems) == 0 || p.Os != nil {
				t.Errorf("accepted (problems: %v)", p.Problems)
			}
		})
	}
}

// hostapdPSK reads one line of a password list as hostapd 2.10 does (hostapd_config_read_wpa_psk).
func hostapdPSK(line string) (vlan, password string) {
	rest := line
	for {
		rest = strings.TrimLeft(rest, " ")
		tok, after, _ := strings.Cut(rest, " ")
		rest = after
		k, v, isOpt := strings.Cut(tok, "=")
		if !isOpt {
			return vlan, rest // tok is the MAC address
		}
		if k == "vlanid" {
			vlan = v
		}
	}
}

func TestPasswordsAndNamesOfAnyCharacter(t *testing.T) {
	var pws []string
	for r := rune(32); r < 127; r++ {
		pws = append(pws, fmt.Sprintf("a%cbcdefg%c.", r, r))
		if r != ' ' {
			pws = append(pws, fmt.Sprintf("%c1234567%c", r, r))
		}
	}
	pws = append(pws, strings.Repeat("a", 63), "vlanid=3 keyid=x", "00:00:00:00:00:00 x")
	for _, mode := range []string{"vlan", "single"} {
		for _, pw := range pws {
			c, si, o := golden(t, mode)
			ifname := map[string]string{"vlan": "segap-5g", "single": "segap-2g"}[mode]
			c.SSID = strings.TrimSpace(pw)[:8] + "\xc3\xbc"
			c.Groups[0].Password = pw
			p := plan(c, si, o)
			if p.Os == nil {
				t.Fatalf("%q: %v %s", pw, config.Validate(c), messages(p))
			}
			lines := strings.Split(strings.TrimSuffix(file(p, PskFile(ifname)), "\n"), "\n")
			if want := map[string]int{"vlan": 3, "single": 1}[mode]; len(lines) != want {
				t.Fatalf("%q: %d lines in the password list", pw, len(lines))
			}
			if vlan, got := hostapdPSK(lines[0]); got != pw || mode == "vlan" && vlan != "1" || len(lines[0]) > 126 {
				t.Errorf("%q is read as %q on VLAN %q", pw, got, vlan)
			}
			if !strings.Contains(file(p, ApConf(ifname[6:])), "\nssid2="+hex.EncodeToString([]byte(c.SSID))+"\n") {
				t.Errorf("SSID %q is not in the config", c.SSID)
			}
		}
	}
}

// Whatever a config holds, none of its texts becomes a line of its own.
func TestNoInjectedLine(t *testing.T) {
	const evil = "evil-line=1"
	for _, sep := range []string{"\n", "\r\n", "\r", "\v", "\x00", "\u2028", strings.Repeat("x", 1023), strings.Repeat("x", 4095)} {
		for name, change := range map[string]func(*config.Config){
			"ssid":        func(c *config.Config) { c.SSID = "x" + sep + evil },
			"password":    func(c *config.Config) { c.Groups[0].Password = "password" + sep + evil },
			"name":        func(c *config.Config) { c.Groups[0].Name = "x" + sep + evil },
			"id":          func(c *config.Config) { c.Groups[0].ID = "x" + sep + evil },
			"gateway":     func(c *config.Config) { c.Groups[0].Gateway += sep + evil },
			"dhcp":        func(c *config.Config) { c.Groups[0].DhcpEnd += sep + evil },
			"dns":         func(c *config.Config) { c.Groups[0].DNS2 = "1.1.1.1" + sep + evil },
			"blocked":     func(c *config.Config) { c.BlockedMacs[0] += sep + evil },
			"fixed mac":   func(c *config.Config) { c.StaticLeases[0].MAC += sep + evil },
			"fixed ip":    func(c *config.Config) { c.StaticLeases[0].IP += sep + evil },
			"fixed label": func(c *config.Config) { c.StaticLeases[0].Label += sep + evil },
			"reach":       func(c *config.Config) { c.Groups[0].CanReach = []string{"g3" + sep + evil} },
			"uplink":      func(c *config.Config) { u := "wlan0" + sep + evil; c.Groups[0].Uplink = &u },
		} {
			c, si, o := golden(t, "vlan")
			change(c)
			if s := allText(plan(c, si, o)); strings.Contains(s, evil) {
				t.Errorf("%s with %q: the text got into a file", name, sep[:1])
			}
		}
	}
	// The device's facts are not the user's, but go into the same texts.
	for name, change := range map[string]func(*render.SysInfo, *Options){
		"country":   func(_ *render.SysInfo, o *Options) { o.Platform.Country = "US\n" + evil },
		"radio":     func(_ *render.SysInfo, o *Options) { o.Radios[1].Netdev = "wlan1\n" + evil },
		"interface": func(si *render.SysInfo, _ *Options) { si.Interfaces[0].Device = "wlan0\n" + evil },
	} {
		c, si, o := golden(t, "vlan")
		change(si, &o)
		if p := plan(c, si, o); p.Os != nil || len(p.Problems) == 0 {
			t.Errorf("%s with a line break was accepted", name)
		}
	}
}

// No network reaches the web page or SSH: in every chain for the device itself the ports are closed before any other
// rule than the one for replies.
func TestGuiAndSshStayClosed(t *testing.T) {
	chains := 0
	for _, name := range goldenCases(t, goldenDir) {
		c, si, o := golden(t, name)
		o.GuiPort, o.SshPorts = 9443, []int{22, 2222}
		p := plan(c, si, o)
		if p.Os == nil {
			continue
		}
		lines := strings.Split(p.Os.Fw, "\n")
		for i, l := range lines {
			if !strings.HasPrefix(l, "\tchain in_") {
				continue
			}
			chains++
			if lines[i+1] != "\t\tct state established,related goto ok" ||
				lines[i+2] != "\t\tmeta l4proto tcp ct original proto-dst { 22, 2222, 9443 } goto no" {
				t.Errorf("%s: %s begins with %q, %q", name, l, lines[i+1], lines[i+2])
			}
		}
		for _, z := range p.Firewall {
			if z.Type == "zone" && !strings.Contains(p.Os.Fw, "iifname \""+optionOf(z, "device")+"\" jump in_"+optionOf(z, "name")+"\n") {
				t.Errorf("%s: %s has no way into its chain", name, optionOf(z, "device"))
			}
		}
	}
	if chains < 20 {
		t.Errorf("only %d chains", chains)
	}
}

// Absent and true are open, only false closes.
func TestHomeNetwork(t *testing.T) {
	yes, no := true, false
	for name, v := range map[string]*bool{"absent": nil, "true": &yes, "false": &no} {
		c, si, o := golden(t, "home-open")
		c.Groups[0].UplinkLan = v
		fw := plan(c, si, o).Os.Fw
		_, chain, _ := strings.Cut(fw, "chain fw_sg_g1 {")
		chain, _, _ = strings.Cut(chain, "}")
		if got, want := strings.Contains(chain, "oifname @uplinks ip daddr @home4 goto no"), v == &no; got != want {
			t.Errorf("%s: closed = %v:\n%s", name, got, chain)
		}
	}
}

func radio(name string, change func(*platform.Radio)) platform.Radio {
	r := platform.Radio{Netdev: name, PermMAC: "02:00:00:00:00:0" + name[4:], Bus: "usb", ApVlan: true,
		Bands: map[string][]int{"2g": {1, 6, 11}, "5g": {36, 40, 44, 48}}}
	if change != nil {
		change(&r)
	}
	return r
}

func TestChoiceOfRadio(t *testing.T) {
	only := func(b string) func(*platform.Radio) {
		return func(r *platform.Radio) { delete(r.Bands, other(b)) }
	}
	builtin := func(used string) platform.Radio {
		return radio("wlan0", func(r *platform.Radio) { r.Bus, r.ApVlan, r.InUse = "sdio", false, used; only("2g")(r) })
	}
	dual, dual2 := radio("wlan1", nil), radio("wlan2", nil)
	weak := radio("wlan1", func(r *platform.Radio) { r.Weak = "is weak"; only("2g")(r) })
	for _, x := range []struct {
		name   string
		bands  []string
		radios []platform.Radio
		named  map[string]string
		own    int    // the channel a dual-band chip of the device is connected on
		want   string // "2g=wlan1 5g=wlan2"
	}{
		{"both, one radio", []string{"2g", "5g"}, []platform.Radio{builtin(""), dual}, nil, 0, "2g=wlan1"},
		{"both, one radio, own Wi-Fi only knows 2.4", []string{"2g", "5g"}, []platform.Radio{builtin("home"), dual}, nil, 0, "5g=wlan1"},
		{"both, one radio, own Wi-Fi on 2.4", []string{"2g", "5g"}, []platform.Radio{dual}, nil, 6, "5g=wlan1"},
		{"both, one radio, own Wi-Fi on 5", []string{"2g", "5g"}, []platform.Radio{dual}, nil, 44, "2g=wlan1"},
		{"both, one radio without 5, own Wi-Fi on 2.4", []string{"5g", "2g"}, []platform.Radio{builtin("home"), radio("wlan1", only("2g"))}, nil, 0, "2g=wlan1"},
		{"both, one radio, a dual-band chip that isn't connected", []string{"2g", "5g"},
			[]platform.Radio{radio("wlan0", func(r *platform.Radio) { r.Bus, r.ApVlan, r.InUse = "sdio", false, "home" }), dual}, nil, 0, "2g=wlan1"},
		{"both, one radio, own connections on both bands", []string{"2g", "5g"},
			[]platform.Radio{radio("wlan3", func(r *platform.Radio) { r.InUse, r.Channel = "x", 11 }), dual}, nil, 44, "5g=wlan1"},
		{"both, two radios", []string{"2g", "5g"}, []platform.Radio{dual2, dual}, nil, 0, "2g=wlan1 5g=wlan2"},
		{"one has no interface", []string{"2g", "5g"}, []platform.Radio{dual2, radio("wlan1", func(r *platform.Radio) { r.Netdev = "" })}, nil, 0, "2g=wlan2"},
		{"the named one has no interface", []string{"5g"}, []platform.Radio{radio("wlan1", func(r *platform.Radio) { r.Netdev = "" })},
			map[string]string{"5g": "02:00:00:00:00:01"}, 0, ""},
		{"both, one of them knows only 2.4", []string{"2g", "5g"}, []platform.Radio{dual, radio("wlan2", only("2g"))}, nil, 0, "2g=wlan2 5g=wlan1"},
		{"the built-in one is never taken unasked", []string{"2g"}, []platform.Radio{builtin("")}, nil, 0, ""},
		{"nor an adapter the device uses", []string{"2g"}, []platform.Radio{radio("wlan1", func(r *platform.Radio) { r.InUse = "home" })}, nil, 0, ""},
		{"nor one without VLANs", []string{"2g"}, []platform.Radio{radio("wlan1", func(r *platform.Radio) { r.ApVlan = false })}, nil, 0, ""},
		{"named", []string{"2g"}, []platform.Radio{builtin(""), dual}, map[string]string{"2g": "02-00-00-00-00-00"}, 0, "2g=wlan0"},
		{"one named, the other found", []string{"2g", "5g"}, []platform.Radio{builtin(""), dual}, map[string]string{"2g": "02:00:00:00:00:00"}, 0, "2g=wlan0 5g=wlan1"},
		{"named for both", []string{"2g", "5g"}, []platform.Radio{builtin("home"), dual},
			map[string]string{"2g": "02:00:00:00:00:01", "5g": "02:00:00:00:00:01"}, 0, "5g=wlan1"},
		{"the named one is unplugged", []string{"5g"}, []platform.Radio{dual}, map[string]string{"5g": "02:00:00:00:00:09"}, 0, ""},
		{"a weak one is the last choice", []string{"2g"}, []platform.Radio{weak, dual2}, nil, 0, "2g=wlan2"},
		{"but better than none", []string{"2g"}, []platform.Radio{weak}, nil, 0, "2g=wlan1"},
		{"and better than one band less", []string{"2g", "5g"}, []platform.Radio{weak, dual2}, nil, 0, "2g=wlan1 5g=wlan2"},
		{"two good ones, both bands", []string{"2g", "5g"}, []platform.Radio{weak, dual2, radio("wlan3", nil)}, nil, 0, "2g=wlan2 5g=wlan3"},
		{"a weak one that was named", []string{"2g"}, []platform.Radio{weak, dual2}, map[string]string{"2g": weak.PermMAC}, 0, "2g=wlan1"},
		{"no channel allowed", []string{"5g"}, []platform.Radio{radio("wlan1", func(r *platform.Radio) { r.Bands["5g"] = nil })}, nil, 0, ""},
	} {
		t.Run(x.name, func(t *testing.T) {
			if x.own > 0 {
				x.radios = append(x.radios, radio("wlan0", func(r *platform.Radio) { r.Bus, r.ApVlan, r.InUse, r.Channel = "sdio", false, "home", x.own }))
			}
			ch := choose(&config.Config{Bands: x.bands}, Options{Radios: x.radios, Platform: platform.Settings{Radios: x.named}})
			var got []string
			for _, b := range []string{"2g", "5g"} {
				r, ok := ch.radio[b]
				if ok {
					got = append(got, b+"="+r.Netdev)
				}
				if has(x.bands, b) && ok == (ch.why[b] != "") {
					t.Errorf("%s: radio %v, reason %q", b, ok, ch.why[b])
				}
			}
			if s := strings.Join(got, " "); s != x.want {
				t.Errorf("got %q, want %q (%v)", s, x.want, ch.why)
			}
		})
	}
}

// While SegAP runs, a choice of its own stays: another one would throw every device out.
func TestARunningChoiceStays(t *testing.T) {
	own := radio("wlan0", func(r *platform.Radio) { r.Bus, r.ApVlan, r.InUse, r.Channel = "sdio", false, "home", 6 })
	one, two := radio("wlan1", nil), radio("wlan2", nil)
	weak := func(r platform.Radio) platform.Radio { r.Weak = "is weak"; return r }
	for _, x := range []struct {
		name    string
		bands   []string
		radios  []platform.Radio
		named   map[string]string
		running map[string]string
		want    string
	}{
		{"one radio, the own Wi-Fi moved to 2.4", []string{"2g", "5g"}, []platform.Radio{own, one}, nil, map[string]string{"2g": one.PermMAC}, "2g=wlan1"},
		{"named for both", []string{"2g", "5g"}, []platform.Radio{own, one}, map[string]string{"2g": one.PermMAC, "5g": one.PermMAC},
			map[string]string{"2g": one.PermMAC}, "2g=wlan1"},
		{"a second adapter", []string{"2g", "5g"}, []platform.Radio{one, two}, nil, map[string]string{"5g": one.PermMAC}, "2g=wlan2 5g=wlan1"},
		{"another one before it", []string{"5g"}, []platform.Radio{one, two}, nil, map[string]string{"5g": two.PermMAC}, "5g=wlan2"},
		{"a good one is plugged in beside a weak one", []string{"2g"}, []platform.Radio{weak(one), two}, nil, map[string]string{"2g": one.PermMAC}, "2g=wlan2"},
		{"a weak one beside a good one", []string{"2g"}, []platform.Radio{weak(one), two}, nil, map[string]string{"2g": two.PermMAC}, "2g=wlan2"},
		{"two weak ones", []string{"2g"}, []platform.Radio{weak(one), weak(two)}, nil, map[string]string{"2g": two.PermMAC}, "2g=wlan2"},
		{"the band isn't wanted any more", []string{"5g"}, []platform.Radio{one}, nil, map[string]string{"2g": one.PermMAC}, "5g=wlan1"},
		{"a profile was saved meanwhile", []string{"2g"}, []platform.Radio{radio("wlan1", func(r *platform.Radio) { r.InUse = "home" })}, nil,
			map[string]string{"2g": one.PermMAC}, "2g=wlan1"},
		{"a connection was made on it", []string{"2g"}, []platform.Radio{radio("wlan1", func(r *platform.Radio) { r.InUse, r.Channel = "home", 1 })}, nil,
			map[string]string{"2g": one.PermMAC}, ""},
	} {
		ch := choose(&config.Config{Bands: x.bands}, Options{Radios: x.radios, Platform: platform.Settings{Radios: x.named}, Running: x.running})
		var got []string
		for _, b := range []string{"2g", "5g"} {
			if r, ok := ch.radio[b]; ok {
				got = append(got, b+"="+r.Netdev)
			}
		}
		if s := strings.Join(got, " "); s != x.want {
			t.Errorf("%s: %q, want %q", x.name, s, x.want)
		}
	}
}

func TestChannelAndWidth(t *testing.T) {
	all5 := config.Channels5
	for _, x := range []struct {
		band         string
		own, auto    int
		width        int
		allowed      []int
		wantCh, want int // channel, width that fits
	}{
		{"2g", 0, 0, 20, []int{1, 6, 11}, 1, 20},
		{"2g", 1, 0, 20, []int{1, 6, 11}, 6, 20},
		{"2g", 6, 0, 20, []int{1, 6, 11}, 1, 20},
		{"2g", 3, 0, 20, []int{1, 6, 11}, 11, 20},
		{"2g", 40, 0, 20, []int{1, 6, 11}, 1, 20},
		{"2g", 0, 11, 20, []int{1, 6, 11}, 11, 20},
		{"2g", 0, 13, 20, []int{1, 6, 11}, 1, 20}, // the caller's isn't allowed
		{"5g", 0, 0, 80, all5, 36, 80},
		{"5g", 44, 0, 80, all5, 149, 80},
		{"5g", 0, 0, 80, []int{36, 149, 153, 157, 161}, 149, 80}, // the one that can be wide
		{"5g", 0, 0, 80, []int{36, 40}, 36, 40},
		{"5g", 0, 0, 80, []int{165}, 165, 20},
	} {
		k := &compiler{o: Options{Auto: map[string]int{x.band: x.auto}}, own: []int{x.own}}
		if x.own == 0 {
			k.own = nil
		}
		ch := k.autoChannel(x.band, x.allowed, x.width)
		w := x.width
		for w > 20 && !fits(x.band, ch, w, x.allowed) {
			w /= 2
		}
		if ch != x.wantCh || w != x.want {
			t.Errorf("%+v: channel %d, %d MHz", x, ch, w)
		}
	}
	for ch, want := range map[int]int{36: 1, 40: -1, 44: 1, 48: -1, 149: 1, 153: -1, 157: 1, 161: -1, 165: 0} {
		if got := second("5g", ch, all5); got != want {
			t.Errorf("second channel of %d: %d, want %d", ch, got, want)
		}
	}
	for ch, want := range map[int]int{36: 42, 48: 42, 52: 58, 149: 155, 161: 155, 165: 0} {
		if got := block80(ch); got != want {
			t.Errorf("80 MHz block of %d: %d, want %d", ch, got, want)
		}
	}
}

// Two connections of the device: the channel that is far from both.
func TestAutoChannelBesideTwo(t *testing.T) {
	k := &compiler{own: []int{1, 40, 6}}
	if ch := k.autoChannel("2g", []int{1, 6, 11}, 20); ch != 11 {
		t.Error(ch)
	}
	if ch := k.autoChannel("5g", config.Channels5, 80); ch != 149 {
		t.Error(ch)
	}
}

// What a radio is said to take is a warning, not hostapd's limit.
func TestClientLimitIsAWarning(t *testing.T) {
	c, si, o := golden(t, "vlan")
	c.MaxClients = 9
	o.Radios[1].ClientLimit = 7
	p := plan(c, si, o)
	if !strings.Contains(file(p, ApConf("5g")), "\nmax_num_sta=9\n") || !strings.Contains(strings.Join(p.Warnings, "\n"), "about 7 devices") {
		t.Errorf("%q", p.Warnings)
	}
}

// An adapter that is known as a bad access point is taken when it is chosen, and the plan says so, in the same words as the device's page.
func TestAWeakAdapterIsAWarning(t *testing.T) {
	c, si, o := golden(t, "vlan")
	if p := plan(c, si, o); strings.Contains(strings.Join(p.Warnings, "\n"), "The Wi-Fi adapter") {
		t.Errorf("without one: %q", p.Warnings)
	}
	o.Radios[1].Driver, o.Radios[1].Weak = "rtl8192cu", "often starts badly"
	p := plan(c, si, o)
	n := 0
	for _, w := range p.Warnings {
		if w == o.Radios[1].WeakText() {
			n++
		}
	}
	if n != 1 || p.Os == nil || !strings.HasSuffix(o.Radios[1].WeakText(), " (rtl8192cu) often starts badly") {
		t.Errorf("%d times %q in %q", n, o.Radios[1].WeakText(), p.Warnings)
	}
	o.Radios = append(o.Radios, platform.Radio{Netdev: "wlan9", PermMAC: "02:00:00:00:00:99", Driver: "mt7921u", Weak: "is bad", Bus: "usb", ApVlan: true})
	if p := plan(c, si, o); strings.Contains(strings.Join(p.Warnings, "\n"), "wlan9") {
		t.Errorf("one that isn't used: %q", p.Warnings)
	}
}

// What the Wi-Fi manager needs of the radio beside hostapd's files.
func TestOsRadio(t *testing.T) {
	c, si, o := golden(t, "vlan")
	c.TxPower = 11
	o.Radios[1].PermMAC = "02-00-00-00-00-11"
	r := plan(c, si, o).Os.Radios[0]
	if r.MAC != "02:00:00:00:00:11" || r.TxPower != 11 {
		t.Errorf("%+v", r)
	}
	c, si, o = golden(t, "vlan")
	c.TxPower = 0
	if r := plan(c, si, o).Os.Radios[0]; r.TxPower != 0 {
		t.Errorf("%+v", r)
	}
}

func TestFixedChannelMustBeAllowed(t *testing.T) {
	c, si, o := golden(t, "vlan")
	c.Channel5 = 149
	o.Radios[1].Bands["5g"] = []int{36, 40, 44, 48}
	if p := plan(c, si, o); p.Os != nil || !strings.Contains(messages(p), "channel5: Channel 149 can't be used") {
		t.Errorf("problems: %s", messages(p))
	}
}

// Without the driver's word on wide channels hostapd gets none it might refuse.
func TestWidthNotKnown(t *testing.T) {
	c, si, o := golden(t, "vlan")
	w := 80
	c.Width5, o.Radios[1].Widths = &w, nil
	p := plan(c, si, o)
	conf := file(p, ApConf("5g"))
	if strings.Contains(conf, "ht_capab") || strings.Contains(conf, "80211ac") {
		t.Error(conf)
	}
	if !strings.Contains(strings.Join(p.Warnings, "\n"), "20 MHz wide, not 80") {
		t.Errorf("warnings: %q", p.Warnings)
	}
}

// "rebind protection" goes only when a network may see private addresses.
func TestDnsRebindProtection(t *testing.T) {
	no := false
	c, si, o := golden(t, "vlan")
	for _, g := range c.Groups {
		g.UplinkLan = &no
	}
	if s := file(plan(c, si, o), DnsConf); !strings.Contains(s, "\nbogus-priv\nstop-dns-rebind\n") {
		t.Errorf("all closed, but:\n%s", s)
	}
	c, si, o = golden(t, "access-policy")
	for _, g := range c.Groups {
		g.UplinkLan = &no
	}
	if s := file(plan(c, si, o), DnsConf); strings.Contains(s, "bogus-priv") {
		t.Error("the policy opens a private address, whose name can't be looked up")
	}
}

func TestAclElements(t *testing.T) {
	sets := []render.AclSet{{Name: "segap_acl_c1"}, {Name: "segap_acl_c2"}}
	want := "flush set inet sgfw segap_acl_c1\nadd element inet sgfw segap_acl_c1 { 192.168.10.20, 192.168.10.21 }\nflush set inet sgfw segap_acl_c2\n"
	if got := AclElements(sets, map[string][]string{"segap_acl_c1": {"192.168.10.20", "192.168.10.21"}}); got != want {
		t.Errorf("got\n%s", got)
	}
}

func TestLists(t *testing.T) {
	for in, want := range map[string]string{"80": "80", "80 443": "80,443", "9000-9010 9005 22 9010-9020": "22,9000-9020", "80 81": "80,81", "": "", "x": ""} {
		if got := strings.Join(portList(in), ","); got != want {
			t.Errorf("ports %q: %q, want %q", in, got, want)
		}
	}
	got := widestNets([]string{"10.1.0.0/16", "10.0.0.0/8", "10.0.0.0/8", "192.168.1.5", "192.168.1.0/24", "1.2.3.4/32"})
	if want := []string{"10.0.0.0/8", "192.168.1.0/24", "1.2.3.4/32"}; !reflect.DeepEqual(got, want) {
		t.Errorf("nets %v", got)
	}
}

// The same plan every time, also when the facts are adapted twice.
func TestDeterministic(t *testing.T) {
	for _, name := range goldenCases(t, goldenDir) {
		first := ""
		for i := 0; i < 5; i++ {
			c, si, o := golden(t, name)
			if i%2 == 1 {
				Adapt(c, si, o)
			}
			s := fmt.Sprint(outputs(c, si, plan(c, si, o)))
			if first == "" {
				first = s
			} else if s != first {
				t.Errorf("%s: differs between runs", name)
			}
		}
	}
}
