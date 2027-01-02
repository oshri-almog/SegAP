package wifi

import (
	"encoding/binary"
	"errors"
	"math/rand"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// air is what is between the access point and its devices: which way frames get through, and what the devices do.
type air struct {
	t    *testing.T
	w    *world
	up   func(start int) bool // frames of devices arrive; start counts from 1
	down func(start int) bool // frames to devices arrive
	devs []*airDev

	noServer bool // no DHCP server answers
	broken   error
	moved    int // networks: the third number of their addresses, from the second look on
	in       []tapFrame
	open     int
	asks     int
	h        *fakeHostapd
	joinAt   time.Time
	joins    func(*airDev) // a device has just joined
	moment   func()        // before each second
}

type airDev struct {
	mac     string
	vlan    int
	signal  int
	ip      string // its address now
	client  bool   // asks for one until it has one
	renews  bool   // it asks for its old address when it joins, and keeps it whatever comes
	mute    bool   // it sends nothing by itself and answers nothing
	sleeps  int    // the same, from so many seconds after it joined
	deaf    bool   // its own fault: nothing sent to it arrives
	joined  time.Time
	sta     *fakeSta
	loner   bool // it isn't let in: the wrong password
	renewed bool

	// It joins anew (lost_test.go), in the starts that are bad for it (nil: all). Seconds from its joining:
	awake, leaves, every int // it is heard and hears until awake; says goodbye at leaves (0: it doesn't); joins again at every (0: never)
	bad                  func(start int) bool
	left                 bool
	gaps                 []int // instead of every: seconds from each goodbye to the next joining, in turn
	stays                []int // instead of leaves
	visits               int
	reason               int // of its goodbye (0: 3, it wants to leave)

	// The password exchange doesn't come to its end, in these starts (shut_test.go).
	shut    func(start int) bool
	nextTry time.Time
	tries   int
}

func always(int) bool { return true }
func never(int) bool  { return false }

func newAir(t *testing.T) *air {
	w := newWorld(t)
	w.nextName = "wlan1"
	x := &air{t: t, w: w, up: always, down: always}
	w.m.tap = x.tap
	return x
}

func (x *air) sides() (map[string]side, error) {
	out := map[string]side{}
	for _, v := range []int{1, 2} {
		out["segap-5g-v"+strconv.Itoa(v)] = gatewayOf(v + x.moved)
	}
	return out, nil
}

func gatewayOf(vlan int) side {
	return side{mac: [6]byte{2, 0x5e, 0, 0, 0, byte(vlan)}, net: netip.MustParsePrefix("10.99." + strconv.Itoa(vlan) + ".1/24")}
}

func (x *air) tap(ports []render.Port) (tap, map[string]side, error) {
	if x.broken != nil {
		return nil, nil, x.broken
	}
	x.open++
	x.in = nil
	sides := map[string]side{}
	for _, p := range ports {
		sides[p.Name] = gatewayOf(int(p.Name[len(p.Name)-1] - '0'))
	}
	return x, sides, nil
}

func (x *air) close() { x.open-- }

func (x *air) next() (tapFrame, bool) {
	if len(x.in) == 0 {
		return tapFrame{}, false
	}
	f := x.in[0]
	x.in = x.in[1:]
	return f, true
}

func (d *airDev) port() string { return "segap-5g-v" + strconv.Itoa(d.vlan) }

func (x *air) idle(d *airDev) bool {
	if d.awake > 0 && x.w.now().Sub(d.joined) >= time.Duration(d.awake)*time.Second && x.badFor(d) {
		return true
	}
	return d.mute || d.sleeps > 0 && x.w.now().Sub(d.joined) >= time.Duration(d.sleeps)*time.Second
}

func (x *air) send(port string, f []byte) error {
	x.asks++
	if len(f) != 60 || binary.BigEndian.Uint16(f[20:]) != 1 {
		x.t.Errorf("not a question: %x", f)
	}
	for _, d := range x.devs {
		if d.sta == nil || d.port() != port || net.HardwareAddr(f[:6]).String() != d.mac || !x.down(x.w.starts()) || d.deaf || x.idle(d) ||
			d.ip != netip.AddrFrom4([4]byte(f[38:42])).String() {
			continue
		}
		x.from(d, arpFrame(d.mac, d.ip, f[6:12], f[28:32], 2))
	}
	return nil
}

// from is a frame of the device's: it arrives, or not.
func (x *air) from(d *airDev, f []byte) bool {
	if !x.up(x.w.starts()) {
		return false
	}
	x.h.with(func() { d.sta.rx++ })
	x.in = append(x.in, tapFrame{port: d.port(), data: f})
	return true
}

func arpFrame(mac, ip string, to, toIP []byte, op byte) []byte {
	m, _ := net.ParseMAC(mac)
	a := netip.MustParseAddr(ip).As4()
	f := append(append(append([]byte{}, to...), m...), 8, 6, 0, 1, 8, 0, 6, 4, 0, op)
	f = append(append(append(append(f, m...), a[:]...), to...), toIP...)
	return append(f, make([]byte, 18)...)
}

func dhcpFrame(kind byte, mac, ip string, server string) []byte {
	m, _ := net.ParseMAC(mac)
	b := make([]byte, 14+20+8+240)
	b[12], b[13] = 8, 0
	p := b[14:]
	p[0], p[9] = 0x45, 17
	d := p[28:]
	d[0], d[1], d[2] = 1, 1, 6
	copy(d[28:], m)
	if ip != "" {
		a := netip.MustParseAddr(ip).As4()
		copy(d[16:], a[:])
	}
	copy(d[236:], []byte{99, 130, 83, 99})
	b = append(b, 0, 53, 1, kind)
	if server != "" {
		a := netip.MustParseAddr(server).As4()
		b = append(append(b, 54, 4), a[:]...)
	}
	return append(b, 255, 0, 0)
}

// second lets the devices do what they do in one second.
func (x *air) second() {
	w := x.w
	if x.moment != nil {
		x.moment()
	}
	if h := w.hostapd(); h != x.h {
		x.h, x.joinAt = h, w.now().Add(3*time.Second)
		for _, d := range x.devs {
			d.sta, d.left, d.tries, d.nextTry = nil, false, 0, time.Time{}
		}
	}
	if x.h == nil || w.now().Before(x.joinAt) || !w.m.State("segap-5g").Up {
		return
	}
	for i, d := range x.devs {
		gw := gatewayOf(d.vlan + x.moved)
		server := gw.net.Addr().String()
		if x.comesAndGoes(d); d.left || x.knocks(d) {
			continue
		}
		if d.sta == nil {
			d.joined, d.renewed = w.now(), false
			d.visits++
			x.told(!d.loner, func() { d.sta = x.h.join(d.mac, d.vlan, pwA) })
			if x.joins != nil {
				x.joins(d)
			}
			x.h.with(func() { d.sta.away, d.sta.signal, d.sta.auth = true, d.signal, !d.loner }) // only its frames count
		}
		if d.loner || x.idle(d) || (int(w.now().Sub(d.joined).Seconds())-1)%3 != 0 {
			continue
		}
		own := "10.99." + strconv.Itoa(d.vlan+x.moved) + "." + strconv.Itoa(50+i)
		reply := func(kind byte) bool { // the server's
			if x.noServer {
				return false
			}
			x.in = append(x.in, tapFrame{port: d.port(), out: true, data: dhcpFrame(kind, d.mac, own, server)})
			return x.down(w.starts()) && !d.deaf
		}
		switch {
		case d.renews && !d.renewed:
			d.renewed = true
			if d.ip = own; x.from(d, dhcpFrame(dhcpRequest, d.mac, "", "")) {
				reply(dhcpAck)
			}
		case d.client && d.ip == "":
			if x.from(d, dhcpFrame(1, d.mac, "", "")) && reply(dhcpOffer) && x.from(d, dhcpFrame(dhcpRequest, d.mac, "", server)) && reply(dhcpAck) {
				d.ip = own
			}
		default: // some group frame
			x.h.with(func() {
				if x.up(w.starts()) {
					d.sta.rx++
				}
			})
		}
	}
}

func (x *air) run(seconds int) {
	for i := 0; i < seconds; i++ {
		x.second()
		x.w.run(1)
	}
}

func (x *air) start(devs ...*airDev) *air {
	x.devs = devs
	up(x.t, x.w)
	return x
}

// weak makes the adapter one whose driver is known to start badly.
func (x *air) weak() *air {
	x.w.mu.Lock()
	defer x.w.mu.Unlock()
	x.w.drv = "rtl8192cu"
	x.w.f.Links["/sys/bus/usb/devices/"+usbIf+"/driver"] = "../../../../bus/usb/drivers/" + x.w.drv
	return x
}

func (x *air) note() string { return x.w.m.State("segap-5g").Note }

func TestAGoodStartIsWatchedOnlyShortly(t *testing.T) {
	x := newAir(t).start(&airDev{mac: devA, vlan: 1, client: true}, &airDev{mac: devB, vlan: 2, renews: true})
	x.run(15)
	if x.open != 1 || x.asks == 0 {
		t.Fatalf("it isn't watched: %d open, %d questions", x.open, x.asks)
	}
	x.run(20)
	asks := x.asks
	if x.open != 0 || asks > 25 {
		t.Fatalf("it is still watched after 35 seconds: %d open, %d questions", x.open, asks)
	}
	// What happens later is none of its business: sleeping, broken and new devices.
	x.devs[0].mute, x.devs[1].deaf = true, true
	x.run(250)
	if x.asks != asks || x.w.starts() != 1 || x.note() != "" {
		t.Errorf("%d questions, %d starts, note %q", x.asks-asks, x.w.starts(), x.note())
	}
}

// The ways a start goes badly, each with one device: seconds until the access point is started again.
func TestABadStart(t *testing.T) {
	first := func(n int) bool { return n > 1 }
	for _, c := range []struct {
		name     string
		dev      airDev
		up, down func(int) bool
		lease    bool
		weak     bool
		atMost   int
	}{
		{"offers don't arrive", airDev{client: true}, always, first, false, false, 25},
		{"the answer to its old address doesn't arrive", airDev{renews: true}, always, first, false, false, 35},
		{"nothing is heard of a device that was here before", airDev{ip: "10.99.1.50"}, first, first, true, true, 60},
		{"nothing is heard of a device that is here for the first time", airDev{client: true}, first, first, false, true, 75},
		{"everything stops after some seconds", airDev{renews: true}, nil, nil, false, true, 115},
	} {
		t.Run(c.name, func(t *testing.T) {
			x := newAir(t)
			if c.weak {
				x.weak()
			}
			c.dev.mac, c.dev.vlan = devA, 1
			if x.up, x.down = c.up, c.down; c.up == nil {
				fine := func(n int) bool { return n > 1 || x.w.now().Sub(x.devs[0].joined) < 8*time.Second }
				x.up, x.down = fine, fine
			}
			if c.lease {
				x.w.file(platform.LeaseFile, "1798000000 "+devA+" 10.99.1.50 phone *\n")
			}
			x.start(&c.dev)
			x.run(10)
			if x.w.starts() != 1 {
				t.Fatal("too early")
			}
			n := 10
			for ; x.w.starts() == 1 && n < 300; n++ {
				x.run(1)
			}
			if n > c.atMost {
				t.Fatalf("started again after %d seconds", n)
			}
			t.Logf("started again after %d seconds", n)
			if x.w.unbinds() != 0 || !strings.Contains(x.note(), "had started badly") {
				t.Errorf("%d unbinds, note %q", x.w.unbinds(), x.note())
			}
			// The second start is a good one: nothing more happens, and nothing is said any more.
			x.run(60)
			if x.w.starts() != 2 || x.note() != "" || x.open != 0 {
				t.Errorf("%d starts, note %q, %d open", x.w.starts(), x.note(), x.open)
			}
		})
	}
}

// Devices that don't answer for reasons of their own.
func TestNoReasonToStartAgain(t *testing.T) {
	good := func() *airDev { return &airDev{mac: devA, vlan: 1, renews: true} }
	for _, c := range []struct {
		name  string
		devs  []*airDev
		lease string // of devB
		set   func(*air)
	}{
		{"nobody comes", nil, "", nil},
		{"a phone that sleeps soon after it joined", []*airDev{{mac: devB, vlan: 1, renews: true, sleeps: 10}}, "", nil},
		{"one that is here for the first time, and says nothing", []*airDev{{mac: devB, vlan: 1, mute: true}}, "", nil},
		{"a device with a fixed address", []*airDev{{mac: devB, vlan: 1, ip: "10.99.1.7"}}, "", nil},
		{"a fixed address, and says nothing of it", []*airDev{{mac: devB, vlan: 1, ip: "10.99.1.7", mute: true}}, "", nil},
		{"a fixed address, and an old lease", []*airDev{{mac: devB, vlan: 1, ip: "10.99.1.7"}}, "10.99.1.99", nil},
		{"a fixed address of another network", []*airDev{{mac: devB, vlan: 1, ip: "192.168.7.7"}}, "10.99.1.99", nil},
		{"at the edge", []*airDev{{mac: devB, vlan: 1, client: true, signal: -78}}, "", func(x *air) { x.down = never }},
		{"at the edge, with an old lease", []*airDev{{mac: devB, vlan: 1, ip: "10.99.1.99", mute: true, signal: -78}}, "10.99.1.99", nil},
		{"the wrong password", []*airDev{{mac: devB, vlan: 1, client: true, loner: true}}, "10.99.1.99", nil},
		{"no DHCP server", []*airDev{{mac: devB, vlan: 1, client: true}}, "", func(x *air) { x.noServer = true }},
		{"a broken device beside a good one", []*airDev{good(), {mac: devB, vlan: 1, client: true, deaf: true}}, "", nil},
		{"the broken one alone at first", []*airDev{{mac: devB, vlan: 2, client: true, deaf: true}, good()}, "", nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			x := newAir(t)
			if c.set != nil {
				c.set(x)
			}
			if c.lease != "" {
				x.w.file(platform.LeaseFile, "1798000000 "+devB+" "+c.lease+" phone *\n")
			}
			x.start(c.devs...)
			x.run(280) // then the cure of a deaf radio may begin with one that heard its only device last a while ago
			if x.w.starts() != 1 || x.note() != "" {
				t.Errorf("%d starts, note %q", x.w.starts(), x.note())
			}
		})
	}
}

