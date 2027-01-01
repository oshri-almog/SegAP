package usb

import (
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

func bound(iface, ip, router string) DhcpEvent {
	return DhcpEvent{Event: "bound", Interface: iface, IP: ip, Mask: "24", Subnet: "255.255.255.0", Router: router, DNS: "192.168.172.1"}
}

// running udhcpc: the pid file and /proc entry of the spawned client.
func (r *rig) udhcpcRuns(id, iface string, pid string) {
	r.f.Files["/tmp/segap/udhcpc."+id+".pid"] = []byte(pid + "\n")
	r.f.Files["/proc/"+pid+"/cmdline"] = []byte("/sbin/udhcpc\x00-i\x00" + iface + "\x00-s\x00/usr/libexec/segap/udhcpc.sh\x00")
}

func expectState(t *testing.T, l LinkStatus, state, reason string) {
	t.Helper()
	if l.State != state || l.Reason != reason {
		t.Fatalf("link %s: %s (%s), want %s (%s): %+v", l.ID, l.State, l.Reason, state, reason, l)
	}
}

func TestBoardIsTheRouter(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, `,"internetSource":true`), ""))
	r.f.OnQuery = func(argv []string) (string, bool) {
		if argv[0] == "ping" {
			return "", false // no internet yet
		}
		return "", false
	}
	res := r.pass(c)
	for _, w := range []string{
		"echo 1 > /proc/sys/net/ipv6/conf/eth1/disable_ipv6", "echo 2 > /proc/sys/net/ipv4/conf/eth1/rp_filter",
		"ip link set dev eth1 up",
		"/sbin/udhcpc -i eth1 -s /usr/libexec/segap/udhcpc.sh -p /tmp/segap/udhcpc.u1.pid -b -t 5 -T 3 -A 10 -x hostname:segap &",
	} {
		if !r.has(w) {
			t.Fatalf("missing %q in\n%s", w, r.calls())
		}
	}
	// The IPv6 switch goes before the link comes up.
	if strings.Index(r.calls(), "disable_ipv6") > strings.Index(r.calls(), "ip link set dev eth1 up") {
		t.Fatal("link up before IPv6 off")
	}
	expectState(t, r.link("u1"), "starting", "")
	if !res.Changed {
		t.Fatal("facts unchanged")
	}
	r.udhcpcRuns("u1", "eth1", "1000")

	// The lease: address, the link's table and rules, the networks behind the board.
	if !r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1")) {
		t.Fatal("lease not taken")
	}
	r.f.Reset()
	r.pass(c)
	want := []string{
		"ip addr replace 192.168.172.100/24 dev eth1",
		"ip route replace 192.168.172.0/24 dev eth1 src 192.168.172.100 table 61000",
		"ip route replace default via 192.168.172.1 dev eth1 table 61000",
		"ip route replace 192.168.150.0/24 via 192.168.172.1 dev eth1 proto 83",
		"ip route replace 192.168.150.0/24 via 192.168.172.1 dev eth1 table 61000",
		"ip rule add pref 950 from 192.168.172.100 lookup 61000",
		"ip rule add pref 950 oif eth1 lookup 61000",
		"ping -c 1", // (a query: not recorded)
	}
	for _, w := range want[:7] {
		if !r.has(w) {
			t.Fatalf("missing %q in\n%s", w, r.calls())
		}
	}
	l := r.link("u1")
	expectState(t, l, "up", "")
	if l.IP != "192.168.172.100" || l.Prefix != 24 || l.Peer != "192.168.172.1" || l.Subnet != "192.168.172.0/24" || l.Table != 61000 ||
		l.Inet == nil || *l.Inet || strings.Join(l.Remotes, ",") != "192.168.150.0/24" {
		t.Fatalf("%+v", l)
	}
	// Nothing changes: no calls.
	r.f.Reset()
	r.clk.advance(2 * time.Second)
	r.pass(c)
	if strings.Contains(r.calls(), "ip ") {
		t.Fatalf("calls on a steady link:\n%s", r.calls())
	}

	// Internet: one success makes it healthy, two failures in a row unhealthy.
	r.f.OnQuery = func(argv []string) (string, bool) { return "", argv[0] == "ping" }
	r.clk.advance(PingEvery)
	r.pass(c) // probe runs, result read at the next pass
	r.clk.advance(2 * time.Second)
	res = r.pass(c)
	if l := r.link("u1"); l.Inet == nil || !*l.Inet || !res.Changed {
		t.Fatalf("not healthy: %+v", l)
	}
	if f := r.m.Facts(); len(f.Links) != 1 || !f.Links[0].Inet || f.Links[0].Iface != "eth1" || strings.Join(f.Netdevs, ",") != "eth1" {
		t.Fatalf("%+v", f)
	}
	r.f.OnQuery = func(argv []string) (string, bool) { return "", false }
	r.clk.advance(PingEvery)
	r.pass(c)
	r.clk.advance(2 * time.Second)
	r.pass(c)
	if l := r.link("u1"); !*l.Inet {
		t.Fatal("unhealthy after one failure")
	}
	r.clk.advance(PingEvery)
	r.pass(c)
	r.clk.advance(2 * time.Second)
	r.pass(c)
	if l := r.link("u1"); *l.Inet {
		t.Fatal("still healthy after two failures")
	}

	// The lease is lost: the address and routing go; no_lease, then no_lease_wrong_mode after 20 s.
	r.m.Dhcp(DhcpEvent{Event: "deconfig", Interface: "eth1"})
	r.f.Reset()
	r.pass(c)
	for _, w := range []string{"ip rule del pref 950 from 192.168.172.100 lookup 61000", "ip route del default via 192.168.172.1 dev eth1 table 61000",
		"ip route del 192.168.150.0/24 via 192.168.172.1 dev eth1 proto 83", "ip addr del 192.168.172.100/24 dev eth1"} {
		if !r.has(w) {
			t.Fatalf("missing %q in\n%s", w, r.calls())
		}
	}
	// rules first, then routes (a table's default before its subnet route), then the address
	if !(strings.Index(r.calls(), "ip rule del") < strings.Index(r.calls(), "ip route del") &&
		strings.Index(r.calls(), "ip route del default") < strings.Index(r.calls(), "ip route del 192.168.172.0/24") &&
		strings.Index(r.calls(), "ip route del") < strings.Index(r.calls(), "ip addr del")) {
		t.Fatalf("order:\n%s", r.calls())
	}
	expectState(t, r.link("u1"), "noaddr", "no_lease")
	r.clk.advance(LeaseGrace)
	r.pass(c)
	expectState(t, r.link("u1"), "noaddr", "no_lease_wrong_mode")
}

