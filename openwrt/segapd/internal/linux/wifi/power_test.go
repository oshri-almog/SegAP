package wifi

import (
	"encoding/binary"
	"strings"
	"testing"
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
	if w, err := start("txpower 30.00 dBm", true, true); err == nil || !strings.Contains(err.Error(), "allows only 23") || w.has("segap-5g") {
		t.Error("it stays up with too much power: ", err)
	}
	if w, err := start("txpower 30.00 dBm", false, false); err != nil || w.called("iw dev segap-5g set") != 0 {
		t.Error("without the list: ", err)
	}
	if _, err := start("", false, true); err != nil {
		t.Error("a driver that doesn't say: ", err)
	}
}