// Devices that answered at first and then fall silent are a sign only with a driver known for it. With any other they are taken for
// sensors that sleep most of the time.
func TestDevicesThatFallSilent(t *testing.T) {
	for _, c := range []struct {
		devs, starts int
		weak         bool
	}{{1, 1, false}, {1, 2, true}, {2, 1, false}} {
		x := newAir(t)
		if c.weak {
			x.weak()
		}
		fine := func(n int) bool { return n > 1 || x.w.now().Sub(x.devs[0].joined) < 8*time.Second }
		x.up, x.down = fine, fine
		x.start([]*airDev{{mac: devA, vlan: 1, renews: true}, {mac: devB, vlan: 2, renews: true}}[:c.devs]...)
		x.run(130)
		if x.w.starts() != c.starts {
			t.Errorf("%+v: %d starts", c, x.w.starts())
		}
	}
}

// Sensors join, send something and switch their radio off without a goodbye, some so quickly that no question reaches them. An access point
// that has nobody else is left alone.
func TestSensorsThatSleep(t *testing.T) {
	x := newAir(t)
	x.w.file(platform.LeaseFile, "1798000000 "+devA+" 10.99.1.50 sensor *\n")
	x.start(&airDev{mac: devA, vlan: 1, ip: "10.99.1.50", mute: true}, &airDev{mac: devB, vlan: 2, client: true, sleeps: 6},
		&airDev{mac: devC, vlan: 2, renews: true, sleeps: 6})
	x.run(280)
	if x.w.starts() != 1 || x.note() != "" {
		t.Errorf("%d starts, note %q", x.w.starts(), x.note())
	}
}

