package host

import (
	"encoding/binary"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/regdb"
)

type dbRule struct {
	from, to, width uint32 // MHz
	flags           byte
}

// makeList makes a list as wireless-regdb does (format 20).
func makeList(countries map[string][]dbRule, order ...string) []byte {
	be := binary.BigEndian
	d := append([]byte("RGDB"), 0, 0, 0, 20)
	d = append(d, make([]byte, 4*(len(order)+1))...)
	for i, cc := range order {
		var ptrs []byte
		for _, r := range countries[cc] {
			ptrs = be.AppendUint16(ptrs, uint16(len(d)/4))
			d = append(d, 16, r.flags, 0x07, 0xd0)
			d = be.AppendUint32(d, r.from*1000)
			d = be.AppendUint32(d, r.to*1000)
			d = be.AppendUint32(d, r.width*1000)
		}
		copy(d[8+4*i:], cc)
		be.PutUint16(d[8+4*i+2:], uint16(len(d)/4))
		d = append(d, 3, byte(len(countries[cc])), 1, 0)
		d = append(d, ptrs...)
		for len(d)%4 != 0 {
			d = append(d, 0)
		}
	}
	return d
}

const autoBW = 16

func regBox(t *testing.T) *box {
	b := newBox(t)
	b.country = "DE"
	b.Files[regdb.File] = makeList(map[string][]dbRule{
		"DE": {{2400, 2483, 40, 0}, {5150, 5250, 80, autoBW}, {5250, 5350, 80, autoBW}, {5470, 5725, 160, 0}},
		"US": {{2400, 2472, 40, 0}, {5150, 5250, 80, autoBW}, {5250, 5350, 80, autoBW}, {5730, 5850, 80, 0}},
		"JP": {{2402, 2482, 40, 0}, {5170, 5250, 40, 0}},
	}, "DE", "JP", "US")
	return b
}

func wlan0On(line string) string {
	return "phy#0\n\tUnnamed/non-netdev interface\n\t\twdev 0x2\n\t\ttype P2P-device\n\tInterface wlan0\n\t\tifindex 3\n\t\tssid channel 13 (2472 MHz)\n\t\ttype managed\n\t\t" + line +
		"\n\t\ttxpower 31.00 dBm\n\t\tmulticast TXQ:\n\t\t\tqsz-byt\tqsz-pkt\n\t\t\t0\t0\n"
}

func TestSetCountry(t *testing.T) {
	const (
		ch1    = "channel 1 (2412 MHz), width: 20 MHz, center1: 2412 MHz"
		ch13   = "channel 13 (2472 MHz), width: 20 MHz, center1: 2472 MHz"
		noHT   = "channel 13 (2472 MHz), width: 20 MHz (no HT), center1: 2472 MHz"
		old13  = "channel 13 (2472 MHz)"
		ch36w  = "channel 36 (5180 MHz), width: 80 MHz, center1: 5210 MHz"
		ch36x  = "channel 36 (5180 MHz), width: 160 MHz, center1: 5250 MHz"
		ch100w = "channel 100 (5500 MHz), width: 80 MHz, center1: 5530 MHz"
		split  = "channel 36 (5180 MHz), width: 80+80 MHz, center1: 5210 MHz, center2: 5530 MHz"
	)
	for _, tc := range []struct {
		dev, cc string
		ok      bool
	}{
		{"", "US", true}, {wlan0On(ch1), "US", true}, {wlan0On(ch13), "US", false}, {wlan0On(noHT), "US", false}, {wlan0On(old13), "US", false},
		{wlan0On(ch13), "JP", true}, {wlan0On(ch36w), "US", true}, {wlan0On(ch36w), "JP", false}, {wlan0On(ch36x), "US", true},
		{wlan0On(ch100w), "US", false}, {wlan0On(split), "US", false},
		{wlan0On(ch13), "DE", true}, // the same: nothing to check
		{"", "XX", false}, {"", "us", false},
		{strings.ReplaceAll(wlan0On(ch13), "Interface wlan0", "Interface segap-2g"), "US", true},
	} {
		b := regBox(t)
		b.iwDev = tc.dev
		err := SetCountry(b, tc.cc)
		if (err == nil) != tc.ok {
			t.Errorf("%s to %s: %v", tc.dev, tc.cc, err)
		}
		if want := map[bool]string{true: tc.cc, false: "DE"}[tc.ok]; b.country != want {
			t.Errorf("%s to %s: the country is %s", tc.dev, tc.cc, b.country)
		}
		if tc.cc == "DE" && len(b.Calls) != 0 {
			t.Error("the same country was set again")
		}
	}
}

