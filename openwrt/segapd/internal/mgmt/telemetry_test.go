package mgmt

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

func p64(v int64) *int64 { return &v }
func pint(v int) *int    { return &v }

func TestBuildTelFollowsTheSchema(t *testing.T) {
	cfg, err := config.Parse([]byte(`{"ssid":"Depot","activeProfile":"p1","location":{"lat":32.1,"lon":34.8},
		"groups":[{"id":"g1","name":"Home"},{"id":"g2","name":"Guests","exitNodeIp":"100.64.0.9","internet":true}]}`))
	if err != nil {
		t.Fatal(err)
	}
	st := status.Status{State: "running", Running: true,
		Clients: []status.Client{{MAC: "aa:bb:cc:dd:ee:ff", Group: "g1", IP: "192.168.10.23", Hostname: "laptop", Band: "2g", RSSI: pint(-52),
			TxRate: p64(72200), RxRate: p64(65000), TxBytes: p64(54000), RxBytes: p64(1200), ConnectedSec: 60}},
		Radios:    []status.Radio{{Radio: "radio0", Band: "2g", Channel: 6, Up: true}},
		Tailscale: &ts.Info{Storage: &ts.Storage{Path: "/mnt/sda1", FreeMB: 28904}},
		Warnings:  []string{"Guests: its devices are not kept apart"},
	}
	var many []render.Iface
	for i := 0; i < 20; i++ {
		many = append(many, render.Iface{Name: fmt.Sprintf("modem_%d", i), Up: true})
	}
	in := TelInputs{
		NowMs: 1765300060000, ConfigRev: "9f2c", Config: cfg, Status: st,
		Links: []usb.LinkTelemetry{{ID: "u1", Serial: "0E5EA100DD60", Name: "RC32 DD60", Mode: "RC32_ROUTER", Enabled: true, Iface: "usb0",
			Peer: "192.168.172.1", OwnIP: "192.168.172.100", Up: true, Status: json.RawMessage(`{"fw":"1.8.1"}`), StatusAt: 1765300058000,
			Clients: json.RawMessage(`[1]`), ClientsAt: 1765300058000}},
		Nodes: map[string]*ts.NodeStatus{"g2": {State: "NeedsLogin", Hostname: "segap-guests", AuthURL: "https://login.tailscale.com/a/x",
			Exit: &ts.ExitState{IP: "100.64.0.9", Name: "exit-1", Online: true}, Version: "1.106.6", MemMB: 24.5, NodeID: "nAbC123CNTRL",
			Error: strings.Repeat("e", 500)}},
		Radios: []render.Radio{{Name: "radio0", Band: "2g", Channel: "6"}, {Name: "radio1", Band: "5g", Channel: "auto",
			Ifaces: []render.WifiIface{{Section: "sta", Mode: "sta"}}}},
		Ifaces: append([]render.Iface{{Name: "lan", Up: true, Device: "br-lan", Addrs: []string{"192.168.8.1/24"}},
			{Name: "wan", Up: true, Device: "eth0.2", Default: true, Gateway: "192.168.1.1", Metric: 10, Addrs: []string{"192.168.1.23/24"}},
			{Name: "segap_x", Up: true}}, many...),
		UptimeS: 302400, MemMB: 142, FlashKB: 3112,
		Rates: &RateTracker{},
	}
	b := BuildTel(in)
	data, _ := json.Marshal(b)
	var m map[string]any
	_ = json.Unmarshal(data, &m)
	phone := m["phone"].(map[string]any)
	eng := phone["engine"].(map[string]any)
	if eng["state"] != "RUNNING" || eng["backend"] != "segapd" || eng["ssid"] != "Depot" || eng["channel"] != 6.0 || eng["profileId"] != "p1" {
		t.Fatalf("engine %v", eng)
	}
	if phone["battery"] != nil || phone["configRev"] != "9f2c" {
		t.Fatalf("%v", phone)
	}
	if loc := phone["location"].(map[string]any); loc["source"] != "fixed" || loc["lat"] != 32.1 || loc["time"] != nil {
		t.Fatalf("%v", loc)
	}
	cl := phone["clients"].([]any)[0].(map[string]any)
	if cl["mac"] != "AA:BB:CC:DD:EE:FF" || cl["groupId"] != "g1" || cl["linkDownKbps"] != 72200.0 || cl["downloadBytes"] != 54000.0 ||
		cl["uploadBytes"] != 1200.0 || cl["connectedSince"] != float64(1765300060000-60000) || cl["uploadRate"] != 0.0 {
		t.Fatalf("client %v", cl)
	}
	rc := m["rc32"].([]any)[0].(map[string]any)
	if rc["ip"] != "192.168.172.1" || rc["phoneIp"] != "192.168.172.100" || rc["status"].(map[string]any)["fw"] != "1.8.1" ||
		rc["clients"] != nil || rc["clientsAt"] != nil {
		t.Fatalf("rc32 %v", rc)
	}
	router := m["router"].(map[string]any)
	radios := router["radios"].([]any)
	if router["uptimeS"] != 302400.0 || router["memAvailMB"] != 142.0 || router["flashFreeKB"] != 3112.0 || len(radios) != 2 ||
		router["storage"].(map[string]any)["path"] != "/mnt/sda1" {
		t.Fatalf("router %v", router)
	}
	if w := router["warnings"].([]any); len(w) != 1 || w[0] != "Guests: its devices are not kept apart" {
		t.Fatalf("warnings %v", w)
	}
	if r1 := radios[1].(map[string]any); r1["name"] != "radio1" || r1["sharedWithUplink"] != true || r1["channel"] != nil || r1["band"] != "5g" {
		t.Fatalf("radio1 %v", r1)
	}
	ups := m["uplinks"].([]any)
	if len(ups) != 16 || ups[0].(map[string]any)["name"] != "wan" || ups[0].(map[string]any)["ip"] != "192.168.1.23" ||
		ups[0].(map[string]any)["metric"] != 10.0 {
		t.Fatalf("uplinks %d %v", len(ups), ups[0])
	}
	for _, u := range ups {
		if n := u.(map[string]any)["name"]; n == "lan" || n == "segap_x" {
			t.Fatalf("%v is not an uplink", n)
		}
	}
	tsl := m["ts"].([]any)
	n := tsl[0].(map[string]any)
	if len(tsl) != 1 || n["group"] != "g2" || n["state"] != "NeedsLogin" || n["nodeId"] != "nAbC123CNTRL" || len(n["error"].(string)) != 400 ||
		n["exit"].(map[string]any)["name"] != "exit-1" || n["subnet"] != nil || n["authUrl"] == nil {
		t.Fatalf("ts %v", n)
	}
	// Left out where nothing is blocked: a router's report is what it was.
	if _, is := n["exit"].(map[string]any)["blocked"]; is {
		t.Fatalf("ts %v", n)
	}
	in.Nodes["g2"].Exit.Blocked = true
	if x := BuildTel(in).Ts[0].Exit; !x.Blocked {
		t.Fatalf("%+v", x)
	}
	// Nothing known: still every required part, ts [] included.
	data, _ = json.Marshal(BuildTel(TelInputs{UptimeS: -1, MemMB: -1, FlashKB: -1}))
	_ = json.Unmarshal(data, &m)
	if m["ts"] == nil || m["rc32"] == nil || m["uplinks"] == nil || m["phone"].(map[string]any)["engine"].(map[string]any)["state"] != "UNKNOWN" {
		t.Fatalf("%s", data)
	}
	if r := m["router"].(map[string]any); r["uptimeS"] != nil || r["radios"] == nil {
		t.Fatalf("%v", r)
	}
}

