package wifi

import (
	"strings"
	"testing"
)

// joins makes mac join network vlan of h, in place of its earlier visit, and waits until that is noted.
func joins(t *testing.T, w *world, h *fakeHostapd, mac string, vlan int, pw string) {
	t.Helper()
	h.with(func() {
		if i := h.index(mac); i >= 0 {
			h.stas = append(h.stas[:i], h.stas[i+1:]...)
		}
	})
	h.join(mac, vlan, pw)
	at := w.now()
	eventually(t, "the visit is noted", func() bool {
		w.m.mu.Lock()
		defer w.m.mu.Unlock()
		v := w.m.visits[mac]
		return v != nil && !v.joined.Before(at)
	})
}

func TestACopiedMAC(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	joins(t, w, h, devA, 1, pwA)
	joins(t, w, h, devB, 2, pwB)
	for i := 0; i < 4; i++ { // the copy, the real one, the copy, the real one
		if n := len(w.m.Jumpers()); n != 0 {
			t.Fatalf("reported after %d changes", i)
		}
		w.run(20)
		joins(t, w, h, devA, 2-i%2, "x")
	}
	j := w.m.Jumpers()
	if len(j) != 1 || j[0].MAC != devA || j[0].Changes != 4 || strings.Join(j[0].Bridges, " ") != "br-sg-g1 br-sg-g2" || !j[0].Last.Equal(w.now()) {
		t.Fatalf("%+v", j)
	}
	text := j[0].Warning(func(b string) string { return map[string]string{"br-sg-g1": "Home", "br-sg-g2": "Guests"}[b] })
	if !strings.HasPrefix(text, "The device "+devA+" changed its network (Home, Guests) 4 times in 10 minutes.") {
		t.Error(text)
	}
	if text := j[0].Warning(func(string) string { return "" }); !strings.Contains(text, "changed its network 4 times") {
		t.Error(text)
	}
	w.run(540) // the first of the four is 10 minutes ago
	if j := w.m.Jumpers(); len(j) != 0 {
		t.Errorf("still reported: %+v", j)
	}
	// Four changes, but slowly.
	for i := 0; i < 8; i++ {
		w.run(200)
		joins(t, w, h, devA, 2-i%2, "x")
		if j := w.m.Jumpers(); len(j) != 0 {
			t.Fatalf("%+v", j)
		}
	}
}

// Whoever types another password once, with all that phones do around it, never sees the warning.
func TestAChangedPasswordIsNoCopiedMAC(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	joins(t, w, h, devA, 1, pwA)
	for i := 0; i < 10; i++ { // it comes and goes in the same network
		w.run(5)
		joins(t, w, h, devA, 1, pwA)
	}
	joins(t, w, h, devA, 2, pwB)
	for i := 0; i < 10; i++ {
		w.run(5)
		joins(t, w, h, devA, 2, pwB)
	}
	changes := func() int {
		w.m.mu.Lock()
		defer w.m.mu.Unlock()
		return len(w.m.visits[devA].changes)
	}
	if changes() != 1 {
		t.Errorf("%d changes", changes())
	}
	// It is on the other access point now, in its first network. This one lists it for minutes more.
	w.run(5)
	w.m.visited(devA, "segap-5g", "br-sg-g1", w.now(), true)
	w.run(120)
	if changes() != 2 {
		t.Errorf("%d changes with a leftover on the other band", changes())
	}
	if j := w.m.Jumpers(); len(j) != 0 {
		t.Errorf("%+v", j)
	}
}

// The event got lost: the list of devices says it, too.
func TestAJumpWithoutAnEvent(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	joins(t, w, h, devA, 1, pwA)
	for i := 0; i < 4; i++ {
		w.run(20)
		h.with(func() { h.stas[0].vlan, h.stas[0].joined = 2-i%2, w.now() })
	}
	w.run(6)
	if j := w.m.Jumpers(); len(j) != 1 || j[0].Changes != 4 {
		t.Errorf("%+v", j)
	}
}

// A device can change its password without leaving: hostapd reports only the handshake.
func TestAJumpWithoutLeaving(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	joins(t, w, h, devA, 1, pwA)
	h.with(func() { h.stas[0].vlan = 2 })
	h.event("<3>EAPOL-4WAY-HS-COMPLETED " + devA)
	eventually(t, "the change is noted", func() bool {
		w.m.mu.Lock()
		defer w.m.mu.Unlock()
		return len(w.m.visits[devA].changes) == 1
	})
}

// What was seen is forgotten, and strangers without a password never get in.
func TestVisitsAreForgotten(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	joins(t, w, h, devA, 1, pwA)
	joins(t, w, h, devB, 2, pwB)
	h.with(func() { h.stas[1].auth = false })
	h.event("<3>AP-STA-CONNECTED " + devC) // not in the list any more
	h.leave(devA)
	w.run(700)
	w.m.visited(devC, "segap-5g", "br-sg-g1", w.now(), true)
	w.m.mu.Lock()
	defer w.m.mu.Unlock()
	if len(w.m.visits) != 1 || w.m.visits[devC] == nil {
		t.Errorf("%d are remembered", len(w.m.visits))
	}
}