func TestNoLeaseMeansWrongMode(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	expectState(t, r.link("u1"), "starting", "")
	r.clk.advance(LeaseGrace - time.Second)
	r.pass(c)
	expectState(t, r.link("u1"), "starting", "")
	r.clk.advance(time.Second)
	r.pass(c)
	expectState(t, r.link("u1"), "noaddr", "no_lease_wrong_mode")
}

func TestDhcpClientIsRestartedAndMissing(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	// The client died (no /proc entry): started again once its start-up time is over.
	r.f.Reset()
	r.clk.advance(DhcpStartup)
	r.pass(c)
	if !r.has("/sbin/udhcpc -i eth1") {
		t.Fatalf("not restarted:\n%s", r.calls())
	}
	// No udhcpc on the router at all: error no_dhcp_client.
	r2 := newRig(t)
	delete(r2.f.Files, "/sbin/udhcpc")
	r2.board("1-1", serialA, ProductNet, "eth1", 7)
	r2.pass(c)
	expectState(t, r2.link("u1"), "error", "no_dhcp_client")
}

func TestDhcpEventsAreChecked(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	for name, ev := range map[string]DhcpEvent{
		"another interface":   bound("eth2", "192.168.172.100", "192.168.172.1"),
		"not an address":      bound("eth1", "192.168.172.1000", "192.168.172.1"),
		"bad router":          bound("eth1", "192.168.172.100", "x; rm -rf /"),
		"prefix too wide":     {Event: "bound", Interface: "eth1", IP: "10.1.2.3", Mask: "8", Router: "10.0.0.1"},
		"prefix too narrow":   {Event: "bound", Interface: "eth1", IP: "10.1.2.3", Mask: "31", Router: "10.1.2.2"},
		"unknown event":       {Event: "renew6", Interface: "eth1"},
		"deconfig, no lease":  {Event: "deconfig", Interface: "eth1"},
		"leading zero octets": bound("eth1", "192.168.172.010", "192.168.172.1"),
	} {
		if r.m.Dhcp(ev) {
			t.Errorf("%s: taken", name)
		}
	}
	// The name now belongs to another device (another ifindex): not this link's event.
	r.f.Files["/sys/class/net/eth1/ifindex"] = []byte("99\n")
	if r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1")) {
		t.Fatal("taken for another ifindex")
	}
	r.f.Files["/sys/class/net/eth1/ifindex"] = []byte("7\n")
	// The netmask when mask isn't given; a renew of the same lease changes nothing.
	if !r.m.Dhcp(DhcpEvent{Event: "bound", Interface: "eth1", IP: "192.168.172.100", Subnet: "255.255.255.0", Router: "192.168.172.1 192.168.172.2"}) {
		t.Fatal("not taken")
	}
	if r.m.Dhcp(DhcpEvent{Event: "renew", Interface: "eth1", IP: "192.168.172.100", Mask: "24", Router: "192.168.172.1"}) {
		t.Fatal("a renew of the same lease counts as a change")
	}
}