func TestRates(t *testing.T) {
	r := &RateTracker{}
	c := func(up, down int64) []status.Client {
		return []status.Client{{MAC: "aa", RxBytes: p64(up), TxBytes: p64(down)}}
	}
	if got := r.Apply(0, c(1000, 5000)); got["aa"] != [2]int64{0, 0} {
		t.Fatal(got)
	}
	if got := r.Apply(5000, c(6000, 55000)); got["aa"] != [2]int64{1000, 10000} {
		t.Fatal(got)
	}
	if got := r.Apply(5500, c(9000, 90000)); got["aa"] != [2]int64{1000, 10000} {
		t.Fatal("a sample within 1.5 s repeats the last rates", got)
	}
	if got := r.Apply(10000, c(10, 10)); got["aa"] != [2]int64{0, 0} {
		t.Fatal("counters went back (a reconnect)", got)
	}
}

func TestPingAndRelayHelpers(t *testing.T) {
	iputils := "PING 1.1.1.1 (1.1.1.1) 56(84) bytes of data.\n64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=11.2 ms\n\n--- 1.1.1.1 ping statistics ---\n" +
		"2 packets transmitted, 1 received, 50% packet loss, time 1001ms\nrtt min/avg/max/mdev = 11.200/11.200/11.200/0.000 ms\n"
	if r := PingResult(iputils, 2); r["sent"] != 2 || r["received"] != 1 || r["lossPct"] != 50.0 || r["rttMaxMs"] != 11.2 {
		t.Fatal(r)
	}
	if r := PingResult("PING x\n", 3); r["sent"] != 0 || r["lossPct"] != 100.0 || r["rttAvgMs"] != nil {
		t.Fatal(r)
	}
	for _, ok := range []string{"1.1.1.1", "example.com", "segap-mgmt.tail1234.ts.net."} {
		if !PingTargetOK(ok) {
			t.Error(ok)
		}
	}
	for _, bad := range []string{"-f", "1.1.1.1 -c 99", "a;b", "", "x..y", "-c.example"} {
		if PingTargetOK(bad) {
			t.Error(bad)
		}
	}
	for _, ok := range []string{"/api/", "/api/status", "/api/config/", "/api/a.b_c~d-e"} {
		if !RelayPathOK(ok) {
			t.Error(ok)
		}
	}
	for _, bad := range []string{"/api", "/api/../x", "/api/./x", "/api//x", "/api/x?y=1", "/api/%2e", "/cgi-bin/x", "/api/.."} {
		if RelayPathOK(bad) {
			t.Error(bad)
		}
	}
}