// The same silence with two devices that never answered: a bad start, whatever the driver is.
func TestTwoOldDevicesThatAreNotHeard(t *testing.T) {
	x := newAir(t)
	fine := func(n int) bool { return n > 1 }
	x.up, x.down = fine, fine
	x.w.file(platform.LeaseFile, "1798000000 "+devA+" 10.99.1.50 phone *\n1798000000 "+devB+" 10.99.2.51 phone *\n")
	x.start(&airDev{mac: devA, vlan: 1, ip: "10.99.1.50"}, &airDev{mac: devB, vlan: 2, ip: "10.99.2.51"})
	x.run(80)
	if x.w.starts() != 2 {
		t.Errorf("%d starts", x.w.starts())
	}
}

// Nobody was here before, so there is no address to ask for: then two devices are needed, or a driver known for it. A phone doesn't
// wait so long: it leaves, and tries it again.
func TestNewDevicesThatAreNotHeard(t *testing.T) {
	for _, c := range []struct {
		name         string
		devs, starts int
		weak, leaves bool
	}{{"one", 1, 1, false, false}, {"two", 2, 2, false, false}, {"one that comes and goes", 1, 2, true, true}} {
		t.Run(c.name, func(t *testing.T) {
			x := newAir(t)
			if c.weak {
				x.weak()
			}
			fine := func(n int) bool { return n > 1 }
			x.up, x.down = fine, fine
			x.start([]*airDev{{mac: devA, vlan: 1, client: true}, {mac: devB, vlan: 2, client: true}}[:c.devs]...)
			for i := 0; i < 90; i++ {
				x.run(1)
				if d := x.devs[0]; c.leaves && x.w.starts() == 1 && d.sta != nil && x.w.now().Sub(d.joined) >= 25*time.Second {
					x.h.leave(d.mac)
					d.sta = nil
				}
			}
			if x.w.starts() != c.starts {
				t.Errorf("%d starts", x.w.starts())
			}
		})
	}
}

