package wifi

import (
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
)

// knocks: in a start in which nobody gets in, the device begins the password exchange, hostapd gives up after 3 seconds and throws it out
// without an event, and the device tries it again after a pause that grows, as wpa_supplicant does.
func (x *air) knocks(d *airDev) bool {
	if d.shut == nil || !d.shut(x.w.starts()) {
		return false
	}
	now := x.w.now()
	switch {
	case d.sta == nil && !now.Before(d.nextTry):
		d.sta, d.joined = &fakeSta{mac: d.mac, vlan: 0, waits: true, signal: d.signal, heard: now, joined: now, away: true}, now
		x.h.with(func() { x.h.stas = append(x.h.stas, d.sta) })
		if d.reason == otherPassword {
			x.h.event("<3>AP-STA-POSSIBLE-PSK-MISMATCH " + d.mac)
		}
	case d.sta != nil && now.Sub(d.joined) >= 3*time.Second:
		x.h.with(func() {
			if i := x.h.index(d.mac); i >= 0 {
				x.h.stas = append(x.h.stas[:i], x.h.stas[i+1:]...)
			}
		})
		pauses := []int{10, 20, 30, 30, 60}
		d.sta, d.nextTry = nil, now.Add(time.Duration(pauses[min(d.tries, len(pauses)-1)])*time.Second)
		d.tries++
	}
	return true
}

const otherPassword = 1000 // airDev.reason

// A start in which no data gets through, and after it one that nobody gets into.
func TestNobodyGetsInAnyMore(t *testing.T) {
	second := func(n int) bool { return n == 2 }
	dev := func() *airDev {
		return &airDev{mac: devA, vlan: 1, renews: true, shut: second}
	}
	for _, c := range []struct {
		name    string
		noticed bool
		change  func(x *air, d *airDev)
	}{
		{"it is noticed", true, func(*air, *airDev) {}},
		{"half bad before", true, func(x *air, d *airDev) {
			h := real()
			d.awake, d.leaves, d.reason, d.gaps = h.awake, h.leaves, h.reason, h.gaps
			d.bad = func(n int) bool { return n == 1 }
			x.down = always
		}},
		{"another password", false, func(_ *air, d *airDev) { d.reason = otherPassword }},
		{"somebody else, who wasn't here before", false, func(x *air, d *airDev) {
			d.shut = nil
			d.bad = func(n int) bool { return n == 1 }
			x.devs = append(x.devs, &airDev{mac: devB, vlan: 2, shut: func(n int) bool { return n > 1 }, nextTry: x.w.now().Add(time.Hour)})
			x.joins = func(d *airDev) {
				if x.w.starts() > 1 { // the first one goes away
					x.h.leave(d.mac)
					x.devs = x.devs[1:]
				}
			}
		}},
		{"another one gets in", false, func(x *air, d *airDev) {
			x.devs = append(x.devs, &airDev{mac: devB, vlan: 2, renews: true})
		}},
		{"at the edge of reach", false, func(x *air, d *airDev) {
			x.moment = func() {
				if x.w.starts() == 2 {
					d.signal = -80
				}
			}
		}},
		{"new passwords", false, func(x *air, d *airDev) {
			done := false
			x.moment = func() {
				if x.w.starts() == 2 && !done && x.w.m.State("segap-5g").Up {
					done = true
					x.w.file(pskFile, strings.ReplaceAll(string(x.w.f.Files[pskFile]), pwA, pwA+"-new"))
					if err := x.w.m.ReloadPasswords("segap-5g"); err != nil {
						t.Error(err)
					}
				}
			}
		}},
	} {
		x := newAir(t).weak()
		x.down = func(n int) bool { return n > 1 }
		d := dev()
		x.devs = []*airDev{d}
		c.change(x, d)
		x.start(x.devs...)
		for i := 0; i < 150 && x.w.starts() == 1; i++ {
			x.run(1)
		}
		if x.w.starts() != 2 {
			t.Errorf("%s: the first bad start isn't noticed", c.name)
			continue
		}
		n := 0
		for ; n < 300 && x.w.starts() == 2; n++ {
			x.run(1)
		}
		if noticed := x.w.starts() == 3; noticed != c.noticed {
			t.Errorf("%s: after %d seconds %d starts, note %q", c.name, n, x.w.starts(), x.note())
		}
		if !c.noticed {
			continue
		}
		t.Logf("%s: after %d seconds", c.name, n)
		if n > 60 || !strings.Contains(x.note(), "had started badly: devices that had been connected couldn't connect any more") {
			t.Errorf("%s: after %d seconds, note %q", c.name, n, x.note())
		}
		x.run(60)
		if x.w.starts() != 3 || x.note() != "" || x.open != 0 {
			t.Errorf("%s: %d starts, note %q, %d open", c.name, x.w.starts(), x.note(), x.open)
		}
	}
}

