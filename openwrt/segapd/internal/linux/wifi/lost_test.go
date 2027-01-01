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
	at := x.w.m.get("segap-5g", false).dudAt
	for i := 0; i < 400 && x.w.starts() == 4; i++ {
		x.run(1)
	}
	if d := x.w.now().Sub(at); x.w.starts() != 5 || d < 5*time.Minute || d > 6*time.Minute {
		t.Errorf("%d starts, the last %v after the one before", x.w.starts(), d)
	}
}

// Devices that come again and again for reasons of their own, or beside one that stays: nothing is started again, and nothing is said,
// whatever the adapter is. And the other way round: with the one difference taken away it is a half-bad start, which is noticed.
func TestVisitsThatSayNothing(t *testing.T) {
	half := func(change func(*airDev)) []*airDev {
		d := halfBad(true)
		change(d)
		return []*airDev{d}
	}
	comes := func(awake, leaves, every int) []*airDev {
		return []*airDev{{mac: devA, vlan: 1, renews: true, awake: awake, leaves: leaves, every: every}}
	}
	for _, c := range []struct {
		name string
		devs func(fault bool) []*airDev
		set  func(x *air, fault bool)
	}{
		{"at the edge of reach", func(fault bool) []*airDev {
			return half(func(d *airDev) { d.signal = pick(fault, -60, -78) })
		}, nil},
		{"at the edge, sometimes better", func(bool) []*airDev { return half(func(*airDev) {}) }, func(x *air, fault bool) {
			n := 0
			x.joins = func(d *airDev) {
				n++
				d.signal = pick(!fault && n%4 == 0, -78, -66)
			}
		}},
		{"a phone that stays away for a while", func(fault bool) []*airDev { return comes(6, 0, pick(fault, 11, 20)) }, nil},
		{"the same with a goodbye", func(fault bool) []*airDev { return comes(6, 9, pick(fault, 13, 20)) }, nil},
		{"a sensor that wakes up every 5 seconds", func(fault bool) []*airDev { return comes(pick(fault, 2, 3), pick(fault, 4, 3), 5) }, nil},
		{"every 12 seconds, without a goodbye", func(fault bool) []*airDev { return comes(3, 0, pick(fault, 8, 12)) }, nil},
		{"every minute", func(fault bool) []*airDev { return comes(3, pick(fault, 5, 3), pick(fault, 8, 60)) }, nil},
		{"every minute, without a goodbye", func(fault bool) []*airDev { return comes(3, 0, pick(fault, 8, 60)) }, nil},
		{"the wrong password", func(fault bool) []*airDev { return half(func(d *airDev) { d.loner = !fault }) }, func(x *air, fault bool) {
			x.joins = func(d *airDev) {
				if !fault {
					x.h.event("<3>AP-STA-POSSIBLE-PSK-MISMATCH " + d.mac)
				}
			}
		}},
		{"a phone between both bands", func(bool) []*airDev { return []*airDev{halfBad(true)} }, func(x *air, fault bool) {
			x.joins = func(d *airDev) {
				if fault {
					return
				}
				at := x.w.now()
				eventually(t, "its joining is noted", func() bool { return x.w.m.visitOf(d.mac) && !x.w.m.joinedElsewhere(d.mac, "segap-5g") })
				x.w.m.visited(d.mac, "segap-2g", "br-sg-g1", at, true)
				x.w.m.visited(d.mac, "segap-5g", "br-sg-g1", at, true)
			}
		}},
		{"two devices with the same address in two networks", func(bool) []*airDev { return []*airDev{halfBad(true)} }, func(x *air, fault bool) {
			x.joins = func(d *airDev) {
				if !fault {
					x.h.with(func() { d.vlan = 3 - d.vlan; d.sta.vlan = d.vlan })
				}
			}
		}},
		{"beside one that works", func(fault bool) []*airDev {
			return []*airDev{halfBad(true), {mac: devB, vlan: 2, renews: true, loner: fault}}
		}, nil},
		{"beside one that stays, but can't be asked", func(fault bool) []*airDev {
			return []*airDev{halfBad(true), {mac: devB, vlan: 2, ip: "10.99.2.7", loner: fault}}
		}, nil},
		{"beside a sensor that says goodbye", func(fault bool) []*airDev {
			return []*airDev{halfBad(true), {mac: devB, vlan: 2, renews: true, awake: 3, leaves: pick(fault, 0, 3), every: 10}}
		}, nil},
	} {
		for _, weak := range []bool{true, false} {
			for _, fault := range []bool{false, true} {
				x := newAir(t)
				if weak {
					x.weak()
				}
				if c.set != nil {
					c.set(x, fault)
				}
				x.start(c.devs(fault)...)
				at := 0 // the second in which it was noticed
				for i := 1; i <= pick(fault, 150, 270) && at == 0; i++ {
					if x.run(1); x.w.starts() != 1 || x.note() != "" {
						at = i
					}
				}
				where := "the status names it"
				if fault && weak {
					x.run(5) // the start itself
					where = "it is started again"
				}
				switch {
				case !fault && at != 0:
					t.Errorf("%s (weak: %v): after %d seconds %d starts, note %q", c.name, weak, at, x.w.starts(), x.note())
				case fault && (at == 0 || weak && x.w.starts() != 2 || !weak && (x.w.starts() != 1 || !strings.Contains(x.note(), loses))):
					t.Errorf("not %s (weak: %v): not noticed as a fault: %d starts after %d seconds, note %q", c.name, weak, x.w.starts(), at, x.note())
				case fault:
					t.Logf("not %s: after %d seconds %s", c.name, at, where)
				}
				if x.asks == 0 && (fault || !strings.Contains(c.name, "password")) {
					t.Errorf("%s: it wasn't asked anything", c.name)
				}
			}
		}
	}
}

