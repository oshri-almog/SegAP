package wifi

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func (x *air) badFor(d *airDev) bool { return d.bad == nil || d.bad(x.w.starts()) }

// told waits until what hostapd says in f is noted: here a second takes microseconds.
func (x *air) told(says bool, f func()) {
	a := x.w.m.get("segap-5g", false)
	n := func() (n int) { a.set(func() { n = len(a.marks) }); return n }
	before := n()
	if f(); says && a.trying.Load() && before < marksMax {
		eventually(x.t, "hostapd's event is noted", func() bool { return n() > before })
	}
}

// comesAndGoes ends a device's visit when it is time.
func (x *air) comesAndGoes(d *airDev) {
	if d.sta == nil || d.awake == 0 {
		return
	}
	if !x.badFor(d) {
		if d.left { // it was away when it got well
			d.sta, d.left = nil, false
		}
		return
	}
	age := int(x.w.now().Sub(d.joined).Seconds())
	if d.leaves > 0 && age >= d.leaves && !d.left {
		d.left = true
		x.told(!d.loner, func() { x.h.leave(d.mac) })
	}
	if d.every > 0 && age >= d.every {
		if !d.left { // hostapd doesn't know
			x.h.with(func() { x.h.stas = slices.DeleteFunc(x.h.stas, func(s *fakeSta) bool { return s.mac == d.mac }) })
		}
		d.sta, d.left = nil, false
	}
}

// halfBad is a device in a start that went half well, as measured on a Pi: data for about 2 seconds, and about 8 from one joining to the
// next. With a goodbye when it notices that the access point is gone, or without.
func halfBad(goodbye bool) *airDev {
	d := &airDev{mac: devA, vlan: 1, renews: true, awake: 3, every: 8}
	if goodbye {
		d.leaves = 5
	}
	return d
}

const loses = "loses SegAP's 5 GHz Wi-Fi again and again"

func TestAHalfBadStart(t *testing.T) {
	for _, goodbye := range []bool{true, false} {
		x := newAir(t).weak()
		d := halfBad(goodbye)
		d.bad = func(n int) bool { return n == 1 }
		x.start(d)
		x.run(30)
		if x.w.starts() != 1 || x.note() != "" {
			t.Fatalf("goodbye %v: too early: %d starts, note %q", goodbye, x.w.starts(), x.note())
		}
		n := 30
		for ; x.w.starts() == 1 && n < 300; n++ {
			x.run(1)
		}
		if n > 75 {
			t.Fatalf("goodbye %v: started again after %d seconds", goodbye, n)
		}
		t.Logf("goodbye %v: started again after %d seconds", goodbye, n)
		if x.w.unbinds() != 0 || !strings.Contains(x.note(), "had started badly: devices connected, but lost it again within seconds") {
			t.Errorf("%d unbinds, note %q", x.w.unbinds(), x.note())
		}
		if l := strings.Join(x.w.logs, "\n"); !strings.Contains(l, devA+" lost it 5 times") {
			t.Errorf("log:\n%s", l)
		}
		x.run(60)
		if x.w.starts() != 2 || x.note() != "" || x.open != 0 {
			t.Errorf("goodbye %v: %d starts, note %q, %d open", goodbye, x.w.starts(), x.note(), x.open)
		}
	}
}

// An adapter that isn't known for it: the status says it, until it is over.
func TestALoserWithAGoodAdapter(t *testing.T) {
	for _, goodbye := range []bool{true, false} {
		x := newAir(t)
		d := halfBad(goodbye)
		well := false
		d.bad = func(int) bool { return !well }
		x.start(d)
		x.run(75)
		for i := 0; i < 200; i++ { // and it doesn't flicker
			if x.run(1); x.w.starts() != 1 || !strings.Contains(x.note(), devA+" "+loses) || !strings.Contains(x.note(), "another USB Wi-Fi adapter") {
				t.Fatalf("goodbye %v, second %d: %d starts, note %q", goodbye, 75+i, x.w.starts(), x.note())
			}
		}
		if n := strings.Count(strings.Join(x.w.logs, "\n"), loses); n != 1 {
			t.Errorf("logged %d times", n)
		}
		well = true
		x.run(40)
		if x.w.starts() != 1 || x.note() != "" || x.open != 0 {
			t.Errorf("goodbye %v: %d starts, note %q, %d open", goodbye, x.w.starts(), x.note(), x.open)
		}
	}
}

// The device gives up: soon nothing is said about it any more.
func TestALoserThatGivesUp(t *testing.T) {
	x := newAir(t).start(halfBad(true))
	x.run(80)
	if !strings.Contains(x.note(), loses) {
		t.Fatalf("note %q", x.note())
	}
	x.h.leave(devA)
	x.devs = nil
	x.run(130)
	if x.w.starts() != 1 || x.note() != "" {
		t.Errorf("%d starts, note %q", x.w.starts(), x.note())
	}
}