func TestSubnetAndRemoteConflicts(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	// The board's lease overlaps the Home network: not used at all.
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.m.Dhcp(bound("eth1", "192.168.10.50", "192.168.10.1"))
	r.f.Reset()
	r.pass(c)
	expectState(t, r.link("u1"), "error", "subnet_conflict")
	if r.has("ip addr") || r.has("ip route") || r.has("ip rule") {
		t.Fatalf("a clashing link was set up:\n%s", r.calls())
	}
	// A network behind the board that overlaps the router's wan: left out, the rest works.
	c = r.cfg(cfgWith(rc32Link("u1", serialA, `,"remoteSubnets":["192.168.112.0/24","192.168.150.0/24"]`), ""))
	r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	r.f.Reset()
	r.pass(c)
	l := r.link("u1")
	expectState(t, l, "up", "remote_conflict")
	if strings.Join(l.Remotes, ",") != "192.168.150.0/24" || strings.Join(l.Skipped, ",") != "192.168.112.0/24" || r.has("ip route replace 192.168.112.0/24") {
		t.Fatalf("%+v\n%s", l, r.calls())
	}
	// Router is the router: its subnet overlaps the router's Wi-Fi uplink (192.168.8.0/24).
	r2 := newRig(t)
	r2.board("1-1", serialA, ProductNet, "usb0", 12)
	r2.pass(r2.cfg(cfgWith(phoneLink("u1", serialA, `,"gateway":"192.168.8.200","peerIp":"192.168.8.201"`), "")))
	expectState(t, r2.link("u1"), "error", "subnet_conflict")
	if r2.has("ip addr") {
		t.Fatalf("%s", r2.calls())
	}
}

func TestRouterIsTheRouter(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "usb0", 12)
	c := r.cfg(cfgWith(phoneLink("u1", serialA, ""), ""))
	neigh := ""
	pingOK := false
	r.f.OnQuery = func(argv []string) (string, bool) {
		switch argv[0] {
		case "ip":
			if argv[1] == "neigh" {
				return neigh, true
			}
		case "ping":
			return "", pingOK
		}
		return "", false
	}
	r.pass(c)
	for _, w := range []string{"ip link set dev usb0 up", "ip addr replace 10.48.1.1/24 dev usb0",
		"ip route replace 192.168.150.0/24 via 10.48.1.2 dev usb0 proto 83"} {
		if !r.has(w) {
			t.Fatalf("missing %q in\n%s", w, r.calls())
		}
	}
	if r.has("udhcpc") || r.has("ip rule") || r.has("table 6100") {
		t.Fatalf("no DHCP client or table for this direction:\n%s", r.calls())
	}
	l := r.link("u1")
	expectState(t, l, "up", "no_peer_yet")
	if l.IP != "10.48.1.1" || l.Peer != "10.48.1.2" || l.Inet != nil || l.Table != 0 {
		t.Fatalf("%+v", l)
	}
	r.clk.advance(PeerGrace)
	r.pass(c)
	expectState(t, r.link("u1"), "up", "no_peer_wrong_mode")
	// The board answers a ping.
	pingOK = true
	r.clk.advance(PingEvery)
	r.pass(c)
	r.pass(c)
	expectState(t, r.link("u1"), "up", "")
	// Then a neighbour entry keeps it fresh.
	pingOK, neigh = false, "10.48.1.2 lladdr 02:00:5e:00:00:01 REACHABLE\n"
	r.clk.advance(time.Minute)
	r.pass(c)
	expectState(t, r.link("u1"), "up", "")
	// Gone for 16 s: no_peer_yet (heard from less than 20 s ago), then wrong mode.
	neigh = "10.48.1.2 dev usb0 FAILED\n"
	r.clk.advance(16 * time.Second)
	r.pass(c)
	expectState(t, r.link("u1"), "up", "no_peer_yet")
	r.clk.advance(5 * time.Second)
	r.pass(c)
	expectState(t, r.link("u1"), "up", "no_peer_wrong_mode")
}