func pick[T any](first bool, a, b T) T {
	if first {
		return a
	}
	return b
}

// A device in a half-bad start is blocked before it was noticed: hostapd doesn't let it in any more, however often it tries.
func TestALoserThatIsBlocked(t *testing.T) {
	for _, weak := range []bool{true, false} {
		for _, blocked := range []bool{true, false} {
			x := newAir(t)
			if weak {
				x.weak()
			}
			d := halfBad(true)
			x.start(d)
			x.run(30)
			if x.w.starts() != 1 || x.note() != "" {
				t.Fatalf("too early: %d starts, note %q", x.w.starts(), x.note())
			}
			if blocked {
				x.w.file(denyFil, devA+"\n")
				if err := x.w.m.ReloadBlocked("segap-5g"); err != nil {
					t.Fatal(err)
				}
				x.h.leave(devA)
				x.devs = nil // (hostapd says nothing of a device that it refuses.)
			}
			x.run(60)
			noticed := x.w.starts() != 1 || x.note() != ""
			if noticed == blocked {
				t.Errorf("weak %v, blocked %v: %d starts, note %q", weak, blocked, x.w.starts(), x.note())
			}
		}
	}
}

// Two devices lose it in turn. The status names one of them, always the same, and the log has it once.
func TestTwoLosers(t *testing.T) {
	a, b := halfBad(false), halfBad(false)
	a.every, b.every = 7, 7 // 17 or 18 times in two minutes, so each is ahead for a while
	b.mac, b.vlan = devB, 2
	x := newAir(t).start(a)
	x.run(11)
	x.devs = append(x.devs, b)
	x.run(79)
	first := x.note()
	if !strings.Contains(first, loses) {
		t.Fatalf("note %q", first)
	}
	for i := 0; i < 200; i++ {
		if x.run(1); x.note() != first {
			t.Fatalf("second %d: note %q, before %q", i, x.note(), first)
		}
	}
	if n := strings.Count(strings.Join(x.w.logs, "\n"), loses); n != 1 || x.w.starts() != 1 {
		t.Errorf("logged %d times, %d starts", n, x.w.starts())
	}
}

// An answer takes a while when the device sleeps between the beacons. Saying goodbye meanwhile isn't losing the access point.
func TestAGoodbyeJustAfterAQuestion(t *testing.T) {
	l := DefaultLimits()
	for _, c := range []struct {
		since time.Duration // the question without an answer
		lost  int
	}{{500 * time.Millisecond, 0}, {700 * time.Millisecond, 3}} {
		tr := &trial{on: true, who: map[string]*witness{}}
		w := tr.witness(devA)
		at := time.Date(2027, 1, 2, 3, 0, 0, 0, time.UTC)
		for i := 0; i < 4; i++ {
			tr.visits(&l, []mark{{devA, at, true}})
			at = at.Add(3 * time.Second)
			w.asked, w.firstAsk = 1, at.Add(-c.since)
			tr.visits(&l, []mark{{devA, at, false}})
			at = at.Add(3 * time.Second)
		}
		if len(w.lost) != c.lost || w.torn != (c.lost > 0) {
			t.Errorf("%v: %d visits lost, torn %v", c.since, len(w.lost), w.torn)
		}
	}
}

// In a half-bad start every device answers just after it joined. That says something of the access point only when the device's last
// visit ended well.
func TestAnAnswerAfterALostVisit(t *testing.T) {
	l := DefaultLimits()
	now := time.Date(2027, 1, 2, 3, 0, 0, 0, time.UTC)
	for _, torn := range []bool{true, false} {
		a := &witness{signal: -50, answered: now, torn: true}
		for i := 0; i < l.TryLosses; i++ {
			a.lost = append(a.lost, now.Add(-time.Duration(8*i)*time.Second))
		}
		tr := &trial{on: true, who: map[string]*witness{devA: a, devB: {signal: -50, answered: now, torn: torn}}}
		who, n := tr.loser(&l, now, func(string) bool { return false })
		if torn && (who != devA || n != l.TryLosses) || !torn && who != "" {
			t.Errorf("torn %v: %q, %d times", torn, who, n)
		}
	}
}