// A phone joins, and changes to the other access point at once, without a goodbye: hostapd still lists it here.
func TestAPhoneThatMovesToTheOtherBand(t *testing.T) {
	x := newAir(t)
	x.weak()
	x.w.file(platform.LeaseFile, "1798000000 "+devA+" 10.99.1.50 phone *\n")
	x.start(&airDev{mac: devA, vlan: 1, ip: "10.99.1.50", mute: true})
	x.run(12)
	if x.devs[0].sta == nil {
		t.Fatal("it didn't join")
	}
	eventually(t, "its joining is noted", func() bool { return !x.w.m.joinedElsewhere(devA, "segap-5g") && x.w.m.visitOf(devA) })
	x.w.m.visited(devA, "segap-2g", "br-sg-g1", x.w.now(), true)
	x.run(200)
	if x.w.starts() != 1 || x.note() != "" {
		t.Errorf("%d starts, note %q", x.w.starts(), x.note())
	}
}

func (m *Manager) visitOf(mac string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.visits[mac] != nil
}

// While nobody is there, a network gets another subnet: its access point goes on, and the trial with it.
func TestAnotherSubnetDuringTheTrial(t *testing.T) {
	x := newAir(t).start()
	x.run(20)
	x.moved = 4
	x.run(6)
	x.devs = []*airDev{{mac: devA, vlan: 1, client: true}}
	x.run(40)
	if x.w.starts() != 1 || x.open != 0 || x.asks == 0 {
		t.Errorf("%d starts, %d open, %d questions", x.w.starts(), x.open, x.asks)
	}
}

