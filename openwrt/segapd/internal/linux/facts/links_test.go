package facts

import (
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func names(ifs []render.Iface) string {
	var out []string
	for _, i := range ifs {
		out = append(out, i.Name)
	}
	return strings.Join(out, " ")
}

func kinds(t *testing.T, s system.System) map[string]Kind {
	t.Helper()
	links, err := Links(s)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]Kind{}
	for _, l := range links {
		out[l.Name] = l.Kind
	}
	return out
}

func TestUplinksOfTheTestPi(t *testing.T) {
	f := zero2w(t)
	up, err := Uplinks(f)
	if err != nil {
		t.Fatal(err)
	}
	want := []render.Iface{
		{Name: "eth0", Up: true, Device: "eth0", Gateway: "192.168.50.1", Default: true, Addrs: []string{"192.168.50.112/24"}, Metric: 50},
		{Name: "eth1", Up: true, Device: "eth1", Gateway: "192.168.60.1", Default: true, Addrs: []string{"192.168.60.100/24"}, Metric: 101},
		{Name: "wlan0", Up: true, Device: "wlan0", Gateway: "192.168.70.1", Default: true, Addrs: []string{"192.168.70.201/24"}, Metric: 600},
	}
	if !reflect.DeepEqual(up, want) {
		t.Fatalf("%+v", up)
	}
	if k := kinds(t, f); !reflect.DeepEqual(k, map[string]Kind{"lo": KindLoopback, "eth0": KindEthernet, "eth1": KindEthernet, "wlan0": KindWifi,
		"wlan1": KindWifi, "tailscale0": KindTailscale, "br-sg-ga": KindSegap, "br-sg-gb": KindSegap, "sgv-ga": KindSegap, "sgv-gb": KindSegap}) {
		t.Fatalf("%v", k)
	}
	links, _ := Links(f)
	for _, l := range links {
		if l.Board != (l.Name == "eth1") {
			t.Fatalf("board: %+v", l)
		}
	}
	if subnets, err := Subnets(f); err != nil || strings.Join(subnets, " ") != "100.64.0.5/32 192.168.50.0/24 192.168.60.0/24 192.168.70.0/24" {
		t.Fatalf("%v %v", subnets, err)
	}
	if len(f.Calls) != 0 {
		t.Fatalf("changed something: %v", f.Calls)
	}
}

func TestCollect(t *testing.T) {
	si, err := Collect(zero2w(t))
	if err != nil {
		t.Fatal(err)
	}
	if n := names(si.Interfaces); n != "eth0 eth1 wlan0 tailscale0 wlan1" {
		t.Fatal(n)
	}
	if si.Dnsmasq.LeaseFile != platform.LeaseFile || si.LanDevice != "" || len(si.Zones) != 0 {
		t.Fatalf("%+v", si)
	}
	// wlan1 is not up, the built-in radio is the Pi's own.
	var radios []string
	for _, r := range si.Radios {
		x := r.Name + " " + r.Band
		if r.Sta() != nil {
			x += " sta"
		}
		radios = append(radios, x)
	}
	if strings.Join(radios, ", ") != "wlan0 2g sta, wlan1 2g, wlan1 5g" {
		t.Fatal(radios)
	}
}

func TestCollectWithoutRadiosOrTools(t *testing.T) {
	f := docker(t) // no iw, no nmcli, no radio
	si, err := Collect(f)
	if err != nil || len(si.Radios) != 0 {
		t.Fatalf("%+v %v", si, err)
	}
	delete(f.Queries, qAddr)
	if _, err := Collect(f); err == nil {
		t.Fatal("no error without ip")
	}
}

