package web

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// recorded is a device as linux/facts recorded it.
func recorded(t *testing.T, name string) *system.Fake {
	t.Helper()
	f := system.NewFake()
	for q, file := range map[string]string{"ip -j -d addr show": "-addr.json", "ip -j -4 route show table main": "-route.json"} {
		data, err := os.ReadFile("../linux/facts/testdata/" + name + file)
		if err != nil {
			t.Fatal(err)
		}
		f.Queries[q] = string(data)
	}
	for _, d := range []string{"wlan0", "wlan1"} {
		f.Files["/sys/class/net/"+d+"/uevent"] = []byte("DEVTYPE=wlan\n")
	}
	f.Files["/sys/bus/usb/devices/1-1.4/idVendor"] = []byte("303a\n") // the HaLow board of zero2w
	f.Files["/sys/bus/usb/devices/1-1.4/idProduct"] = []byte("4071\n")
	return f
}

// TestWanted: the interfaces of the recorded devices.
func TestWanted(t *testing.T) {
	for name, want := range map[string]string{"docker": "eth0", "zero2w": "eth0 tailscale0 wlan0"} {
		f := recorded(t, name)
		links, err := facts.Links(f)
		if err != nil {
			t.Fatal(err)
		}
		d := newDoors(f, 8443, t.Logf)
		d.foreign = func(string) bool { return false }
		var got, all []string
		for _, l := range links {
			all = append(all, l.Name+":"+string(l.Kind))
			if len(l.Addrs) > 0 && d.wanted(l, links) {
				got = append(got, l.Name)
			}
		}
		if sortWords(got) != want {
			t.Errorf("%s: %q of %v", name, got, all)
		}
	}
	d := newDoors(system.NewFake(), 8443, t.Logf)
	d.sys.(*system.Fake).Files["/sys/class/net/eth0.7/uevent"] = []byte("DEVTYPE=vlan\n")
	d.foreign = func(dev string) bool { return dev == "eth7" }
	port := facts.Link{Name: "eth1", Kind: facts.KindEthernet, Bus: "usb", Master: "br0"}
	for _, x := range []struct {
		l    facts.Link
		want bool
	}{
		{facts.Link{Name: "eth1", Kind: facts.KindEthernet, Bus: "usb"}, true},
		{facts.Link{Name: "eth2", Kind: facts.KindEthernet, Bus: "usb", Board: true}, false}, // a HaLow board's link
		{facts.Link{Name: "eth7", Kind: facts.KindEthernet, Bus: "usb", Board: true}, true},  // the device's own connection
		{facts.Link{Name: "ve-x", Kind: facts.KindEthernet}, false},                          // a container's cable
		{facts.Link{Name: "eth0", Kind: facts.KindEthernet, Default: true}, true},            // SegAP in a container
		{facts.Link{Name: "eth0.7", Kind: facts.KindEthernet}, true},
		{facts.Link{Name: "br0", Kind: facts.KindBridge}, true},
		{facts.Link{Name: "br1", Kind: facts.KindBridge}, false}, // only virtual machines in it
		{facts.Link{Name: "br-sg-g1", Kind: facts.KindSegap}, false},
		{facts.Link{Name: "br-sgh123456789", Kind: facts.KindBridge}, false}, // of a network with a long id
		{facts.Link{Name: "docker0", Kind: facts.KindContainer}, false},
		{facts.Link{Name: "wg0", Kind: facts.KindVPN, Default: true}, false},
		{facts.Link{Name: "lo", Kind: facts.KindLoopback}, false},
		{facts.Link{Name: "usbotg0", Kind: facts.KindOther}, true},
		{facts.Link{Name: "tailscale0", Kind: facts.KindTailscale}, true},
	} {
		if got := d.wanted(x.l, []facts.Link{port, x.l, {Name: "wlan1", Kind: facts.KindWifi, Master: "br-sgh123456789"}}); got != x.want {
			t.Errorf("%s: %v", x.l.Name, got)
		}
	}
}

func sortWords(list []string) string {
	sort.Strings(list)
	return strings.Join(list, " ")
}

func itoa(n int) string { return strconv.Itoa(n) }

