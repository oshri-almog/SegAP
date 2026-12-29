package status

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
)

func sample(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "testdata", "samples", name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestParseGetClients(t *testing.T) {
	cl, err := ParseGetClients(sample(t, "hostapd-get-clients.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(cl) != 3 {
		t.Fatalf("%d clients", len(cl))
	}
	a := cl[0]
	if a.MAC != "02:11:22:33:44:01" || a.VlanID != 1 || !a.Authorized || *a.Signal != -52 || *a.RxBytes != 775841 ||
		*a.TxBytes != 600198 || *a.RxRate != 65000 || *a.TxRate != 72200 || a.ConnectedSec != -1 {
		t.Fatalf("%+v", a)
	}
	if cl[2].Authorized || cl[2].VlanID != 2 || cl[2].TxRate != nil {
		t.Fatalf("%+v", cl[2])
	}
	// Signal as an unsigned 32-bit number (blobmsg u32) still reads as dBm.
	cl, _ = ParseGetClients([]byte(`{"clients":{"02:00:00:00:00:09":{"signal":4294967244,"connected_time":42}}}`))
	if *cl[0].Signal != -52 || cl[0].ConnectedSec != 42 || !cl[0].Authorized {
		t.Fatalf("%+v", cl[0])
	}
	if _, err := ParseGetClients([]byte("Command failed")); err == nil {
		t.Fatal("garbage accepted")
	}
}

func TestParseAssoclist(t *testing.T) {
	a := ParseAssoclist(string(sample(t, "iwinfo-assoclist.txt")))
	if len(a) != 2 {
		t.Fatalf("%+v", a)
	}
	x := a["02:11:22:33:44:02"]
	if *x.Signal != -71 || *x.RxRate != 6000 || *x.TxRate != 144400 {
		t.Fatalf("%+v", x)
	}
	if ParseAssoclist("No station connected\n") == nil || len(ParseAssoclist("No station connected\n")) != 0 {
		t.Fatal("empty list")
	}
}

func TestParseIwinfoChannel(t *testing.T) {
	if c := ParseIwinfoChannel(string(sample(t, "mt1300-iwinfo-sta.txt"))); c != 44 {
		t.Fatal(c)
	}
	if c := ParseIwinfoChannel(string(sample(t, "iwinfo-ap-info.txt"))); c != 6 {
		t.Fatal(c)
	}
	if c := ParseIwinfoChannel("Channel: unknown"); c != 0 {
		t.Fatal(c)
	}
}

func TestParseBrforward(t *testing.T) {
	rec := func(mac []byte, port byte, local byte) []byte {
		return append(append(append([]byte{}, mac...), port, local), 0x10, 0, 0, 0, 0, 0, 0, 0)
	}
	data := append(rec([]byte{2, 0x11, 0x22, 0x33, 0x44, 0x05}, 1, 0), rec([]byte{0xaa, 0, 0, 0, 0, 1}, 0, 1)...)
	e := ParseBrforward(data)
	if len(e) != 2 || e[0].MAC != "02:11:22:33:44:05" || e[0].Port != 1 || e[0].Local || !e[1].Local {
		t.Fatalf("%+v", e)
	}
}

func plan() *render.Plan {
	return &render.Plan{
		ConfigSHA: "abc",
		Bands:     []render.BandAP{{Band: "2g", Radio: "radio0", Ifname: "segap-2g"}, {Band: "5g", Radio: "radio1", Ifname: "segap-5g", Shared: true}},
		Groups: []render.GroupInfo{
			{ID: "g1", Name: "Home", Index: 1, Bridge: "br-sg-g1", Subnet: "192.168.10.0/24", Uplink: "auto"},
			{ID: "g2", Name: "Guest", Index: 2, Bridge: "br-sg-g2", Subnet: "192.168.20.0/24", Uplink: "wan"},
		},
		Warnings: []string{"plan warning"},
	}
}

func TestBuild(t *testing.T) {
	cl, _ := ParseGetClients(sample(t, "hostapd-get-clients.json"))
	// A 5 GHz client without vlanid: its group comes from the bridge's forwarding table.
	cl5, _ := ParseGetClients([]byte(`{"clients":{"02:11:22:33:44:05":{"authorized":true,"signal":-60}}}`))
	si := &render.SysInfo{Interfaces: []render.Iface{{Name: "wan", Up: true, Device: "wan", Default: true, Gateway: "192.168.112.1"}}}
	st := Build(Inputs{
		Running: true, State: "running", Applied: "abc", Plan: plan(), SysInfo: si,
		APClients: map[string][]HostapdClient{"2g": cl, "5g": cl5},
		Assoc:     map[string]Assoc{"02:11:22:33:44:05": {TxRate: ptr(int64(300000))}},
		Leases: system.ParseLeases("100 02:11:22:33:44:01 192.168.10.137 phone-a *\n" +
			"200 02:11:22:33:44:05 192.168.20.50 laptop *\n50 02:11:22:33:44:01 192.168.99.9 old *\n"),
		FDB:       map[string]string{"02:11:22:33:44:05": "br-sg-g2"},
		BridgeUp:  map[string]bool{"br-sg-g1": true, "br-sg-g2": true},
		APUp:      map[string]bool{"2g": true},
		Channels:  map[string]int{"2g": 6},
		FirstSeen: func(string) int64 { return 120 },
	})
	if len(st.Clients) != 3 {
		t.Fatalf("%+v", st.Clients) // the unauthorized station is left out
	}
	a := st.Clients[0]
	if a.MAC != "02:11:22:33:44:01" || a.Group != "g1" || a.IP != "192.168.10.137" || a.Hostname != "phone-a" || a.Band != "2g" ||
		*a.RSSI != -52 || *a.TxRate != 72200 || a.ConnectedSec != 120 {
		t.Fatalf("%+v", a)
	}
	b5 := st.Clients[2]
	if b5.Group != "g2" || b5.Band != "5g" || *b5.TxRate != 300000 || b5.IP != "192.168.20.50" {
		t.Fatalf("%+v", b5)
	}
	if st.Groups[0].Clients != 1 || st.Groups[1].Clients != 2 || !st.Groups[0].Up || !st.Groups[0].UplinkUp || !st.Groups[1].UplinkUp {
		t.Fatalf("%+v", st.Groups)
	}
	if st.Radios[0].Channel != 6 || !st.Radios[1].SharedWithUplink || st.Radios[1].Up {
		t.Fatalf("%+v", st.Radios)
	}
	if len(st.Warnings) != 2 || st.Warnings[1] != "plan warning" {
		t.Fatalf("%v", st.Warnings) // the 5 GHz AP isn't answering, then the plan's
	}
	nr := NotRunning()
	if nr.Running || nr.Groups == nil || nr.Clients == nil {
		t.Fatal(nr)
	}
}

// A network that should keep its devices apart and can't is named, with the reason; the others aren't.
func TestOpenNetworkIsWarnedAbout(t *testing.T) {
	st := Build(Inputs{State: "running", Plan: plan(), APUp: map[string]bool{"2g": true, "5g": true}, Open: map[string]string{"br-sg-g2": "no modules"}})
	if st.Groups[0].NotSeparated || !st.Groups[1].NotSeparated || len(st.Warnings) != 2 ||
		!strings.HasPrefix(st.Warnings[0], "Guest: its devices are not kept apart") || !strings.HasSuffix(st.Warnings[0], "Reason: no modules") {
		t.Fatalf("%+v %v", st.Groups, st.Warnings)
	}
}

func ptr[T any](v T) *T { return &v }

func TestANodeOnSwapIsWarnedAbout(t *testing.T) {
	st := Build(Inputs{State: "running", Running: true,
		Plan: &render.Plan{Groups: []render.GroupInfo{{ID: "g1", Name: "Home", Bridge: "br-sg-g1", Subnet: "192.168.10.0/24", Uplink: "auto"}}},
		Ts:   map[string]*ts.NodeStatus{"g1": {State: "Running", OnSwap: true}}})
	found := false
	for _, w := range st.Warnings {
		found = found || strings.Contains(w, "Home: Tailscale: its node runs only because swap is counted")
	}
	if !found {
		t.Fatalf("%v", st.Warnings)
	}
}