func TestReEnumerationMovesTheLink(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	r.pass(c)
	expectState(t, r.link("u1"), "up", "")
	// The board switched to uplink mode (the link saved as router-is-the-router) and is back as usb0.
	r.unplug("1-1")
	r.board("1-1", serialA, ProductNet, "usb0", 12)
	c = r.cfg(cfgWith(phoneLink("u1", serialA, ""), ""))
	r.f.Reset()
	r.pass(c)
	for _, w := range []string{"kill 1000", "ip rule del pref 950 oif eth1 lookup 61000", "ip addr del 192.168.172.100/24 dev eth1",
		"ip link set dev usb0 up", "ip addr replace 10.48.1.1/24 dev usb0"} {
		if !r.has(w) {
			t.Fatalf("missing %q in\n%s", w, r.calls())
		}
	}
	if l := r.link("u1"); l.Iface != "usb0" || l.State != "up" {
		t.Fatalf("%+v", l)
	}
}

func TestAbsentAndStoppedLinks(t *testing.T) {
	r := newRig(t)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, "")+","+rc32Link("u2", serialB, `,"enabled":false`), ""))
	r.pass(c)
	expectState(t, r.link("u1"), "absent", "")
	expectState(t, r.link("u2"), "stopped", "")
	// A board without USB networking is absent for its link (and offered "turn on USB networking").
	r.board("1-1", serialA, ProductConsole, "", 0)
	r.pass(c)
	expectState(t, r.link("u1"), "absent", "")
	st := r.m.Status(c)
	if len(st.Boards) != 1 || st.Boards[0].Networking || st.Boards[0].LinkID != "u1" {
		t.Fatalf("%+v", st.Boards)
	}
	// SegAP not running: every link stopped.
	r.m.Pass(c, false)
	if st := r.m.Status(c); st.Running || st.Links[0].State != "stopped" {
		t.Fatalf("%+v", st)
	}
}

func TestUnpluggedOrRemovedLinkIsUndone(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	r.pass(c)
	// Removed from the config: everything goes and the interface is taken down.
	r.f.Reset()
	r.pass(r.cfg(cfgWith("", "")))
	for _, w := range []string{"kill 1000", "ip rule del pref 950 from 192.168.172.100 lookup 61000", "ip addr del 192.168.172.100/24 dev eth1",
		"ip link set dev eth1 down"} {
		if !r.has(w) {
			t.Fatalf("missing %q in\n%s", w, r.calls())
		}
	}
	// Unplugged: the same, without "down" (the interface is gone).
	r2 := newRig(t)
	r2.board("1-1", serialA, ProductNet, "eth1", 7)
	r2.pass(c)
	r2.udhcpcRuns("u1", "eth1", "1000")
	r2.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	r2.pass(c)
	r2.unplug("1-1")
	r2.f.Reset()
	r2.pass(c)
	expectState(t, r2.link("u1"), "absent", "")
	if !r2.has("ip addr del 192.168.172.100/24 dev eth1") || r2.has("ip link set dev eth1 down") {
		t.Fatalf("%s", r2.calls())
	}
}

