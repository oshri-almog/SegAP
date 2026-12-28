package host

import (
	"encoding/binary"
	"strings"
	"testing"
)

type dbRule struct {
	from, to, width uint32 // MHz
	flags           byte
}

// regdb makes a list as wireless-regdb does (format 20).
func regdb(countries map[string][]dbRule, order ...string) []byte {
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
	b.Files[regdbFile] = regdb(map[string][]dbRule{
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
	for _, d := range [][]byte{nil, []byte("RGDB"), b.Files[regdbFile][:40]} {
		b.Files[regdbFile] = d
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
