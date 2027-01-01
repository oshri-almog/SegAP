package facts

import (
	"encoding/binary"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func radios(t *testing.T, s system.System) []platform.Radio {
	t.Helper()
	r, err := Radios(s)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestRadiosOfTheTestPi(t *testing.T) {
	f := zero2w(t)
	to40, to80 := []int{20, 40}, []int{20, 40, 80}
	to11 := []int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11} // 12 to 14 are off in the country set there
	want := []platform.Radio{
		{Netdev: "wlan0", Phy: "phy1", Driver: "brcmfmac", PermMAC: builtInMAC, Bus: "sdio", Bands: map[string][]int{"2g": to11},
			ClientLimit: 7, TwoChannels: true, InUse: "HomeNet", Ap: true, HwBands: []string{"2g"}, Widths: map[string][]int{"2g": {20}}, Channel: 6},
		// No radar channel; TwoChannels is not said by its "#channels <= 1".
		{Netdev: "wlan1", Phy: "phy4", Driver: "rtw88_8822cu", PermMAC: adapterMAC, Bus: "usb", Ap: true, ApVlan: true,
			Bands: map[string][]int{"2g": to11, "5g": {36, 40, 44, 48, 149, 153, 157, 161, 165}}, HwBands: []string{"2g", "5g"},
			Widths: map[string][]int{"2g": to40, "5g": to80}},
	}
	if got := radios(t, f); !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v", got)
	}
	if len(f.Calls) != 0 {
		t.Fatalf("changed something: %v", f.Calls)
	}
}

func TestNamesThatSwapAtBoot(t *testing.T) {
	a, b := zero2w(t), zero2w(t)
	swap := []string{`"wlan0"`, `"wlan1"`, `"wlan1"`, `"wlan0"`, `"eth0"`, `"eth1"`, `"eth1"`, `"eth0"`}
	edit(t, b, qAddr, swap...)
	edit(t, b, qRoute, `"eth0"`, `"eth1"`, `"eth1"`, `"eth0"`, `"wlan0"`, `"wlan1"`)
	edit(t, b, "iw dev", "wlan0", "wlan1", "wlan1", "wlan0")
	edit(t, b, qStatus, "eth0", "eth1", "eth1", "eth0", "wlan0:", "wlan1:", "wlan1:", "wlan0:")
	b.Queries[qShow+wifiUUID] = strings.Replace(b.Queries[qShow+wifiUUID], "wlan0", "wlan1", 2)
	ra, rb := radios(t, a), radios(t, b)
	for i := range ra {
		if ra[i].PermMAC != rb[i].PermMAC || ra[i].InUse != rb[i].InUse || ra[i].Netdev == rb[i].Netdev {
			t.Fatalf("%+v\n%+v", ra[i], rb[i])
		}
	}
	if m, n := DeviceMAC(a), DeviceMAC(b); m == "" || m != n {
		t.Fatalf("%s %s", m, n)
	}
	if ForeignBoard(b, "eth0") || !ForeignBoard(b, "eth1") { // the cable adapter's own profile makes eth1 the device's
		t.Fatal("the board went by its name")
	}
}

func TestApChannel(t *testing.T) {
	for _, c := range []struct {
		line, band string
		ch         int
		ok         bool
	}{
		{"* 2412.0 MHz [1] (30.0 dBm)", "2g", 1, true},
		{"* 2412 MHz [1] (20.0 dBm)", "2g", 1, true}, // iw before 6
		{"* 2467.0 MHz [12] (disabled)", "2g", 12, false},
		{"* 2467 MHz [12] (20.0 dBm) (no IR)", "2g", 12, false},
		{"* 5180 MHz [36] (20.0 dBm) (passive scanning, no IBSS)", "5g", 36, false},
		{"* 5180 MHz [36] (20.0 dBm) (no ibss)", "5g", 36, false},
		{"* 5260.0 MHz [52] (24.0 dBm) (radar detection)", "5g", 52, false},
		{"* 5260 MHz [52] (20.0 dBm) (no IR, radar detection)", "5g", 52, false},
		{"* 5825.0 MHz [165] (30.0 dBm)", "5g", 165, true},
		{"* 2484.0 MHz [14] (20.0 dBm)", "", 0, false},
		{"* 5955.0 MHz [1] (12.0 dBm)", "", 0, false}, // 6 GHz
		{"* 903 MHz [3] (30.0 dBm)", "", 0, false},
		{"* 58320 MHz [1] (40.0 dBm)", "", 0, false},
		{"* 1.0 Mbps", "", 0, false},
		{"", "", 0, false},
	} {
		if band, ch := apChannel(c.line); band != c.band || ch.number != c.ch || ch.ok != c.ok {
			t.Errorf("%s: %s %+v", c.line, band, ch)
		}
	}
}