// It never gets better: the limits of bad starts hold.
func TestHalfBadStartsThatNeverHelp(t *testing.T) {
	x := newAir(t).weak().start(halfBad(true))
	x.run(330)
	if x.w.starts() != 4 || x.w.unbinds() != 1 {
		t.Fatalf("%d starts, %d unbinds", x.w.starts(), x.w.unbinds())
	}
	if n := x.note(); !strings.Contains(n, "but lose it again within seconds. Starting it again (3 times) didn't help") || !strings.Contains(n, "Another USB Wi-Fi adapter may be better") {
		t.Errorf("note %q", n)
	}
	at := x.w.now()
	for i := 0; i < 400 && x.w.starts() == 4; i++ {
		x.run(1)
	}
	if d := x.w.now().Sub(at); x.w.starts() != 5 || d < 60*time.Second {
		t.Errorf("%d starts, the last after %v", x.w.starts(), d)
	}
}

// Devices that come again and again for reasons of their own, or beside one that stays. Each with both kinds of adapter: none is started
// again, and nothing is said.
func TestVisitsThatSayNothing(t *testing.T) {
	half := func(change func(*airDev)) *airDev {
		d := halfBad(true)
		change(d)
		return d
	}
	for _, c := range []struct {
		name string
		devs func() []*airDev
		set  func(*air)
	}{
		{"at the edge of reach", func() []*airDev { return []*airDev{half(func(d *airDev) { d.signal = -78 })} }, nil},
		{"at the edge, sometimes better", func() []*airDev { return []*airDev{half(func(d *airDev) { d.signal = -78 })} }, func(x *air) {
			n := 0
			x.joins = func(d *airDev) {
				if n++; n%4 == 0 {
					d.signal = -78
				} else {
					d.signal = -66
				}
			}
		}},
		{"a phone that comes and goes", func() []*airDev { return []*airDev{{mac: devA, vlan: 1, renews: true, awake: 6, every: 20}} }, nil},
		{"the same with a goodbye", func() []*airDev { return []*airDev{{mac: devA, vlan: 1, renews: true, awake: 8, leaves: 9, every: 20}} }, nil},
		{"a sensor that wakes up every 5 seconds", func() []*airDev { return []*airDev{{mac: devA, vlan: 1, renews: true, awake: 3, leaves: 3, every: 5}} }, nil},
		{"every 12 seconds, without a goodbye", func() []*airDev { return []*airDev{{mac: devA, vlan: 1, renews: true, awake: 3, every: 12}} }, nil},
		{"every minute", func() []*airDev { return []*airDev{{mac: devA, vlan: 1, renews: true, awake: 3, leaves: 3, every: 60}} }, nil},
		{"every minute, without a goodbye", func() []*airDev { return []*airDev{{mac: devA, vlan: 1, renews: true, awake: 3, every: 60}} }, nil},
		{"the wrong password", func() []*airDev { return []*airDev{half(func(d *airDev) { d.loner = true })} }, func(x *air) {
			x.joins = func(d *airDev) { x.h.event("<3>AP-STA-POSSIBLE-PSK-MISMATCH " + d.mac) }
		}},
		{"a phone between both bands", func() []*airDev { return []*airDev{halfBad(true)} }, func(x *air) {
			x.joins = func(d *airDev) {
				at := x.w.now()
				eventually(t, "its joining is noted", func() bool { return x.w.m.visitOf(d.mac) && !x.w.m.joinedElsewhere(d.mac, "segap-5g") })
				x.w.m.visited(d.mac, "segap-2g", "br-sg-g1", at, true)
				x.w.m.visited(d.mac, "segap-5g", "br-sg-g1", at, true)
			}
		}},
		{"a device that is blocked", func() []*airDev { return []*airDev{{mac: devA, vlan: 1, renews: true, awake: 8, leaves: 8}} }, nil},
		{"two devices with the same address in two networks", func() []*airDev { return []*airDev{halfBad(true)} }, func(x *air) {
			x.joins = func(d *airDev) { x.h.with(func() { d.vlan = 3 - d.vlan; d.sta.vlan = d.vlan }) }
		}},
		{"beside one that works", func() []*airDev { return []*airDev{halfBad(true), {mac: devB, vlan: 2, renews: true}} }, nil},
		{"beside one that stays, but can't be asked", func() []*airDev { return []*airDev{halfBad(true), {mac: devB, vlan: 2, ip: "10.99.2.7"}} }, nil},
	} {
		for _, weak := range []bool{true, false} {
			x := newAir(t)
			if weak {
				x.weak()
			}
			if c.set != nil {
				c.set(x)
			}
			x.start(c.devs()...)
			for i := 0; i < 270; i++ {
				if x.run(1); x.w.starts() != 1 || x.note() != "" {
					t.Errorf("%s (weak: %v): after %d seconds %d starts, note %q", c.name, weak, i, x.w.starts(), x.note())
					break
				}
			}
			if x.asks == 0 && !strings.Contains(c.name, "password") {
				t.Errorf("%s: it wasn't asked anything", c.name)
			}
		}
	}
}
