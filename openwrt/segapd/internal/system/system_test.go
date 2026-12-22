package system

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

func sample(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "testdata", "samples", name))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestTokens(t *testing.T) {
	cases := map[string][]string{
		`'a'`:                     {"a"},
		`'wan' 'wan6' 'wwan'`:     {"wan", "wan6", "wwan"},
		`'it'\''s'`:               {"it's"},
		`''`:                      {""},
		`<masked>`:                {"<masked>"},
		`"dq \" x"`:               {`dq " x`},
		`wireless.x.ssid='a b'`:   {"wireless.x.ssid=a b"},
		`'36,40,44,48'`:           {"36,40,44,48"},
		`'Ada'\''s "Net" ✓'`:      {`Ada's "Net" ✓`},
		`'pa$$ w0rd` + "`" + `x'`: {"pa$$ w0rd`x"},
	}
	for in, want := range cases {
		if got := Tokens(in); !reflect.DeepEqual(got, want) {
			t.Errorf("Tokens(%s) = %q, want %q", in, got, want)
		}
	}
}

func TestParseUCIShowWireless(t *testing.T) {
	secs := ParseUCIShow(sample(t, "mt1300-uci-wireless.txt"))
	byName := map[string]*UCISection{}
	for _, s := range secs {
		byName[s.Name] = s
	}
	if byName["radio1"].Get("channels") != "36,40,44,48" || byName["radio1"].Get("htmode") != "VHT80" {
		t.Fatalf("radio1: %+v", byName["radio1"])
	}
	if byName["sta"].Get("mode") != "sta" || byName["sta"].Get("ifname") != "wlan-sta0" {
		t.Fatalf("sta: %+v", byName["sta"])
	}
	radios := RadiosFromUCI(secs)
	want := []render.Radio{
		{Name: "radio0", Band: "2g", Channel: "auto", Htmode: "HT40"},
		{Name: "radio1", Band: "5g", Channel: "44", Htmode: "VHT80", Ifaces: []render.WifiIface{{Section: "sta", Mode: "sta", Ifname: "wlan-sta0", Network: "wwan"}}},
	}
	if !reflect.DeepEqual(radios, want) {
		t.Fatalf("radios:\n%+v\nwant\n%+v", radios, want)
	}
}

func TestUCIStoreRoundTrip(t *testing.T) {
	u := NewUCIStore(sample(t, "mt1300-uci-wireless.txt"))
	batch := strings.Join([]string{
		"set wireless.segap_ap_2g=wifi-iface",
		"set wireless.segap_ap_2g.device='radio0'",
		"set wireless.segap_ap_2g.ssid=" + render.Quote(`Ada's "Net" ✓`),
		"set wireless.segap_ap_2g.key=" + render.Quote("it's a 'secret'"),
		"add_list wireless.segap_ap_2g.maclist='aa:bb:cc:dd:ee:01'",
		"add_list wireless.segap_ap_2g.maclist='aa:bb:cc:dd:ee:02'",
		"set wireless.radio0.channel='6'",
		"commit wireless",
	}, "\n")
	if err := u.Batch(batch); err != nil {
		t.Fatal(err)
	}
	// What uci show prints parses back to the same values.
	var ap *UCISection
	for _, s := range ParseUCIShow(u.Show("wireless")) {
		if s.Name == "segap_ap_2g" {
			ap = s
		}
	}
	if ap == nil || ap.Get("ssid") != `Ada's "Net" ✓` || ap.Get("key") != "it's a 'secret'" ||
		!reflect.DeepEqual(ap.Opts["maclist"], []string{"aa:bb:cc:dd:ee:01", "aa:bb:cc:dd:ee:02"}) {
		t.Fatalf("%+v", ap)
	}
	if err := u.Batch("delete wireless.radio0.txpower"); err == nil {
		t.Fatal("deleting a missing option must fail, as in uci")
	}
	if err := u.Batch("set wireless.nosuch.x='1'"); err == nil {
		t.Fatal("setting an option of a missing section must fail")
	}
	if err := u.Batch("delete wireless.segap_ap_2g"); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(u.Show("wireless"), "segap_") {
		t.Fatal("section not deleted")
	}
}