func TestDockerAndVirtualMachinesAreNoUplinks(t *testing.T) {
	f := docker(t)
	if k := kinds(t, f); !reflect.DeepEqual(k, map[string]Kind{"lo": KindLoopback, "eth0": KindEthernet, "wlan0": KindWifi, "docker0": KindContainer,
		"br-0123456789ab": KindContainer, "veth0a1b2c3": KindContainer, "virbr0": KindContainer, "vnet0": KindContainer, "tun0": KindVPN, "wg0": KindVPN}) {
		t.Fatalf("%v", k)
	}
	up, err := Uplinks(f) // also not by the recorded default route over two Docker bridges, nor the unreachable one
	if err != nil || names(up) != "eth0" {
		t.Fatalf("%+v %v", up, err)
	}
	ifs, _ := Interfaces(f)
	if n := names(ifs); n != "eth0 br-0123456789ab docker0 tun0 virbr0 wg0 wlan0" {
		t.Fatal(n) // a network must not overlap Docker's
	}
	for _, i := range ifs {
		switch i.Name {
		case "wg0":
			if !i.Up || i.Default || i.Addrs[0] != "10.9.0.2/24" {
				t.Fatalf("%+v", i)
			}
		case "tun0": // no carrier; the network routed into it comes after its address
			if i.Up || strings.Join(i.Addrs, " ") != "10.8.0.2/32 10.8.0.1/32 10.50.0.0/16" {
				t.Fatalf("%+v", i)
			}
		case "wlan0":
			if i.Up || i.Addrs != nil {
				t.Fatalf("%+v", i)
			}
		}
	}
}

func TestDefaultRoutes(t *testing.T) {
	const eth, wg, tun = `"dev":"eth0"`, `"dev":"wg0"`, `"dev":"tun0"`
	for _, c := range []struct{ name, routes, want string }{
		{"none", `[]`, ""},
		{"empty output", "", ""},
		{"no gateway", `[{"dst":"default",` + wg + `,"scope":"link","flags":[]}]`, "wg0  0"},
		{"gateway in IPv6", `[{"dst":"default","via":{"family":"inet6","host":"fe80::1"},` + eth + `}]`, "eth0  0"},
		{"the lower metric counts", `[{"dst":"default","gateway":"10.0.0.2",` + eth + `,"metric":700},{"dst":"default","gateway":"10.0.0.1",` + eth + `,"metric":100}]`, "eth0 10.0.0.1 100"},
		{"two gateways", `[{"dst":"default","metric":5,"nexthops":[{"gateway":"10.0.0.1",` + eth + `},{"dev":"wg0"}]}]`, "eth0 10.0.0.1 5, wg0  5"},
		{"OpenVPN's halves go first", `[{"dst":"0.0.0.0/1","gateway":"10.8.0.1",` + tun + `},{"dst":"default","gateway":"10.0.0.1",` + eth + `},{"dst":"128.0.0.0/1","gateway":"10.8.0.1",` + tun + `}]`, "tun0 10.8.0.1 0, eth0 10.0.0.1 0"},
		{"the halves beat a default route of the same link", `[{"dst":"default","gateway":"10.0.0.1",` + tun + `},{"dst":"0.0.0.0/1","gateway":"10.8.0.1",` + tun + `,"metric":9}]`, "tun0 10.8.0.1 9"},
		{"SegAP's own", `[{"dst":"default","gateway":"10.0.0.1",` + eth + `,"protocol":"83"}]`, ""},
		{"unreachable", `[{"type":"unreachable","dst":"default","dev":"lo"}]`, ""},
		{"an interface that is gone", `[{"dst":"default","gateway":"10.0.0.1","dev":"eth9"}]`, ""},
		{"Docker", `[{"dst":"default","gateway":"172.17.0.9","dev":"docker0"}]`, ""},
	} {
		f := docker(t)
		f.Queries[qRoute] = c.routes
		up, err := Uplinks(f)
		var got []string
		for _, u := range up {
			got = append(got, u.Name+" "+u.Gateway+" "+strconv.Itoa(u.Metric))
		}
		if err != nil || strings.Join(got, ", ") != c.want {
			t.Errorf("%s: %q %v", c.name, strings.Join(got, ", "), err)
		}
	}
}

func TestNoRouteTableYet(t *testing.T) {
	s := &failing{Fake: docker(t), errs: map[string]string{"ip -j -4 route": "exit status 2: Error: ipv4: FIB table does not exist.\nDump terminated"}}
	if up, err := Uplinks(s); err != nil || len(up) != 0 {
		t.Fatalf("%v %v", up, err)
	}
	s.errs["ip -j -4 route"] = "exit status 1: Object \"route\" is unknown"
	if _, err := Uplinks(s); err == nil {
		t.Fatal("no error")
	}
}