// Leases of two networks: the one of the network it is in counts.
func TestSeveralLeases(t *testing.T) {
	x := newAir(t)
	x.w.file(platform.LeaseFile, "1798000000 "+devA+" 10.99.2.50 phone *\n1798000000 "+devA+" 10.99.1.50 phone 01:02\n")
	x.start(&airDev{mac: devA, vlan: 1, ip: "10.99.1.50"})
	x.run(40)
	if x.asks == 0 || x.open != 0 {
		t.Errorf("%d questions, %d open", x.asks, x.open)
	}
}

// It never gets better: some starts at once, then growing pauses, and the truth in the status.
func TestStartsThatNeverHelp(t *testing.T) {
	x := newAir(t)
	x.down = never
	x.start(&airDev{mac: devA, vlan: 1, client: true})
	x.run(200)
	if x.w.starts() != 4 || x.w.unbinds() != 1 {
		t.Fatalf("%d starts, %d unbinds", x.w.starts(), x.w.unbinds())
	}
	if !strings.Contains(x.note(), "(3 times) didn't help") || !strings.Contains(x.note(), "Another USB Wi-Fi adapter may be better") {
		t.Errorf("note %q", x.note())
	}
	if n := strings.Count(strings.Join(x.w.logs, "\n"), "didn't help"); n != 1 {
		t.Errorf("logged %d times", n)
	}
	// segapd is started again: the pause goes on.
	other := New(x.w, x.w.m.Logf)
	other.tap, other.RunDir, other.Now, other.Sleep = x.tap, x.w.dir, x.w.now, x.w.m.Sleep
	x.w.m.Close()
	x.w.m, x.open = other, 0 // the process has ended
	if !other.Adopt(radio5) {
		t.Fatal("not taken over")
	}
	x.run(60)
	if x.w.starts() != 4 {
		t.Fatal("a restart of segapd made it forget the pause")
	}
	var at []time.Duration
	last, n := x.w.now(), x.w.starts()
	for i := 0; i < 24*3600/5 && len(at) < 8; i++ {
		x.run(5)
		if x.w.starts() != n {
			at, last, n = append(at, x.w.now().Sub(last).Round(time.Minute)), x.w.now(), x.w.starts()
		}
	}
	if len(at) < 8 || !slices.IsSortedFunc(at[1:7], func(a, b time.Duration) int { return int(a - b) }) || at[6] < 100*time.Minute || at[7] > 125*time.Minute {
		t.Errorf("the pauses are %v", at)
	}
	// It works all at once: that ends it.
	x.down = always
	x.run(60)
	if n := x.w.starts(); x.note() != "" || x.open != 0 {
		t.Errorf("%d starts, note %q", n, x.note())
	}
	if x.w.m.get("segap-5g", false).duds != 0 {
		t.Error("the pauses don't begin anew")
	}
	if err := other.Stop("segap-5g"); err != nil {
		t.Fatal(err)
	}
}