func TestSlotsAndRulesForTwoBoards(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	r.board("1-2", serialB, ProductNet, "eth2", 8)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, `,"remoteSubnets":[]`)+","+rc32Link("u2", serialB, `,"remoteSubnets":[]`), ""))
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.udhcpcRuns("u2", "eth2", "1001")
	r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	r.m.Dhcp(bound("eth2", "192.168.181.100", "192.168.181.1"))
	r.pass(c)
	if !r.has("ip rule add pref 950 oif eth1 lookup 61000") || !r.has("ip rule add pref 951 oif eth2 lookup 61001") {
		t.Fatalf("%s", r.calls())
	}
	// Two boards with the same lease subnet: the later one in the config gives way.
	r.m.Dhcp(bound("eth2", "192.168.172.101", "192.168.172.1"))
	r.pass(c)
	expectState(t, r.link("u1"), "up", "")
	expectState(t, r.link("u2"), "error", "subnet_conflict")
}

func TestCleanupFromTheRouterState(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	r.pass(c)
	// segapd crashed: a new process only has the router.
	r.f.Queries["ip -4 rule show"] = "0:\tfrom all lookup local\n950:\tfrom 192.168.172.100 lookup 61000\n950:\tfrom all oif eth1 lookup 61000\n961:\tfrom all iif br-sg-g1 lookup 61101\n1001:\tfrom all iif wan lookup 1\n"
	r.f.Queries["ip -4 route show table all"] = "default via 192.168.172.1 dev eth1 table 61000\n192.168.150.0/24 via 192.168.172.1 dev eth1 proto 83\n" +
		"default via 192.168.112.1 dev wan table 1\n"
	r.f.Reset()
	if err := Cleanup(r.f, DefaultPaths(), false, t.Logf); err != nil {
		t.Fatal(err)
	}
	want := []string{"kill 1000", "rm -f /tmp/segap/udhcpc.u1.pid", "ip addr del 192.168.172.100/24 dev eth1",
		"echo 1 > /proc/sys/net/ipv4/conf/eth1/rp_filter", "echo 0 > /proc/sys/net/ipv6/conf/eth1/disable_ipv6",
		"ip rule del pref 950 from 192.168.172.100 lookup 61000", "ip rule del pref 950 oif eth1 lookup 61000",
		"ip route flush table 61000", "ip -4 route flush table main proto 83", "rm -f /tmp/segap/usb.json"}
	for _, w := range want {
		if !r.has(w) {
			t.Fatalf("missing %q in\n%s", w, r.calls())
		}
	}
	for _, never := range []string{"pref 961", "pref 1001", "table 1\n", "ifup"} {
		if strings.Contains(r.calls()+"\n", never) {
			t.Fatalf("touched %q:\n%s", never, r.calls())
		}
	}
}

func TestStopUndoesEverything(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	r.pass(c)
	r.f.Reset()
	if err := r.m.Stop(); err != nil {
		t.Fatal(err)
	}
	for _, w := range []string{"kill 1000", "ip rule del pref 950 oif eth1 lookup 61000", "ip route del default via 192.168.172.1 dev eth1 table 61000",
		"ip addr del 192.168.172.100/24 dev eth1", "echo 1 > /proc/sys/net/ipv4/conf/eth1/rp_filter", tetherUpCall} {
		if !r.has(w) {
			t.Fatalf("missing %q in\n%s", w, r.calls())
		}
	}
	if st := r.m.Status(c); st.Running || st.Links[0].State != "stopped" || len(r.m.Facts().Links) != 0 {
		t.Fatalf("%+v", st)
	}
	if _, ok := r.f.Files["/tmp/segap/usb.json"]; ok {
		t.Fatal("state file left")
	}
}