func TestABoardsAddressesOfSegAPAreNotTheDevicesOwn(t *testing.T) {
	f := zero2w(t)
	f.Files[platform.UsbState] = []byte(`{"applied":{"addrs":[{"dev":"eth1","addr":"192.168.60.100/24"},{"dev":"eth0","addr":"1.2.3.4/24"}]}}`)
	drop(f, qRoute, `"gateway":"192.168.60.1"`, `"192.168.60.0/24"`)
	ifs, err := Interfaces(f)
	if err != nil {
		t.Fatal(err)
	}
	for _, i := range ifs {
		if (i.Name == "eth1" && (i.Up || len(i.Addrs) != 0)) || (i.Name == "eth0" && len(i.Addrs) != 1) {
			t.Fatalf("%+v", i)
		}
	}
	if subnets, _ := Subnets(f); has(subnets, "192.168.60.0/24") {
		t.Fatal(subnets)
	}
	for _, bad := range broken(string(f.Files[platform.UsbState])) {
		f.Files[platform.UsbState] = []byte(bad)
		if _, err := Interfaces(f); err != nil {
			t.Fatal(err)
		}
	}
}

// A network with a long id has a bridge br-sgh<hash>. Neither that nor what is in it is the user's.
func TestTheBridgeOfALongId(t *testing.T) {
	f := system.NewFake()
	br := render.BridgeName("a-network-with-a-long-id")
	f.Queries[qAddr] = `[{"ifindex":1,"ifname":"lo","flags":["LOOPBACK","UP","LOWER_UP"],"link_type":"loopback","address":"00:00:00:00:00:00"},
		{"ifindex":2,"ifname":"eth0","flags":["UP","LOWER_UP"],"link_type":"ether","address":"02:00:00:00:00:01","parentbus":"platform","parentdev":"x"},
		{"ifindex":3,"ifname":"` + br + `","flags":["UP","LOWER_UP"],"link_type":"ether","address":"02:00:00:00:00:02","linkinfo":{"info_kind":"bridge"},
		 "addr_info":[{"family":"inet","local":"10.77.9.1","prefixlen":24}]},
		{"ifindex":4,"ifname":"port1","flags":["UP","LOWER_UP"],"master":"` + br + `","link_type":"ether","address":"02:00:00:00:00:03","linkinfo":{"info_kind":"veth"}}]`
	f.Queries[qRoute] = ""
	if k := kinds(t, f); !strings.HasPrefix(br, "br-sgh") || k[br] != KindSegap || k["port1"] != KindSegap || k["eth0"] != KindEthernet {
		t.Errorf("%s: %v", br, k)
	}
	if n, err := Subnets(f); err != nil || len(n) != 0 {
		t.Errorf("SegAP's own network counts as the device's: %v %v", n, err)
	}
}

func TestSegapNames(t *testing.T) {
	for n, want := range map[string]bool{"br-sg-g1": true, "segap-5g": true, "segap-2g-v3": true, "sg1": true, "sg12p": true,
		"sg": false, "sgp": false, "sgx1": false, "br-sgx": false, "eth0": false, "br-0123456789ab": false} {
		if segapName(n) != want {
			t.Errorf("%s: %v", n, !want)
		}
	}
}

func TestBrokenIpOutput(t *testing.T) {
	addr, route := recorded(t, "docker-addr.json"), recorded(t, "docker-route.json")
	for _, bad := range broken(addr) {
		f := docker(t)
		f.Queries[qAddr] = bad
		if links, err := Links(f); err == nil && len(links) == 0 {
			t.Fatalf("neither facts nor an error for %.60q", bad)
		}
		_, _ = Collect(f)
		_, _ = Subnets(f)
		_ = DeviceMAC(f)
	}
	for _, bad := range broken(route) {
		f := docker(t)
		f.Queries[qRoute] = bad
		_, _ = Uplinks(f)
	}
	for _, bad := range []string{"", "[]", "[{}]", "null", addr[:len(addr)/2]} {
		if _, err := parseLinks(bad); err == nil {
			t.Fatalf("no error for %.40q", bad)
		}
	}
	if _, err := parseRoutes(route[:len(route)/2]); err == nil {
		t.Fatal("no error for half the routes")
	}
}