func fakeRouter(t *testing.T) *Fake {
	f := NewFake()
	f.UCI = NewUCIStore(sample(t, "mt1300-uci-wireless.txt"), sample(t, "mt1300-uci-firewall.txt"), sample(t, "mt1300-uci-network.txt"))
	f.Queries["ubus call network.interface dump"] = sample(t, "mt1300-iface-dump.json")
	f.Files["/var/etc/dnsmasq.conf.cfg01411c"] = []byte(sample(t, "mt1300-dnsmasq.conf"))
	return f
}

// The sysinfo segapd collects from the GL-MT1300's outputs is the one the golden cases use.
func TestCollectSysInfoMT1300(t *testing.T) {
	si, err := CollectSysInfo(fakeRouter(t), nil)
	if err != nil {
		t.Fatal(err)
	}
	want, err := render.LoadSysInfo(filepath.Join("..", "..", "testdata", "golden", "one-group-2g", "sysinfo.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(si, want) {
		got, _ := json.MarshalIndent(si, "", "  ")
		exp, _ := json.MarshalIndent(want, "", "  ")
		t.Fatalf("collected:\n%s\nwant:\n%s", got, exp)
	}
	// Saved originals win over what UCI holds now (SegAP changed it).
	si, _ = CollectSysInfo(fakeRouter(t), map[string]render.RadioSettings{"radio0": {Channel: "1", Htmode: "HT20", Txpower: "10"}})
	if r := si.Radios[0]; r.Channel != "1" || r.Htmode != "HT20" || r.Txpower != "10" {
		t.Fatal(r)
	}
}

func TestInterfaceStatus(t *testing.T) {
	ifc, err := ParseInterfaceStatus("wwan", []byte(sample(t, "mt1300-iface-wwan.json")))
	if err != nil {
		t.Fatal(err)
	}
	want := render.Iface{Name: "wwan", Up: true, Device: "wlan-sta0", Gateway: "192.168.8.1", Default: true, Addrs: []string{"192.168.8.103/24"}}
	if !reflect.DeepEqual(ifc, want) {
		t.Fatalf("%+v", ifc)
	}
	f := fakeRouter(t)
	si, _ := CollectSysInfo(f, nil)
	f.Queries["ubus call network.interface.wan status"] = sample(t, "mt1300-iface-wan.json")
	if RefreshUplinks(f, si, []string{"wan"}) {
		t.Fatal("nothing changed but RefreshUplinks says so")
	}
	f.Queries["ubus call network.interface.wan status"] = `{"up": false, "l3_device": "", "ipv4-address": [], "route": []}`
	if !RefreshUplinks(f, si, []string{"wan"}) {
		t.Fatal("change not seen")
	}
	for _, i := range si.Interfaces {
		if i.Name == "wan" && (i.Up || i.Gateway != "") {
			t.Fatalf("%+v", i)
		}
	}
	// An interface that no longer exists reads as down.
	f.Queries["ubus call network.interface.wan status"] = sample(t, "mt1300-iface-wan.json")
	RefreshUplinks(f, si, []string{"wan"})
	delete(f.Queries, "ubus call network.interface.wan status")
	if !RefreshUplinks(f, si, []string{"wan"}) {
		t.Fatal("gone interface not seen")
	}
}

func TestParseIPRules(t *testing.T) {
	rules := ParseIPRules(sample(t, "mt1300-ip-rule.txt"))
	if len(rules) != 19 {
		t.Fatalf("%d rules", len(rules))
	}
	byPref := map[int]IPRule{}
	for _, r := range rules {
		byPref[r.Pref] = r
	}
	if r := byPref[1001]; r.Iif != "wan" || r.Table != "1" {
		t.Fatal(r)
	}
	if r := byPref[1100]; r.Table != "main" || !r.Suppress {
		t.Fatal(r)
	}
	if r := byPref[1370]; r.Table != "52" {
		t.Fatal(r)
	}
	// SegAP's own prefs sit before all of GL's (multi-WAN 1001+, Tailscale 1370).
	for _, r := range rules {
		if r.Pref >= render.MainPrefFirst && r.Pref <= render.PrefLast {
			t.Fatalf("GL uses SegAP's pref %d", r.Pref)
		}
		if r.Pref > 1 && r.Pref < render.PrefLast {
			t.Fatalf("rule %d comes before SegAP's", r.Pref)
		}
	}
}

func TestDnsmasqInfo(t *testing.T) {
	d := DnsmasqInfo(fakeRouter(t))
	if d.ConfDir != "/tmp/dnsmasq.d" || d.LeaseFile != "/tmp/dhcp.leases" || len(d.Interfaces) != 0 {
		t.Fatal(d)
	}
	d = ParseDnsmasqConf("conf-dir=/tmp/dnsmasq.x.d,*.conf\ninterface=br-lan\ninterface=lo\ndhcp-leasefile=/tmp/x.leases\n")
	if d.ConfDir != "/tmp/dnsmasq.x.d" || d.LeaseFile != "/tmp/x.leases" || !reflect.DeepEqual(d.Interfaces, []string{"br-lan"}) {
		t.Fatal(d)
	}
	// The grep the lead took on the router says the same.
	if !strings.Contains(sample(t, "mt1300-dnsmasq-grep.txt"), "conf-dir=/tmp/dnsmasq.d") {
		t.Fatal("sample changed")
	}
}

func TestParseLeases(t *testing.T) {
	l := ParseLeases(sample(t, "mt1300-leases.txt") + "garbage line\n1 zz:zz 1.2.3.4 x *\n")
	if len(l) != 2 {
		t.Fatalf("%+v", l)
	}
	if l[0].IP != "10.211.2.137" || l[0].Hostname != "" || l[1].Hostname != "GL-AR300M" || l[1].Expiry != 1797980504 {
		t.Fatalf("%+v", l)
	}
}

func TestFakeRecordsShell(t *testing.T) {
	f := NewFake()
	_ = f.Exec("ip", "link", "add", "name", "br-sg-g1", "type", "bridge")
	_ = f.WriteFile("/proc/sys/net/ipv6/conf/br-sg-g1/disable_ipv6", []byte("1"))
	_ = f.Exec("logger", "it's")
	want := "ip link add name br-sg-g1 type bridge\necho 1 > /proc/sys/net/ipv6/conf/br-sg-g1/disable_ipv6\nlogger 'it'\\''s'\n"
	if f.Changes() != want {
		t.Fatalf("%q", f.Changes())
	}
	if !Exists(f, "/sys/class/net/br-sg-g1") {
		t.Fatal("bridge not simulated")
	}
}

func TestLoggedLogsChangesOnly(t *testing.T) {
	var lines []string
	l := Logged{System: NewFake(), Logf: func(f string, a ...any) { lines = append(lines, fmt.Sprintf(f, a...)) }}
	_, _ = l.Query("uci", "-q", "show", "wireless")
	_ = l.Exec("wifi", "reload", "radio0")
	_ = l.ExecInput("a\nb\n", "uci", "batch")
	_ = l.WriteFile("/proc/sys/net/ipv4/ip_forward", []byte("1"))
	_ = l.WriteFile("/tmp/x", []byte("12345"))
	want := []string{"run: wifi reload radio0", "run: uci batch (2 input lines)", "write: /proc/sys/net/ipv4/ip_forward = 1", "write: /tmp/x (5 bytes)"}
	if !reflect.DeepEqual(lines, want) {
		t.Fatalf("%q", lines)
	}
}