func TestUsbNetPlan(t *testing.T) {
	c := newRig(t).cfg(cfgWith(rc32Link("u1", serialA, "")+","+phoneLink("u2", serialB, `,"gateway":"10.48.2.1","peerIp":"10.48.2.2","remoteSubnets":[]`), ""))
	info := &render.UsbInfo{Links: []render.UsbLinkInfo{
		{ID: "u1", Mode: "RC32_ROUTER", State: "up", Iface: "eth1", IP: "192.168.172.100", Prefix: 24, Peer: "192.168.172.1",
			Subnet: "192.168.172.0/24", Remotes: []string{"192.168.150.0/24"}, Table: 61001},
		{ID: "u2", Mode: "PHONE_ROUTER", State: "up", Iface: "usb0", IP: "10.48.2.1", Prefix: 24, Peer: "10.48.2.2", Subnet: "10.48.2.0/24"},
	}}
	got := render.UsbNetFor(c, info).Script()
	for _, w := range []string{"ip addr replace 192.168.172.100/24 dev eth1\n", "ip addr replace 10.48.2.1/24 dev usb0\n",
		"ip rule add pref 951 from 192.168.172.100 lookup 61001\n", "ip rule add pref 951 oif eth1 lookup 61001\n"} {
		if !strings.Contains(got, w) {
			t.Fatalf("missing %q in\n%s", w, got)
		}
	}
	// Not up: nothing.
	info.Links[0].State, info.Links[1].State = "error", "starting"
	if s := render.UsbNetFor(c, info).Script(); s != "" {
		t.Fatalf("%s", s)
	}
}

func TestADownInterfaceIsBroughtUp(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	r.f.Files["/sys/class/net/eth1/flags"] = []byte("0x1003\n")
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	r.f.Reset()
	r.pass(c)
	if r.has("ip link set dev eth1 up") {
		t.Fatalf("an up interface was set up again:\n%s", r.calls())
	}
	// netifd took it down (GL's ifdown of its tethering, after SegAP's first pass).
	r.f.Files["/sys/class/net/eth1/flags"] = []byte("0x1002\n")
	r.pass(c)
	if !r.has("ip link set dev eth1 up") {
		t.Fatalf("%s", r.calls())
	}
}

// A board that is the router and holds a lease but stops answering (seen on a GL-AXT1800: an RC32 restarted and its
// USB network stayed silent for hours while the link said "up"): after BoardSilent the link starts over, then again
// after a doubling wait while it stays silent; answering again resets the wait.
func TestSilentBoardRestartsTheLink(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	answers := true
	r.f.OnQuery = func(argv []string) (string, bool) {
		if argv[0] == "ping" && argv[len(argv)-1] == "192.168.172.1" {
			return "", answers
		}
		return "", false
	}
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	r.pass(c)
	expectState(t, r.link("u1"), "up", "")
	// It answers pings: up for as long as it does.
	for i := 0; i < 12; i++ {
		r.clk.advance(PingEvery)
		r.pass(c)
	}
	expectState(t, r.link("u1"), "up", "")
	// Silent: still up until BoardSilent has passed, then the link starts over (the DHCP client killed and started).
	answers = false
	r.clk.advance(BoardSilent - PingEvery)
	r.pass(c)
	expectState(t, r.link("u1"), "up", "")
	r.f.Reset()
	r.clk.advance(PingEvery)
	r.pass(c)
	if !r.has("kill 1000") {
		t.Fatalf("the silent board's link was not started over:\n%s", r.calls())
	}
	expectState(t, r.link("u1"), "starting", "")
	if l := r.link("u1"); l.ID != "u1" || l.Iface != "eth1" {
		t.Fatalf("the restarted link lost its identity: %+v", l)
	}
	// The next pass takes the interface over again with a new DHCP client.
	r.f.Reset()
	r.pass(c)
	if !r.has("/sbin/udhcpc -i eth1") {
		t.Fatalf("no new DHCP client:\n%s", r.calls())
	}
	// A new lease from a board that still doesn't answer pings: the second restart waits 2 x BoardRestart.
	r.udhcpcRuns("u1", "eth1", "1001")
	r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	r.pass(c)
	r.f.Reset()
	r.clk.advance(BoardSilent + PingEvery)
	r.pass(c)
	if r.has("kill 1001") {
		t.Fatal("restarted again before the doubled wait")
	}
	r.clk.advance(2*BoardRestart - BoardSilent)
	r.pass(c)
	if !r.has("kill 1001") {
		t.Fatalf("not restarted after the doubled wait:\n%s", r.calls())
	}
	// It answers again after the next lease: the count starts over.
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1002")
	r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	answers = true
	r.pass(c)
	r.clk.advance(PingEvery)
	r.pass(c)
	expectState(t, r.link("u1"), "up", "")
	if n := r.m.links["u1"].silentRestarts; n != 0 {
		t.Fatalf("silent restarts %d after the board answered again", n)
	}
}

