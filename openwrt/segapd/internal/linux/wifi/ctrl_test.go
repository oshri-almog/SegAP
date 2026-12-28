package wifi

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func dialed(t *testing.T, w *world, events func(string)) (*fakeHostapd, *ctrl) {
	t.Helper()
	w.mu.Lock()
	w.addDev("segap-5g", "phy1", permMAC)
	h := startHostapd(w, "segap-5g")
	w.hapd = h
	w.mu.Unlock()
	c, err := dialCtrl(w.dir+"/segap-5g", w.dir, "segap-5g", events)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.close)
	return h, c
}

func TestALateAnswerIsNotTheNextOne(t *testing.T) {
	w := newWorld(t)
	h, c := dialed(t, w, nil)
	h.with(func() { h.delay = 100 * time.Millisecond })
	if _, err := c.ask("STATUS", 20*time.Millisecond); !errors.Is(err, errTimeout) {
		t.Fatal(err)
	}
	time.Sleep(150 * time.Millisecond)
	if r, err := c.ask("STA-FIRST", time.Second); !errors.Is(err, errGone) {
		t.Errorf("%q %v", r, err)
	}
}

func TestAKilledHostapd(t *testing.T) {
	w := newWorld(t)
	h, c := dialed(t, w, nil)
	for i := 0; i < 50; i++ {
		s := h.join(fmt.Sprintf("02:00:00:00:01:%02x", i), 1, pwA)
		s.extra = "x=y\n"
	}
	h.with(func() { h.delay = time.Millisecond })
	go func() { time.Sleep(10 * time.Millisecond); h.kill() }()
	l := DefaultLimits()
	l.Command = 200 * time.Millisecond
	if _, err := walk(c, l); !errors.Is(err, errGone) && !errors.Is(err, errTimeout) {
		t.Error(err)
	}
	if _, err := dialCtrl(w.dir+"/segap-5g", w.dir, "segap-5g", nil); !errors.Is(err, errGone) {
		t.Error(err)
	}
}

func TestAHugeList(t *testing.T) {
	w := newWorld(t)
	h, c := dialed(t, w, nil)
	const n = 600
	h.with(func() {
		for i := 0; i < n; i++ {
			h.stas = append(h.stas, &fakeSta{mac: fmt.Sprintf("02:00:00:00:%02x:%02x", i>>8, i&255), vlan: 1 + i%8, auth: true})
		}
		// An answer that fills hostapd's buffer, cut off in the middle of a line, before the network.
		h.stas[5].extra = strings.Repeat("some_long_name=some_long_value\n", 200)
		// Devices that leave while the list is read.
		h.stas[100].listFails, h.stas[300].listFails = 1, 1
	})
	list, err := walk(c, DefaultLimits())
	if err != nil || len(list) != n {
		t.Fatal(len(list), err)
	}
	if !list[5].cut || !affected(list[5], []pass{{Vlan: 3}}) || list[6].VlanID != 7 || affected(list[6], []pass{{Vlan: 3}}) {
		t.Errorf("%+v", list[5])
	}
	h.with(func() { h.stas[2].listFails = 1000 })
	if list, err = walk(c, DefaultLimits()); !errors.Is(err, errPartial) || len(list) != 3 {
		t.Error(len(list), err)
	}
}

func TestEvents(t *testing.T) {
	for in, want := range map[string]string{"<3>AP-ENABLED ": "AP-ENABLED", "<12>X y": "X y"} {
		if got, ok := event(in); !ok || got != want {
			t.Errorf("%q: %q %v", in, got, ok)
		}
	}
	for _, in := range []string{"", "OK\n", "<>x", "<x>y", "<3", "<12345>x", devA + "\nflags=<3>"} {
		if _, ok := event(in); ok {
			t.Errorf("%q is an event", in)
		}
	}
}

func TestPSKFile(t *testing.T) {
	old, err := parsePSK("# c\nvlanid=1 00:00:00:00:00:00 pass word 1\nkeyid=g2 vlanid=2 00:00:00:00:00:00 a=b c=d e\n\nvlanid=2 02:00:00:00:0A:01 only for one\n")
	if err != nil || len(old) != 3 || old[1].KeyID != "g2" || old[1].Vlan != 2 || old[2].MAC != devA || old[0].Hash == old[1].Hash {
		t.Fatalf("%+v %v", old, err)
	}
	if fmt.Sprintf("%+v", old) != strings.ReplaceAll(fmt.Sprintf("%+v", old), "pass word", "") {
		t.Error("a password is kept")
	}
	gone := removed(old, old[:1])
	s := station{keyID: "g2"}
	s.VlanID, s.MAC = 2, devB
	if !affected(s, gone) || affected(s, gone[1:]) {
		t.Error("the wrong device")
	}
	for _, bad := range []string{"vlanid=x 00:00:00:00:00:00 password1", "color=red 00:00:00:00:00:00 password1", "password1",
		"00:00:00:00:00:00 1234567", "00:00:00:00:00:00 " + strings.Repeat("x", 65), strings.Repeat("keyid=x ", 20)} {
		if _, err := parsePSK(bad); err == nil || strings.Contains(err.Error(), "password1") {
			t.Errorf("%q: %v", bad, err)
		}
	}
}

func TestParseSeen(t *testing.T) {
	if d := parseSeen("02:00:00:00:00:09 170 -80\n02:00:00:00:00:08 12 -40\nx\n"); d != 12*time.Second {
		t.Error(d)
	}
	if d := parseSeen(""); d >= 0 {
		t.Error(d)
	}
}