func TestRadioDetails(t *testing.T) {
	t.Run("before a country is set", func(t *testing.T) {
		f := zero2w(t)
		for _, ch := range []string{"[36]", "[40]", "[44]", "[48]"} {
			edit(t, f, "iw phy", ch+" (23.0 dBm)", ch+" (20.0 dBm) (no IR)")
		}
		for _, ch := range []string{"149", "153", "157", "161", "165"} {
			edit(t, f, "iw phy", "["+ch+"] (30.0 dBm)", "["+ch+"] (disabled)")
		}
		r := radios(t, f)[1]
		if _, ok := r.Bands["5g"]; ok || !slices.Contains(r.HwBands, "5g") || len(r.Bands["2g"]) != 11 {
			t.Fatalf("%+v", r)
		}
		if w := strings.Join(radioWarnings(platform.Settings{}, radios(t, f)), "\n"); !strings.Contains(w, "wlan1 has 5 GHz, but the Wi-Fi country") {
			t.Fatal(w)
		}
	})
	t.Run("an adapter without a band", func(t *testing.T) {
		f := zero2w(t)
		f.Queries["iw phy"] = "Wiphy phy1\n\twiphy index: 1\n\tSupported interface modes:\n\t\t * managed\n\t\t * AP\nWiphy phy4\n"
		r := radios(t, f)
		if len(r) != 2 || r[0].Bands == nil || len(r[0].Bands) != 0 || r[0].HwBands == nil || r[1].Netdev != "" || r[1].Ap {
			t.Fatalf("%+v", r)
		}
		if len(RenderRadios(r)) != 0 {
			t.Fatal("a radio without a band")
		}
	})
	t.Run("no access point mode", func(t *testing.T) {
		f := zero2w(t)
		edit(t, f, "iw phy", "\t\t * AP\n", "", "\t\t * AP/VLAN\n", "")
		for _, r := range radios(t, f) {
			if r.Ap || r.ApVlan || len(r.Bands) != 0 || len(r.HwBands) == 0 {
				t.Fatalf("%+v", r)
			}
		}
		if w := strings.Join(radioWarnings(platform.Settings{}, radios(t, f)), "\n"); !strings.Contains(w, "wlan1 (rtw88_8822cu) can't be an access point") ||
			!strings.Contains(w, "No Wi-Fi radio that can be") {
			t.Fatal(w)
		}
	})
	t.Run("the driver's own limit goes before the reported one", func(t *testing.T) {
		f := zero2w(t)
		edit(t, f, "iw phy", "\tDevice supports T-DLS.\n", "\tMaximum associated stations in AP mode: 32\n")
		f.Links["/sys/class/ieee80211/phy4/device/driver"] = "../bus/usb/drivers/ath9k_htc"
		if r := radios(t, f)[1]; r.ClientLimit != 32 {
			t.Fatalf("%+v", r)
		}
	})
	t.Run("the radio's own interface among others", func(t *testing.T) {
		f := zero2w(t)
		edit(t, f, "iw dev", "Interface sgv-ga\n\t\tifindex 17", "Interface segap-5g\n\t\tifindex 2", "Interface sgv-gb\n\t\tifindex 16", "Interface mon0\n\t\tifindex 30")
		if r := radios(t, f)[1]; r.Netdev != "wlan1" {
			t.Fatalf("%+v", r)
		}
	})
	t.Run("no permanent MAC in sysfs", func(t *testing.T) {
		f := zero2w(t)
		delete(f.Files, "/sys/class/ieee80211/phy4/macaddress")
		f.Files["/sys/class/ieee80211/phy4/index"] = []byte("4\n")
		if r := radios(t, f); r[1].Phy != "phy4" || r[1].PermMAC != "" {
			t.Fatalf("without ethtool: %+v", r)
		}
		f.Queries["ethtool -P wlan1"] = "Permanent address: 00:00:5E:00:53:04\n"
		if r := radios(t, f)[1]; r.PermMAC != adapterMAC {
			t.Fatalf("%+v", r)
		}
		f.Queries["ethtool -P wlan1"] = "Permanent address: not set\n"
		if r := radios(t, f)[1]; r.PermMAC != "" {
			t.Fatalf("%+v", r)
		}
	})
	t.Run("the bus by the path alone", func(t *testing.T) {
		f := zero2w(t)
		delete(f.Links, "/sys/class/ieee80211/phy1/device/subsystem")
		delete(f.Links, "/sys/class/ieee80211/phy4/device/subsystem")
		f.Links["/sys/class/ieee80211/phy4"] = "../../devices/platform/scb/fd500000.pcie/pci0000:00/0000:01:00.0/usb1/1-1/1-1:1.0/ieee80211/phy4"
		if r := radios(t, f); r[0].Bus != "sdio" || r[1].Bus != "usb" {
			t.Fatalf("%+v", r)
		}
	})
}

