package wifi

import (
	"encoding/binary"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// oneRule is a list of the countries' channels in which US allows 5170 to 5250 MHz with 23 dBm.
func oneRule() string {
	be := binary.BigEndian
	d := append([]byte("RGDB"), 0, 0, 0, 20)
	d = append(d, 'U', 'S', 0, 8, 0, 0, 0, 0) // its rules at 4*8, and the end of the countries
	d = append(d, make([]byte, 32-len(d))...)
	d = append(d, 3, 1, 1, 0, 0, 10, 0, 0) // one rule, at 4*10
	d = append(d, 16, 0, 2300>>8, 2300&255)
	for _, khz := range []uint32{5170000, 5250000, 80000} {
		d = be.AppendUint32(d, khz)
	}
	return string(d)
}

func TestNoMorePowerThanTheCountryAllows(t *testing.T) {
	start := func(power string, loud, list bool) (*world, error) {
		w := newWorld(t)
		if list {
			w.file("/lib/firmware/regulatory.db", oneRule())
		}
		w.power, w.loud = power, loud
		return w, w.m.Start(radio5)
	}
	const set = "iw dev segap-5g set txpower limit 2300"
	if w, err := start("txpower 23.00 dBm", false, true); err != nil || w.called("iw dev segap-5g set") != 0 {
		t.Error("allowed: ", err)
	}
	if w, err := start("txpower 30.00 dBm", false, true); err != nil || w.called(set) != 1 || !w.m.State("segap-5g").Up {
		t.Error("not set down: ", err)
	}
	if w, err := start("txpower 30.00 dBm", true, true); err != nil || w.called("iw phy phy1 set txpower limit 2300") != 1 || !w.m.State("segap-5g").Up {
		t.Error("the whole radio isn't set down: ", err)
	}
	if w, err := start("txpower 30.00 dBm", false, false); err != nil || w.called("iw dev segap-5g set") != 0 {
		t.Error("without the list: ", err)
	}
	if _, err := start("", false, true); err != nil {
		t.Error("a driver that doesn't say: ", err)
	}
}

// Linux 6.18 with an RTL8192CU: "iw dev" succeeds, and the power stays as it was.
func TestPowerOfTheWholeRadio(t *testing.T) {
	const radio = "iw phy phy1 set txpower "
	now := func(w *world) string {
		w.mu.Lock()
		defer w.mu.Unlock()
		return w.power
	}
	ready := func(limit int) (*world, render.OsRadio) {
		w := newWorld(t)
		w.file("/lib/firmware/regulatory.db", oneRule())
		w.loud, w.power, w.full = true, "txpower 23.00 dBm", "txpower 23.00 dBm"
		r := radio5
		r.TxPower = limit
		return w, r
	}
	w, r := ready(14)
	if err := w.m.Start(r); err != nil || now(w) != "txpower 14.00 dBm" {
		t.Fatal(err, now(w))
	}
	if err := w.m.SetTxPower("segap-5g", 17); err != nil || now(w) != "txpower 17.00 dBm" {
		t.Error("a higher limit: ", err, now(w))
	}
	if err := w.m.SetTxPower("segap-5g", 0); err != nil || now(w) != "txpower 23.00 dBm" || w.called(radio+"auto") != 1 {
		t.Error("no limit: ", err, now(w))
	}
	if err := w.m.Stop("segap-5g"); err != nil || w.called(radio+"auto") != 1 {
		t.Error("there was no limit to take off: ", err)
	}

	// The driver took the limit for the interface before the start, and nothing after it: a higher one and none count too.
	for _, limit := range []int{17, 0} {
		w, r = ready(14)
		w.early = true
		if err := w.m.Start(r); err != nil || now(w) != "txpower 14.00 dBm" || w.called(radio) != 0 {
			t.Fatal(err, now(w))
		}
		want := map[int]string{17: "txpower 17.00 dBm", 0: "txpower 23.00 dBm"}[limit]
		if err := w.m.SetTxPower("segap-5g", limit); err != nil || now(w) != want {
			t.Errorf("from 14 to %d: %v %s", limit, err, now(w))
		}
	}

	// It never sends with more, not even at the start.
	w, r = ready(14)
	at := ""
	w.tuning = func(*fakeHostapd) { at = w.power }
	if err := w.m.Start(r); err != nil || at != "txpower 14.00 dBm" {
		t.Error("hostapd began with ", at, err)
	}

	// Another segapd stops it, or the same after a crash: the adapter is as before.
	w, r = ready(14)
	if err := w.m.Start(r); err != nil {
		t.Fatal(err)
	}
	w.m.Close()
	if err := w.second().Stop("segap-5g"); err != nil || now(w) != "txpower 23.00 dBm" {
		t.Error("the limit stays on the radio: ", err, now(w))
	}

	// The device's own connection is on the same radio: its power isn't touched.
	w, r = ready(14)
	w.file("/sys/class/net/wlan1/operstate", "up\n")
	if err := w.m.Start(r); err != nil || w.called(radio) != 0 || !strings.Contains(strings.Join(w.logs, "\n"), "wlan1 has a connection on it") {
		t.Error(err, w.logs)
	}

	// The device's own Wi-Fi connects again, and its router's country allows more.
	w, r = ready(0)
	if err := w.m.Start(r); err != nil || w.called(radio) != 0 {
		t.Fatal(err)
	}
	w.mu.Lock()
	w.power = "txpower 30.00 dBm"
	w.mu.Unlock()
	w.run(6)
	if now(w) != "txpower 23.00 dBm" || !w.m.State("segap-5g").Up {
		t.Error("it goes on with more than the set country allows: ", now(w))
	}
}