func TestPlaces(t *testing.T) {
	var said []string
	d := newDoors(system.NewFake(), 8443, func(f string, a ...any) { said = append(said, f) })
	links := []facts.Link{
		{Name: "lo", Index: 1, Kind: facts.KindLoopback}, {Name: "eth0", Index: 2, Kind: facts.KindEthernet, Bus: "pci"},
		{Name: "br-sg-g1", Index: 3, Kind: facts.KindSegap}, {Name: "ts", Index: 4, Kind: facts.KindTailscale}}
	list := func(s ...string) (out []netip.Addr) {
		for _, x := range s {
			out = append(out, netip.MustParseAddr(x))
		}
		return out
	}
	want, tailnet := d.places(links, map[int][]netip.Addr{
		1: list("127.0.0.1", "::1"), 2: list("192.168.1.5", "203.0.113.9", "100.64.0.9", "169.254.1.1", "fe80::5", "fd00::5", "2001:db8::5"),
		3: list("192.168.10.1"), 4: list("100.64.0.5", "fd7a:115c:a1e0::5", "192.168.9.9", "fe80::9")})
	if !tailnet {
		t.Error("the tailnet")
	}
	got := map[string]int{}
	for p := range want {
		got[p.dev+" "+p.addr.String()]++
	}
	for _, p := range []string{"eth0 192.168.1.5", "lo 192.168.1.5", "eth0 169.254.1.1", "lo 169.254.1.1", "eth0 fe80::5%eth0", "eth0 fd00::5", "lo fd00::5",
		"ts 100.64.0.5", "lo 100.64.0.5", "ts fd7a:115c:a1e0::5", "lo fd7a:115c:a1e0::5"} {
		if got[p] != 1 {
			t.Errorf("not on %s", p)
		}
		delete(got, p)
	}
	if len(got) != 0 {
		t.Errorf("also on %v", got)
	}
	if len(said) != 2 { // once for each address that isn't private
		t.Errorf("%v", said)
	}
}

// TestCertAddrs: strangers read the certificate. It doesn't tell them of SegAP's networks and of containers.
func TestCertAddrs(t *testing.T) {
	f := system.NewFake()
	f.Queries["ip -j -d addr show"] = `[{"ifindex":1,"ifname":"lo","link_type":"loopback"},
{"ifindex":2,"ifname":"eth0","link_type":"ether","parentbus":"pci"},{"ifindex":3,"ifname":"br-sg-g1","link_type":"ether","linkinfo":{"info_kind":"bridge"}},
{"ifindex":4,"ifname":"docker0","link_type":"ether","linkinfo":{"info_kind":"bridge"}}]`
	f.Queries["ip -j -4 route show table main"] = ""
	d := newDoors(f, 8443, t.Logf)
	d.addrs = func() (map[int][]netip.Addr, error) {
		a := netip.MustParseAddr
		return map[int][]netip.Addr{1: {a("127.0.0.1")}, 2: {a("192.168.1.5"), a("fe80::5"), a("fd00::5")}, 3: {a("192.168.10.1")}, 4: {a("172.17.0.1")}}, nil
	}
	if got := fmt.Sprint(d.pageAddrs()); got != "[192.168.1.5 fd00::5]" {
		t.Fatal(got)
	}
	dir := t.TempDir()
	c, _, err := certificate(dir, "mypi", d.pageAddrs)
	if err != nil {
		t.Fatal(err)
	}
	x, err := x509.ParseCertificate(c.Certificate[0])
	if err != nil || fmt.Sprint(x.IPAddresses) != "[192.168.1.5 fd00::5]" {
		t.Errorf("%v %v", x.IPAddresses, err)
	}
}