// A neighbour entry counts as an answer (no ping needed).
func TestBoardSeenByNeighbourEntry(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.f.OnQuery = func(argv []string) (string, bool) {
		if argv[0] == "ip" && len(argv) > 1 && argv[1] == "neigh" {
			return "192.168.172.1 lladdr 02:00:5e:10:20:31 REACHABLE\n", true
		}
		return "", false // no ping answers
	}
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	r.pass(c)
	for i := 0; i < 20; i++ {
		r.clk.advance(PingEvery)
		r.pass(c)
	}
	expectState(t, r.link("u1"), "up", "")
}

// Every restart of a board brings its interface back with a new index: the records of the gone ones are dropped,
// and the state file stays the same from pass to pass (it was rewritten, and logged, every pass).
func TestReEnumeratedBoardsLeaveNoRecords(t *testing.T) {
	r := newRig(t)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	for i, idx := range []int{7, 8, 9, 10} {
		if i > 0 {
			r.unplug("1-1")
			r.pass(c)
		}
		r.board("1-1", serialA, ProductNet, "eth1", idx)
		r.pass(c)
	}
	if len(r.m.orig) != 1 {
		t.Fatalf("records %v, want only eth1/10", r.m.orig)
	}
	if _, ok := r.m.orig["eth1/10"]; !ok {
		t.Fatalf("records %v", r.m.orig)
	}
	// Two records with one name (a board back under its old name before the old record was pruned): a stable order.
	r.m.orig["eth1/3"] = &sysctls{Iface: "eth1", Ifindex: 3, RpFilter: "1"}
	r.f.Files["/sys/class/net/eth1/ifindex"] = []byte("10\n")
	r.m.savedState = ""
	r.m.saveState()
	first := r.m.savedState
	for i := 0; i < 20; i++ {
		r.m.savedState = ""
		r.m.saveState()
		if r.m.savedState != first {
			t.Fatalf("state differs between passes:\n%s\n%s", first, r.m.savedState)
		}
	}
}

// A STALE neighbour entry is no answer for a board that is the router: it is pinged, and silent it is restarted.
func TestStaleNeighbourIsNoAnswer(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	pinged := 0
	r.f.OnQuery = func(argv []string) (string, bool) {
		if argv[0] == "ip" && len(argv) > 1 && argv[1] == "neigh" {
			return "192.168.172.1 lladdr 02:00:5e:10:20:31 STALE\n", true
		}
		if argv[0] == "ping" {
			pinged++
		}
		return "", false
	}
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.m.Dhcp(bound("eth1", "192.168.172.100", "192.168.172.1"))
	r.pass(c)
	r.f.Reset()
	for i := 0; i < 6; i++ {
		r.clk.advance(PingEvery)
		r.pass(c)
	}
	if pinged == 0 || !r.has("kill 1000") {
		t.Fatalf("pinged %d; calls:\n%s", pinged, r.calls())
	}
}

// The first plan of a start is made before the first pass: a board is closed in it, whatever it is for.
func TestTheFirstPlanKnowsTheBoards(t *testing.T) {
	r := newRig(t)
	r.m.Foreign = func(netdev string) bool { return netdev == "eth3" }
	if f := r.m.Facts(); f != nil {
		t.Fatalf("no board: %+v", f)
	}
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	r.board("1-2", serialB, ProductNet, "eth3", 9)
	c := r.cfg(cfgWith(phoneLink("u1", serialA, ""), ""))
	first := func(when string) {
		t.Helper()
		f := r.m.Facts()
		if f == nil || strings.Join(f.Netdevs, ",") != "eth1" || len(f.Links) != 0 {
			t.Fatalf("%s: %+v", when, f)
		}
		if nft := render.Render(c, &render.SysInfo{Usb: f}).Nft; strings.Count(nft, `ifname "eth1" counter drop`) != 3 {
			t.Fatalf("%s: the board isn't closed:\n%s", when, nft)
		}
	}
	first("before the first pass")
	if len(r.f.Calls) != 0 {
		t.Fatalf("asking changes something:\n%s", r.calls())
	}
	r.pass(c)
	if f := r.m.Facts(); len(f.Links) != 1 {
		t.Fatalf("after a pass: %+v", f)
	}
	if err := r.m.Stop(); err != nil {
		t.Fatal(err)
	}
	first("a new start after a stop")
}
