package usbport

import (
	"strings"
	"testing"
)

func TestTheFirewallComesBack(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	b.run(40)
	want := b.guard
	b.guard = ""
	b.w.nft = true // as the kernel tells it
	b.run(1)
	if b.guard != want {
		t.Error("the table stays away")
	}
	b.guard = ""
	b.run(40) // also when it doesn't
	if b.guard != want {
		t.Error("the table stays away without a message")
	}
}

func TestNothingGoesOnWithoutTheTable(t *testing.T) {
	const file = "/proc/sys/net/ipv4/conf/" + Dev + "/forwarding"
	b := newBoard(t)
	b.Files["/proc/sys/net/ipv4/ip_forward"] = []byte("1\n") // Docker
	b.must(b.p.Up())
	if readTrim(b, file) != "0" {
		t.Error("the kernel would pass on what comes from the cable")
	}
	b.Files[file] = []byte("1\n") // somebody switches it on for all
	b.run(6)
	if readTrim(b, file) != "0" {
		t.Error("it stays on")
	}
	// The way out in the role wan needs it for the answers.
	b.Files[File] = []byte(`{"role":"wan"}`)
	b.must(b.p.bringStored())
	b.run(6)
	if readTrim(b, file) != "1" {
		t.Error("SegAP's networks get no answers")
	}
}

func TestSegapStartsAndStops(t *testing.T) {
	b := newBoard(t)
	b.Files[File] = []byte(`{"role":"lan"}`)
	b.must(b.p.Up())
	conf := func() string { return string(b.Files[dnsmasqConf]) }
	if !strings.Contains(conf(), "port=0\n") || !strings.Contains(conf(), "dhcp-option=3\n") || !strings.Contains(conf(), ",2m\n") {
		t.Errorf("a gateway without a way on:\n%s", conf())
	}
	if g := b.p.Get().State; g.Internet != "stopped" || !strings.Contains(g.Notice, "SegAP is stopped") {
		t.Errorf("%+v", g)
	}
	b.onward, b.w.nft = true, true
	b.run(1)
	if !strings.Contains(conf(), "port=10054\n") || !strings.Contains(conf(), "dhcp-option=3,192.168.198.1\n") ||
		!strings.Contains(conf(), "dhcp-option=6,192.168.198.1\n") || !strings.Contains(conf(), ",5m\n") {
		t.Errorf("no gateway:\n%s", conf())
	}
	if !strings.Contains(b.guard, "redirect to :10054") || b.p.Get().State.Internet != "on" {
		t.Error(b.guard, b.p.Get().State)
	}
	b.routes = "[]"
	if g := b.p.Get().State; g.Internet != "none" {
		t.Errorf("%+v", g)
	}
	// A restart of the daemon doesn't take the gateway back.
	b.onward, b.w.nft = false, true
	b.run(20)
	b.onward, b.w.nft = true, true
	b.run(60)
	if n := strings.Count(b.Changes(), "cat > "+dnsmasqConf); n != 2 || b.plugs != 1 {
		t.Errorf("written %d times, %d plugs", n, b.plugs)
	}
	b.onward, b.w.nft = false, true
	b.run(100)
	if !strings.Contains(conf(), "port=0\n") {
		t.Error("still a gateway")
	}
}

// The computer on the cable has internet and a home network of its own, the board's.
func TestAComputerWithItsOwnInternet(t *testing.T) {
	b := newBoard(t)
	b.pc = &pc{}
	b.Files[File] = []byte(`{"role":"lan"}`)
	b.must(b.p.Up())
	b.run(10)
	if b.pc.gateway != "" || b.pc.dns != "" {
		t.Errorf("%+v", b.pc)
	}
	b.onward, b.w.nft = true, true
	b.run(65)
	if b.pc.gateway != "192.168.198.1" || b.pc.dns != "192.168.198.1" {
		t.Errorf("no internet for a computer without its own: %+v", b.pc)
	}
	if b.pc.metric < 1000 {
		t.Errorf("Windows would send half of its connections through the board: %+v", b.pc)
	}
	// SegAP stops. Nothing re-plugs the port, which would end somebody's SSH, so the computer has to ask by itself, and soon.
	b.onward, b.w.nft = false, true
	b.run(215)
	if b.pc.gateway != "" && b.pc.metric < 1000 || b.pc.dns != "" || b.plugs != 1 {
		t.Errorf("a dead gateway or DNS server: %+v, %d plugs", b.pc, b.plugs)
	}

	// "Internet" off: its own router and DNS server must not be behind the board.
	b.onward, b.w.nft = true, true
	b.run(65)
	closed := with(Lan, func(c *Config) { c.Lan.Internet = false })
	_, err := b.p.Set(closed, ByUser)
	b.must(err)
	b.run(10)
	b.must(b.p.Keep())
	if b.pc.gateway != "" || b.pc.ways != nil {
		t.Errorf("%+v", b.pc)
	}
	// Somebody whose computer is elsewhere switches the route on. A new one needs no re-plug.
	closed.Lan.HomeRoute = true
	_, err = b.p.Set(closed, ByUser)
	b.must(err)
	plugs := b.plugs
	b.run(10)
	b.must(b.p.Keep())
	b.run(145)
	if len(b.pc.ways) != 1 || b.pc.ways[0] != "192.0.2.0/24" || b.plugs != plugs {
		t.Errorf("%+v, %d plugs", b.pc, b.plugs-plugs)
	}
	// It ends with SegAP, but not with a restart of it.
	b.onward, b.w.nft = false, true
	b.run(40)
	b.onward, b.w.nft = true, true
	b.run(40)
	if b.pc.ways == nil || b.plugs != plugs {
		t.Errorf("%+v, %d plugs", b.pc, b.plugs-plugs)
	}
	b.onward, b.w.nft = false, true
	b.run(80)
	if b.pc.ways != nil || b.plugs != plugs+1 {
		t.Errorf("a route to nowhere: %+v, %d plugs", b.pc, b.plugs-plugs)
	}
	b.run(300)
	if b.plugs != plugs+1 {
		t.Errorf("%d plugs", b.plugs-plugs)
	}
	b.onward, b.w.nft = true, true
	b.run(65)
	if b.pc.ways == nil {
		t.Error("the route doesn't come back")
	}
}