// TestDoors opens real listeners on the loopback interface.
func TestDoors(t *testing.T) {
	d := newDoors(system.NewFake(), 0, func(string, ...any) {})
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	d.port = l.Addr().(*net.TCPAddr).Port
	l.Close()
	lo, err := net.InterfaceByIndex(1)
	if err != nil {
		t.Skip("no loopback interface")
	}
	// A device whose port to the network is the loopback interface.
	f := d.sys.(*system.Fake)
	f.Queries["ip -j -d addr show"] = `[{"ifindex":1,"ifname":"` + lo.Name + `","flags":["UP","LOWER_UP"],"link_type":"ether","parentbus":"pci","addr_info":[]}]`
	f.Queries["ip -j -4 route show table main"] = ""
	addrs := map[int][]netip.Addr{1: {netip.MustParseAddr("169.254.0.1")}}
	if _, ok := d.follow(addrs); ok || len(d.open) != 0 {
		t.Errorf("an address that isn't there: %v %v", ok, d.open)
	}
	p := place{lo.Name, 1, netip.MustParseAddr("127.0.0.1")}
	open := func() {
		l, err := listenOn(p, d.port)
		if err != nil {
			t.Fatalf("SO_BINDTODEVICE: %v", err)
		}
		o := &door{Listener: l, conns: map[*conn]bool{}}
		d.mu.Lock()
		d.open[p] = o
		d.mu.Unlock()
		go d.accept(o)
	}
	open()
	var mu sync.Mutex
	var in []net.Conn
	go func() {
		for {
			c, err := d.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			in = append(in, c)
			mu.Unlock()
		}
	}()
	addr := netip.AddrPortFrom(p.addr, uint16(d.port)).String()
	// More connections than one visitor may have: the others are closed at once, without a byte.
	var out []net.Conn
	closed := 0
	for i := 0; i < maxFrom+10; i++ {
		c, err := net.Dial("tcp", addr)
		if err != nil {
			closed++
			continue
		}
		out = append(out, c)
	}
	time.Sleep(300 * time.Millisecond)
	for _, c := range out {
		_ = c.SetReadDeadline(time.Now().Add(20 * time.Millisecond))
		n, err := c.Read(make([]byte, 1))
		if ne, ok := err.(net.Error); n != 0 || !(ok && ne.Timeout()) {
			closed++
		}
	}
	mu.Lock()
	n := len(in)
	mu.Unlock()
	if n != maxFrom || closed != 10 {
		t.Errorf("%d taken, %d closed", n, closed)
	}
	// Whoever leaves makes room.
	mu.Lock()
	in[0].Close()
	in[0].Close()
	mu.Unlock()
	d.mu.Lock()
	if d.total != maxFrom-1 {
		t.Errorf("%d counted", d.total)
	}
	d.mu.Unlock()
	// The address goes away: the listener and its connections, too.
	was := d.open[p]
	if _, ok := d.follow(map[int][]netip.Addr{}); !ok || len(d.open) != 0 {
		t.Errorf("%v %v", ok, d.open)
	}
	// One that was taken at that moment, but not counted yet, ends as well.
	late, other := net.Pipe()
	defer other.Close()
	if d.admit(was, late) != nil {
		t.Error("a connection to a place that is gone")
	}
	time.Sleep(100 * time.Millisecond)
	if _, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
		t.Error("still open")
	}
	d.mu.Lock()
	if d.total != 0 || len(d.from) != 0 {
		t.Errorf("%d still counted, %v", d.total, d.from)
	}
	d.mu.Unlock()
	open()
	c, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatalf("not back: %v", err)
	}
	c.Close()
	d.Close()
	d.Close()
	if _, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
		t.Error("open after the end")
	}
}

func TestKernelAddrs(t *testing.T) {
	got, err := kernelAddrs()
	if err != nil {
		t.Fatal(err)
	}
	want, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	have := map[string]bool{}
	for _, list := range got {
		for _, a := range list {
			have[a.String()] = true
		}
	}
	for _, a := range want {
		if ip := a.(*net.IPNet).IP.String(); !have[ip] {
			t.Errorf("no %s in %v", ip, got)
		}
	}
}

// TestStart runs the whole server where it finds a real interface with a private address.
func TestStart(t *testing.T) {
	dir := t.TempDir()
	var mu sync.Mutex
	var log []string
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	addrs, _ := kernelAddrs()
	var dev *net.Interface
	var addr netip.Addr
	ifs, _ := net.Interfaces()
	for i := range ifs {
		for _, a := range addrs[ifs[i].Index] {
			if a.Is4() && a.IsPrivate() {
				dev, addr = &ifs[i], a
			}
		}
	}
	if dev == nil {
		t.Skip("no private address here")
	}
	f := system.NewFake()
	f.Queries["ip -j -d addr show"] = `[{"ifindex":1,"ifname":"lo","link_type":"loopback"},{"ifindex":` + itoa(dev.Index) + `,"ifname":"` + dev.Name +
		`","flags":["UP","LOWER_UP"],"link_type":"ether","parentbus":"pci","addr_info":[]}]`
	f.Queries["ip -j -4 route show table main"] = ""
	s, err := Start(ctx, Options{Port: port, EtcDir: dir, RunDir: dir, Sys: f, Helper: &keeper{state: "set", password: pw1}, Hostname: func() string { return "mypi" },
		Logf: func(f string, a ...any) { mu.Lock(); defer mu.Unlock(); log = append(log, f) }})
	if err != nil {
		t.Fatal(err)
	}
	at := netip.AddrPortFrom(addr, uint16(port)).String()
	var c *tls.Conn
	for i := 0; i < 50; i++ {
		if c, err = tls.Dial("tcp", at, &tls.Config{InsecureSkipVerify: true}); err == nil {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("%v %v", err, log)
	}
	_, _ = io.WriteString(c, "GET /api/session HTTP/1.1\r\nHost: mypi.local\r\nConnection: close\r\n\r\n")
	data, _ := io.ReadAll(c)
	if !strings.Contains(string(data), `"state":"login"`) {
		t.Errorf("%s", data)
	}
	c.Close()
	if _, err := net.DialTimeout("tcp", "127.0.0.1:"+itoa(port), time.Second); err == nil {
		t.Error("the page is on 127.0.0.1")
	}
	cancel()
	s.Wait()
	if _, err := net.DialTimeout("tcp", at, time.Second); err == nil {
		t.Error("open after the end")
	}
}