func TestTheRouterNodeIsInTsAsGroupRouter(t *testing.T) {
	nodes := map[string]*ts.NodeStatus{}
	for i := 0; i < 20; i++ {
		nodes[fmt.Sprintf("g%02d", i)] = &ts.NodeStatus{State: "Running"}
	}
	b := BuildTel(TelInputs{UptimeS: -1, MemMB: -1, FlashKB: -1, Nodes: nodes,
		RouterNode: &ts.RouterNodeStatus{State: "Running", Hostname: "ar300m", IP: "100.70.1.2", Version: "1.106.6", MemMB: 31.5, StartedBy: "segap"}})
	if len(b.Ts) != maxTs || b.Ts[0].Group != "router" || *b.Ts[0].IP != "100.70.1.2" || *b.Ts[0].Hostname != "ar300m" || *b.Ts[0].MemMB != 31.5 {
		t.Fatalf("%d %+v", len(b.Ts), b.Ts[0])
	}
	// The router's own Tailscale instead: said in error.
	b = BuildTel(TelInputs{UptimeS: -1, MemMB: -1, FlashKB: -1, RouterNode: &ts.RouterNodeStatus{State: "own", StartedBy: "router",
		Own: "the router's own Tailscale runs (tailscaled, pid 412)"}})
	if len(b.Ts) != 1 || b.Ts[0].State != "own" || !strings.Contains(*b.Ts[0].Error, "own Tailscale") {
		t.Fatalf("%+v", b.Ts)
	}
}