func TestTheWatcherRests(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	b.run(10)
	b.looks = 0
	b.run(300)
	if b.looks > 100 {
		t.Errorf("%d looks in 5 minutes without anything to do", b.looks)
	}
	// But a change is made when it was announced for.
	_, err := b.p.Set(with(Lan), ByUser)
	b.must(err)
	b.run(4)
	b.role(Lan, "192.168.198.1")
}

func TestTheUplinkGetsTheSameNetwork(t *testing.T) {
	b := newBoard(t)
	b.Files[File] = []byte(`{"role":"lan"}`)
	b.must(b.p.Up())
	b.run(5)
	free := b.addrs
	b.addrs, b.w.net = `[{"ifname":"wlan0","addr_info":[{"local":"192.168.198.77","prefixlen":24}]}]`, true
	b.run(5)
	b.role(Lan, "192.168.198.1") // it may be a moment only
	b.run(20)
	b.role(Lan, "192.168.199.1")
	b.addrs, b.w.net = free, true
	b.run(60)
	b.role(Lan, "192.168.199.1") // no need to go back

	// An address somebody chose doesn't move: the port waits as off.
	b.Files[File] = []byte(`{"role":"lan","lan":{"ip":"192.168.180.1"}}`)
	b.must(b.p.bringStored())
	b.role(Lan, "192.168.180.1")
	b.addrs, b.w.net = `[{"ifname":"wlan0","addr_info":[{"local":"192.168.180.77","prefixlen":24}]}]`, true
	b.run(20)
	b.role(Off, "10.55.0.1")
	if n := b.p.Get().State.Notice; !strings.Contains(n, "192.168.180.0/24 on wlan0") {
		t.Error(n)
	}
	b.addrs, b.w.net = free, true
	b.run(20)
	b.role(Lan, "192.168.180.1")
}

func TestOffWithoutItsAddress(t *testing.T) {
	b := newBoard(t)
	b.addrs = `[{"ifname":"eth0","addr_info":[{"local":"10.55.0.20","prefixlen":24}]}]`
	b.must(b.p.Up())
	b.role(Off, "")
	if b.HasCall("systemctl restart "+unitDHCP) || !strings.Contains(b.p.Get().State.Notice, "only the console") {
		t.Error(b.p.Get().State.Notice)
	}
}

func TestADeadGatewayLosesTheRoute(t *testing.T) {
	b := newBoard(t)
	b.Files[File] = []byte(`{"role":"wan","wan":{"prefer":"first"}}`)
	b.must(b.p.Up())
	env := map[string]string{"ip": "192.168.137.20", "mask": "24", "router": "192.168.137.1", "dns": "192.168.137.1", "serverid": "192.168.137.1"}
	b.must(b.p.DHCPEvent("bound", func(k string) string { return env[k] }))
	if !b.HasCall("ip -4 route replace default via 192.168.137.1 dev usbotg0 proto static metric 50 onlink") {
		t.Error("no default route")
	}
	b.answers["192.168.137.1"] = true
	b.run(60)
	if l := b.p.Get().State; l.Internet != "on" || l.HostAddress != "192.168.137.1" {
		t.Errorf("%+v", l)
	}
	b.Reset()
	b.answers["192.168.137.1"] = false // the cable is out, the board can't feel it
	b.run(35)
	if !b.HasCall("ip -4 route flush default dev usbotg0") || b.p.Get().State.Internet != "none" {
		t.Errorf("the board stays without internet: %+v", b.p.Get().State)
	}
	b.answers["192.168.137.1"] = true
	b.run(25)
	if b.p.Get().State.Internet != "on" {
		t.Error("the route stays away")
	}
	// Another host.
	b.Reset()
	b.Files[sysNet+"/"+Dev+"/carrier_up_count"] = []byte("1\n") // the link was away for less than the watcher's look
	b.run(6)
	if !b.HasCall("systemctl restart " + unitClient) {
		t.Error("it keeps the old host's address")
	}
}

func TestSeen(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	b.run(20)
	if l := b.p.Get().State.Link; l != "never" {
		t.Error(l)
	}
	b.Files[sysNet+"/"+Dev+"/statistics/rx_packets"] = []byte("12\n")
	b.lease("pc<b>", "10.55.0.3")
	b.run(20)
	if l := b.p.Get().State; l.Link != "seen" || l.HostName != "pcb" {
		t.Errorf("%+v", l)
	}
	b.run(100)
	if l := b.p.Get().State.Link; l != "now-unknown" {
		t.Error(l)
	}
	if !b.known["10.55.0.3"] {
		t.Error("nobody asked the quiet host")
	}
}

func TestItComesBackWhenItIsGone(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	b.run(3)
	b.Files[gadget+"/UDC"] = []byte("\n")
	b.run(15)
	b.role(Off, "10.55.0.1")
	if b.plugs != 2 {
		t.Error(b.plugs)
	}
}