func TestNoRadioAndNoIw(t *testing.T) {
	if r, err := Radios(system.NewFake()); err != nil || len(r) != 0 { // no Wi-Fi in the kernel: iw isn't even asked
		t.Fatalf("%v %v", r, err)
	}
	for _, q := range []string{"iw phy", "iw dev"} {
		f := zero2w(t)
		delete(f.Queries, q)
		if _, err := Radios(f); err == nil {
			t.Fatalf("no error without %s", q)
		}
	}
	f := zero2w(t)
	f.Queries["iw phy"] = ""
	if _, err := Radios(f); err == nil {
		t.Fatal("no error for an empty answer")
	}
}

func TestBrokenIwOutput(t *testing.T) {
	for _, q := range []string{"iw phy", "iw dev", "iw reg get"} {
		for _, bad := range broken(zero2w(t).Queries[q]) {
			f := zero2w(t)
			f.Queries[q] = bad
			r, _ := Radios(f)
			for _, x := range r {
				if x.Bands == nil || x.HwBands == nil {
					t.Fatalf("%+v", x)
				}
			}
			_ = SystemCountry(f)
		}
	}
}

func TestUnescapeSSID(t *testing.T) {
	for in, want := range map[string]string{"HomeNet": "HomeNet", `Caf\xc3\xa9`: "Café", `a\x5cb`: `a\b`, `\x20x`: " x",
		`\xff\xfe`: `\xff\xfe`, `a\x0ab`: `a\x0ab`, `\x`: `\x`, `\xzz`: `\xzz`, `\`: `\`, "": ""} {
		if got := unescapeSSID(in); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
}

// dual gives the built-in chip a second band, as a Pi 4's has, and the channel it is connected on.
func dual(t *testing.T, channel string) *system.Fake {
	f := zero2w(t)
	edit(t, f, "iw dev", "channel 6 (2437 MHz), width: 20 MHz, center1: 2437 MHz", channel)
	phy4, phy1, _ := strings.Cut(f.Queries["iw phy"], "Wiphy phy1\n")
	_, band2, _ := strings.Cut(phy4, "\tBand 2:\n")
	band2, _, _ = strings.Cut(band2, "\tSupported commands:")
	f.Queries["iw phy"] = phy4 + "Wiphy phy1\n" + strings.Replace(phy1, "\tSupported commands:", "\tBand 2:\n"+band2+"\tSupported commands:", 1)
	return f
}

func TestTheChannelOfAConnection(t *testing.T) {
	for line, want := range map[string]int{
		"channel 6 (2437 MHz), width: 20 MHz, center1: 2437 MHz":  6,
		"channel 13 (2472 MHz)":                                   13,
		"channel 44 (5220 MHz), width: 80 MHz, center1: 5210 MHz": 44,
		"channel 5 (5975 MHz), width: 160 MHz, center1: 6025 MHz": 0, // 6 GHz has numbers of its own
		"txpower 1.00 dBm": 0,
		"channel x":        0,
	} {
		r := radios(t, dual(t, line))[0]
		if r.Channel != want || len(r.Bands["5g"]) == 0 || r.InUse != "HomeNet" {
			t.Errorf("%s: %+v", line, r)
		}
	}
	// Not connected: the channel it last had says nothing. Nor does the access point on the adapter.
	f := dual(t, "channel 6 (2437 MHz)")
	edit(t, f, "iw dev", "\t\tssid HomeNet\n", "")
	if r := radios(t, f); r[0].Channel != 0 || r[1].Channel != 0 {
		t.Errorf("%+v", r)
	}
}

// rules replaces the lines of the country in force.
func rules(f *system.Fake, cc string, lines ...string) {
	f.Queries["iw reg get"] = "global\ncountry " + cc + ": DFS-ETSI\n\t" + strings.Join(lines, "\n\t") + "\n\nphy#0\ncountry 99: DFS-UNSET\n\t(5140 - 5360 @ 160), (N/A, 30), (N/A)\n"
}

// A wide channel is offered only where the driver has it and the country allows it, on every channel it could be.
func TestWidths(t *testing.T) {
	const g24 = "(2400 - 2483 @ 40), (N/A, 20), (N/A)"
	for _, x := range []struct {
		name   string
		reg    []string
		w2, w5 []int
	}{
		{"all", []string{g24, "(5150 - 5250 @ 80), (N/A, 23), (N/A), AUTO-BW", "(5730 - 5850 @ 80), (N/A, 30), (N/A)"}, []int{20, 40}, []int{20, 40, 80}},
		{"half of them narrow", []string{g24, "(5150 - 5250 @ 80), (N/A, 23), (N/A)", "(5730 - 5850 @ 20), (N/A, 30), (N/A)"}, []int{20, 40}, []int{20}},
		{"40 at most", []string{g24, "(5150 - 5250 @ 40), (N/A, 23), (N/A)", "(5730 - 5850 @ 80), (N/A, 30), (N/A)"}, []int{20, 40}, []int{20, 40}},
		{"two ranges that touch", []string{g24, "(5150 - 5210 @ 40), (N/A, 23), (N/A), AUTO-BW", "(5210 - 5250 @ 40), (N/A, 23), (N/A), AUTO-BW",
			"(5730 - 5850 @ 80), (N/A, 30), (N/A)"}, []int{20, 40}, []int{20, 40, 80}},
		{"narrow 2.4 GHz", []string{"(2400 - 2483 @ 20), (N/A, 20), (N/A)", "(5150 - 5850 @ 160), (N/A, 23), (N/A)"}, []int{20}, []int{20, 40, 80}},
		{"no rules", nil, []int{20}, []int{20}},
	} {
		f := zero2w(t)
		rules(f, "US", x.reg...)
		if w := radios(t, f)[1].Widths; !reflect.DeepEqual(w, map[string][]int{"2g": x.w2, "5g": x.w5}) {
			t.Errorf("%s: %v", x.name, w)
		}
	}
	f := zero2w(t) // a driver without wide channels
	edit(t, f, "iw phy", "HT20/HT40", "HT20", "VHT Capabilities", "Capabilities")
	if w := radios(t, f)[1].Widths; !reflect.DeepEqual(w, map[string][]int{"2g": {20}, "5g": {20}}) {
		t.Error(w)
	}
	f = zero2w(t)
	delete(f.Queries, "iw reg get")
	if w := radios(t, f)[1].Widths; !reflect.DeepEqual(w, map[string][]int{"2g": {20}, "5g": {20}}) {
		t.Error("it isn't known what the country allows: ", w)
	}
}

// regulatoryDB is a list with one country: US as in the recorded answer, by the package's format 20.
func regulatoryDB() []byte {
	be := binary.BigEndian
	d := append([]byte("RGDB\x00\x00\x00\x14US"), 0, 0, 0, 0, 0, 0)
	var ptrs []byte
	rules := [][4]uint32{{2400, 2472, 40, 0}, {5150, 5250, 80, 16}, {5250, 5350, 80, 16 | 4}, {5470, 5730, 160, 4}, {5730, 5850, 80, 16}, {5850, 5895, 40, 16 | 8}}
	for _, r := range rules {
		ptrs = be.AppendUint16(ptrs, uint16(len(d)/4))
		d = append(d, 16, byte(r[3]), 0x07, 0xd0)
		for _, mhz := range r[:3] {
			d = be.AppendUint32(d, mhz*1000)
		}
	}
	be.PutUint16(d[10:], uint16(len(d)/4))
	return append(append(d, 4, byte(len(rules)), 1, 0), ptrs...)
}

// The first visit: no country is set yet, and the user chooses one together with a 5 GHz channel.
func TestRadiosInAnotherCountry(t *testing.T) {
	fresh := func() *system.Fake {
		f := zero2w(t)
		phy := f.Queries["iw phy"]
		for _, ch := range []string{"36", "40", "44", "48"} {
			phy = strings.Replace(phy, "["+ch+"] (23.0 dBm)", "["+ch+"] (20.0 dBm) (no IR)", 1)
		}
		for _, ch := range []string{"149", "153", "157", "161", "165"} {
			phy = strings.Replace(phy, "["+ch+"] (30.0 dBm)", "["+ch+"] (disabled)", 1)
		}
		f.Queries["iw phy"] = phy
		rules(f, "00", "(2402 - 2472 @ 40), (6, 20), (N/A)", "(5170 - 5250 @ 80), (6, 20), (N/A), AUTO-BW, PASSIVE-SCAN")
		f.Files["/lib/firmware/regulatory.db"] = regulatoryDB()
		return f
	}
	f := fresh()
	if r := radios(t, f)[1]; len(r.Bands["5g"]) != 0 || r.Widths["5g"] != nil {
		t.Fatalf("%+v", r)
	}
	want := radios(t, zero2w(t))
	if got, err := RadiosIn(f, "US"); err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("%v\n%+v\n%+v", err, got, want)
	}
	if _, err := RadiosIn(f, "XX"); err == nil {
		t.Error("a country nobody knows")
	}
	// The kernel's mix of two countries takes no other one: what is in force counts.
	rules(f, "98", "(2402 - 2472 @ 40), (6, 20), (N/A)")
	if got, err := RadiosIn(f, "US"); err != nil || len(got[1].Bands["5g"]) != 0 {
		t.Errorf("%v %+v", err, got)
	}
	// The one in force needs no list.
	f = zero2w(t)
	if got, err := RadiosIn(f, "US"); err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("%v %+v", err, got)
	}
	if len(f.Calls) != 0 {
		t.Errorf("changed something: %v", f.Calls)
	}
}