// It gets well while the next start has to wait.
func TestItGetsWellByItself(t *testing.T) {
	x := newAir(t)
	x.down = never
	x.start(&airDev{mac: devA, vlan: 1, renews: true})
	for i := 0; i < 200 && !strings.Contains(x.note(), "didn't help"); i++ {
		x.run(1)
	}
	x.run(200)
	n := x.w.starts()
	if !strings.Contains(x.note(), "didn't help") || n != 4 {
		t.Fatalf("%d starts, note %q", n, x.note())
	}
	x.down = always
	x.run(40)
	if x.w.starts() != n || x.note() != "" || x.open != 0 {
		t.Errorf("%d starts, note %q", x.w.starts(), x.note())
	}
}

// The devices leave while the next start has to wait: nothing is said about them any more.
func TestNobodyIsLeft(t *testing.T) {
	x := newAir(t)
	x.down = never
	x.start(&airDev{mac: devA, vlan: 1, client: true})
	x.run(200)
	x.h.leave(devA)
	x.devs = nil
	x.run(400)
	if x.w.starts() != 4 || x.note() != "" {
		t.Errorf("%d starts, note %q", x.w.starts(), x.note())
	}
}

// Without a look at the frames nothing is concluded.
func TestATrialWithoutATap(t *testing.T) {
	x := newAir(t)
	x.broken, x.down = errors.New("permission denied"), never
	x.start(&airDev{mac: devA, vlan: 1, client: true})
	x.run(200)
	if n := strings.Count(strings.Join(x.w.logs, "\n"), "permission denied"); x.w.starts() != 1 || n != 1 {
		t.Errorf("%d starts, logged %d times", x.w.starts(), n)
	}
	x.broken = nil
	x.run(20)
	if x.w.starts() != 2 {
		t.Error("it isn't tried again")
	}
}

func TestTrialFramesOfAnyKind(t *testing.T) {
	tr := &trial{on: true, who: map[string]*witness{devA: {there: true}}, sides: map[string]side{"p": gatewayOf(1)}}
	now := time.Now()
	good := [][]byte{arpFrame(devA, "10.99.1.5", make([]byte, 6), make([]byte, 4), 2), dhcpFrame(dhcpOffer, devA, "10.99.1.5", "10.99.1.1")}
	r := rand.New(rand.NewSource(1))
	for i := 0; i < 20000; i++ {
		f := slices.Clone(good[i%2])
		for n := r.Intn(4); n > 0; n-- {
			f[r.Intn(len(f))] = byte(r.Intn(256))
		}
		tr.frame(tapFrame{port: "p", out: i%3 == 0, data: f[:r.Intn(len(f)+1)]}, now)
	}
}

// rtw88 says of every frame with data that it was acknowledged. While something is sent to its devices all the time, their
// "inactive" time stays small, though the adapter hears nothing any more.
func TestADeafAdapterThatClaimsAcks(t *testing.T) {
	w := newWorld(t)
	busy(t, w, 2)
	w.hostapd().with(func() { w.hapd.claims = true })
	w.run(60)
	if w.starts() != 1 {
		t.Fatal("a healthy access point was started again")
	}
	goDeaf(w)
	w.run(140)
	if w.starts() != 2 {
		t.Errorf("%d starts", w.starts())
	}
}