// It stays so: the limits of bad starts hold. And with another adapter nothing of it counts.
func TestNobodyEverGetsIn(t *testing.T) {
	x := newAir(t).weak()
	x.down = never
	x.start(&airDev{mac: devA, vlan: 1, renews: true, shut: func(n int) bool { return n > 1 }})
	x.run(400)
	if x.w.starts() != 4 || x.w.unbinds() != 1 || !strings.Contains(x.note(), "Devices that were connected to SegAP's 5 GHz Wi-Fi can't connect any more. Starting it again (3 times) didn't help") {
		t.Errorf("%d starts, %d unbinds, note %q", x.w.starts(), x.w.unbinds(), x.note())
	}
	x = newAir(t)
	x.down = never
	x.start(&airDev{mac: devA, vlan: 1, renews: true, shut: func(n int) bool { return n > 1 }})
	x.run(400)
	if x.w.starts() != 2 {
		t.Errorf("another adapter: %d starts, note %q", x.w.starts(), x.note())
	}
}

// Anybody in reach can begin the password exchange with a made-up password, each time from another MAC. Nothing is kept of that, as long
// as an access point may be on trial: until the first device that stays, which can be never.
func TestStrangersAtTheDoor(t *testing.T) {
	for _, weak := range []bool{false, true} {
		x := newAir(t)
		if weak {
			x.weak()
		}
		x.start()
		x.run(10)
		a := x.w.m.get("segap-5g", false)
		if !a.try.on {
			t.Fatal("it isn't on trial")
		}
		for i := 0; i < 300; i++ {
			x.told(true, func() { x.h.event(fmt.Sprintf("<3>AP-STA-POSSIBLE-PSK-MISMATCH 02:00:00:01:%02x:%02x", i>>8, i&255)) })
			if i%100 == 99 {
				x.run(1)
			}
		}
		x.run(1)
		if n := len(a.try.doors) + len(a.try.who); n > regularsMax || x.w.starts() != 1 {
			t.Errorf("weak %v: %d strangers are kept, %d starts", weak, n, x.w.starts())
		}
	}
}

// Somebody has got in since the start: that counts for good, also when nothing else of him is known any more, because he has been away
// for long, or because his network has got another subnet.
func TestSomebodyHasBeenIn(t *testing.T) {
	l := DefaultLimits()
	at := time.Date(2027, 1, 2, 3, 0, 0, 0, time.UTC)
	nobody := func(string) bool { return false }
	lists := func(tr *trial, now time.Time, list ...station) {
		tr.sample(&l, "segap-5g", list, now, func(string) []netip.Addr { return nil }, nobody)
	}
	for _, c := range []struct {
		name string
		in   func(tr *trial)
	}{
		{"by an event", func(tr *trial) { tr.visits(&l, []mark{{devB, at, markJoined}}) }},
		{"by the list", func(tr *trial) {
			lists(tr, at, station{HostapdClient: status.HostapdClient{MAC: devB, Authorized: true, ConnectedSec: 1}})
		}},
	} {
		tr := &trial{on: true, weak: true, begun: at.Add(-time.Minute), who: map[string]*witness{}}
		if lists(tr, at); tr.entered {
			t.Errorf("%s: nobody has been in yet", c.name)
		}
		c.in(tr)
		lists(tr, at.Add(20*time.Minute))
		if len(tr.who) != 0 || !tr.entered {
			t.Errorf("%s: %d devices, in %v", c.name, len(tr.who), tr.entered)
		}
	}
}

// hostapd hangs just after it has been asked for its events. That isn't a connection, and it isn't said that hostapd has ended.
func TestHostapdHangsWhileItIsAsked(t *testing.T) {
	x := newAir(t).weak().start()
	x.run(10)
	a := x.w.m.get("segap-5g", false)
	a.disconnect()
	h := x.w.hostapd()
	h.with(func() { h.silentAt = "LEVEL" })
	c, err := x.w.m.connect(a)
	if !errors.Is(err, errTimeout) || c != nil || a.link() != nil {
		t.Errorf("%v, link %v", err, a.link())
	}
	h.with(func() { h.silentAt, h.refuses = "", "LEVEL" }) // one that doesn't know the command is as good
	if c, err := x.w.m.connect(a); err != nil || c == nil {
		t.Error(err)
	}
}