func TestCountryFailures(t *testing.T) {
	everyFailure(t, regBox, func(b *box) error { return SetCountry(b, "US") }, func(b *box) string {
		if b.country != "US" {
			return "the country is " + b.country
		}
		return ""
	}, func(b *box) error { return RestoreCountry(b, "DE") })
	b := regBox(t)
	b.refuse = true
	if err := SetCountry(b, "US"); err == nil || !strings.Contains(err.Error(), "did not accept") {
		t.Error(err)
	}
	b = regBox(t)
	b.iwDev = wlan0On("channel 1 (2412 MHz), width: 20 MHz, center1: 2412 MHz")
	for _, d := range [][]byte{nil, []byte("RGDB"), b.Files[regdb.File][:40]} {
		b.Files[regdb.File] = d
		if err := SetCountry(b, "US"); err == nil || b.country != "DE" {
			t.Error("not checked, but set", err)
		}
	}
	if err := RestoreCountry(b, "00"); err != nil || b.country != "00" {
		t.Error(err)
	}
	if err := RestoreCountry(b, ""); err != nil || b.country != "00" {
		t.Error(err)
	}
}

// The kernel's answer and its file say the same about a country.
func TestRules(t *testing.T) {
	cc, now := regdb.InForce("global\ncountry US: DFS-FCC\n\t(902 - 904 @ 2), (N/A, 30), (N/A)\n\t(2400 - 2472 @ 40), (N/A, 30), (N/A)\n" +
		"\t(5150 - 5250 @ 80), (N/A, 23), (N/A), AUTO-BW\n\t(5250 - 5350 @ 80), (N/A, 24), (0 ms), DFS, AUTO-BW\n" +
		"\t(5730 - 5850 @ 80), (N/A, 30), (N/A)\n\t(5850 - 5895 @ 40), (N/A, 27), (N/A), NO-OUTDOOR, PASSIVE-SCAN\n\n" +
		"phy#0\ncountry 99: DFS-UNSET\n\t(5140 - 5860 @ 160), (N/A, 30), (N/A)\n")
	if cc != "US" {
		t.Error(cc)
	}
	b := newBox(t)
	b.Files[regdb.File] = makeList(map[string][]dbRule{"US": {{902, 904, 2, 0}, {2400, 2472, 40, 0}, {5150, 5250, 80, autoBW}, {5250, 5350, 80, autoBW | 4},
		{5730, 5850, 80, 0}, {5850, 5895, 40, 2 | 8}}}, "US")
	file, err := regdb.Country(b, "US")
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range []struct {
		freq, width uint32
		ap          bool
	}{
		{2412, 40, true}, {2462, 40, true}, {2472, 0, false}, {5180, 200, true}, {5260, 200, false}, {5500, 0, false},
		{5745, 80, true}, {5845, 0, false}, {5865, 40, false}, {903, 0, false}, {0, 0, false},
	} {
		for name, r := range map[string]regdb.Rules{"iw": now, "file": file} {
			if w := r.Width(x.freq); w != x.width || r.AP(x.freq) != x.ap {
				t.Errorf("%s: %d MHz: %d MHz wide, access point %v", name, x.freq, w, r.AP(x.freq))
			}
		}
	}
	if _, err := regdb.Country(b, "DE"); err == nil {
		t.Error("a country that isn't in the list")
	}
	for _, bad := range []string{"", "country", "(5150 - 5250 @ 80), (N/A, 23), (N/A)", "country US\n(99999999999 - 99999999999999 @ 9999999999999), x"} {
		if _, r := regdb.InForce(bad); r.AP(5180) || r.Width(5180) != 0 {
			t.Errorf("%q allows something", bad)
		}
	}
}
