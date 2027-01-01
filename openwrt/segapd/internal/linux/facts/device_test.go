package facts

import (
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func TestDevice(t *testing.T) {
	want := mgmt.Device{Name: "mypi", Model: "Raspberry Pi Zero 2 W Rev 1.0", OS: "Debian GNU/Linux 13 (trixie)", Arch: "arm64", MAC: builtInMAC}
	if got := Device(zero2w(t)); got != want { // without the NUL
		t.Fatalf("%+v", got)
	}
	if got := Device(system.NewFake()); got.Name != "Linux" || got.Model != "Linux" || got.OS != "" || got.Arch == "" || got.MAC != "" {
		t.Fatalf("%+v", got)
	}
}

func TestCleanText(t *testing.T) {
	for in, want := range map[string]string{"Pi\x00": "Pi", "Pi\x00\x00rest": "Pi", "\x00": "", "a\nb\x1b": "ab", "a\xffb": "ab", " Pi 5 \n": "Pi 5", "é": "é"} {
		if got := cleanText(in); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
}

func TestOsName(t *testing.T) {
	for in, want := range map[string]string{"PRETTY_NAME=\"A 1\"\n": "A 1", "NAME=B\nVERSION_ID='2'": "B 2", "NAME=B": "B", "# x=y\n=\n\"\nPRETTY_NAME=\"": "", "": ""} {
		f := system.NewFake()
		f.Files["/etc/os-release"] = []byte(in)
		if got := osName(f); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
}

func TestDeviceMAC(t *testing.T) {
	noWifi := func(f *system.Fake) {
		delete(f.Files, "/sys/class/ieee80211/phy1/macaddress")
	}
	for _, c := range []struct {
		name string
		edit func(*system.Fake)
		want string
	}{
		{"the built-in Wi-Fi, not a cable adapter that can be unplugged", func(*system.Fake) {}, builtInMAC},
		{"the cable adapter is gone", func(f *system.Fake) { drop(f, qAddr, `"ifname":"eth0"`) }, builtInMAC},
		{"an Ethernet port on the board", func(f *system.Fake) {
			edit(t, f, qAddr, `"parentbus":"usb","parentdev":"1-1.1.2:2.0"`, `"parentbus":"platform","parentdev":"fd580000.ethernet"`)
		}, cableMAC},
		{"a Pi 3's, which is on USB", func(f *system.Fake) {
			usbDev(f, "1-1.1.2", map[string]string{"idVendor": "0424\n", "idProduct": "7800\n"})
		}, cableMAC},
		{"its permanent MAC, not the one set", func(f *system.Fake) {
			edit(t, f, qAddr, `"parentbus":"usb","parentdev":"1-1.1.2:2.0"`, `"permaddr":"00:00:5E:00:53:99","parentbus":"platform","parentdev":"x"`)
		}, "00:00:5e:00:53:99"},
		{"neither: the cable adapter, never the HaLow board", noWifi, cableMAC},
		{"only the board and an adapter", func(f *system.Fake) { noWifi(f); drop(f, qAddr, `"ifname":"eth0"`) }, adapterMAC},
		{"a phone's random MAC", func(f *system.Fake) { noWifi(f); edit(t, f, qAddr, cableMAC, "02:00:00:00:00:01") }, adapterMAC},
		{"a port on the board whose MAC software gave it (a virtual machine's)", func(f *system.Fake) {
			noWifi(f)
			f.Files["/sys/class/net/eth0/addr_assign_type"] = []byte("0\n")
			edit(t, f, qAddr, cableMAC, "52:54:00:00:00:01", `"parentbus":"usb","parentdev":"1-1.1.2:2.0"`, `"parentbus":"virtio","parentdev":"virtio0"`)
		}, "52:54:00:00:00:01"},
		{"the same, but new at every boot", func(f *system.Fake) {
			noWifi(f)
			f.Files["/sys/class/net/eth0/addr_assign_type"] = []byte("1\n")
			edit(t, f, qAddr, cableMAC, "52:54:00:00:00:01", `"parentbus":"usb","parentdev":"1-1.1.2:2.0"`, `"parentbus":"virtio","parentdev":"virtio0"`)
		}, adapterMAC},
		{"just started, the built-in Wi-Fi isn't there yet", func(f *system.Fake) { noWifi(f); f.Files["/proc/uptime"] = []byte("14.20 40.00\n") }, ""},
		{"just started, the built-in Wi-Fi is there", func(f *system.Fake) { f.Files["/proc/uptime"] = []byte("14.20 40.00\n") }, builtInMAC},
		{"no ip", func(f *system.Fake) { delete(f.Queries, qAddr) }, ""},
	} {
		f := zero2w(t)
		c.edit(f)
		if got := DeviceMAC(f); got != c.want {
			t.Errorf("%s: %s", c.name, got)
		}
	}
	if got := DeviceMAC(docker(t)); got != cableMAC {
		t.Errorf("a Pi 4: %s", got)
	}
}

func TestSystemCountry(t *testing.T) {
	f := zero2w(t)
	if cc := SystemCountry(f); cc != "US" { // what is in force
		t.Fatal(cc)
	}
	f.Files["/sys/module/cfg80211/parameters/ieee80211_regdom"] = []byte("DE\n") // what the Pi starts with
	if cc := SystemCountry(f); cc != "DE" {
		t.Fatal(cc)
	}
	f.Files["/sys/module/cfg80211/parameters/ieee80211_regdom"] = []byte("00\n")
	f.Queries["iw reg get"] = "global\ncountry 00: DFS-UNSET\n\nphy#1\ncountry US: DFS-FCC\n"
	if cc := SystemCountry(f); cc != "" {
		t.Fatal(cc)
	}
	if cc := SystemCountry(system.NewFake()); cc != "" {
		t.Fatal(cc)
	}
}

func TestCountries(t *testing.T) {
	builtIn := strings.Fields(countryCodes)
	if len(builtIn) != 249 || !slices.IsSorted(builtIn) || len(slices.Compact(slices.Clone(builtIn))) != 249 {
		t.Fatalf("%d codes built in", len(builtIn))
	}
	f := system.NewFake()
	if got := Countries(f); !reflect.DeepEqual(got, builtIn) {
		t.Fatal("no list on the system")
	}
	table := "# comment\tx\n#code\tname\n"
	for _, cc := range slices.Backward(builtIn) {
		table += cc + "\tSome name\n"
	}
	f.Files["/usr/share/zoneinfo/iso3166.tab"] = []byte(table + "XK\tNew one\nbad\tx\nab\tx\n")
	if got := Countries(f); len(got) != 250 || !slices.Contains(got, "XK") || !slices.IsSorted(got) {
		t.Fatalf("%v", got)
	}
	for _, bad := range broken(table) {
		f.Files["/usr/share/zoneinfo/iso3166.tab"] = []byte(bad)
		if got := Countries(f); len(got) < 200 {
			t.Fatalf("%d countries for %.40q", len(got), bad)
		}
	}
}

// The RTL8192CU of the tests on a Pi: a fact of the radio, and a warning.
func TestAWeakDriver(t *testing.T) {
	f := zero2w(t)
	if r := radios(t, f); r[0].Weak != "" || r[1].Weak != "" {
		t.Fatalf("%+v", r)
	}
	f.Links["/sys/class/ieee80211/phy4/device/driver"] = "../../../../../../../../bus/usb/drivers/rtl8192cu"
	r := radios(t, f)
	if r[1].Driver != "rtl8192cu" || !strings.HasPrefix(r[1].Weak, "often starts badly") {
		t.Fatalf("%+v", r[1])
	}
	if w := strings.Join(radioWarnings(platform.Settings{}, r), "\n"); !strings.Contains(w, "The Wi-Fi adapter wlan1 (rtl8192cu) often starts badly") {
		t.Errorf("%q", w)
	}
}

func TestWarnings(t *testing.T) {
	f := zero2w(t)
	r := radios(t, f)
	w := Warnings(f, platform.Settings{}, nil, r, true)
	if len(w) != 1 || !strings.Contains(w[0], "netplan-eth0") {
		t.Fatalf("%q", w)
	}
	st := platform.Settings{Radios: map[string]string{"2g": "00:00:5E:00:53:04", "5g": "00:00:5e:00:53:77"}}
	if w = radioWarnings(st, r); len(w) != 1 || !strings.Contains(w[0], "chosen for 5 GHz (00:00:5e:00:53:77)") {
		t.Fatalf("%q", w)
	}
	if w = radioWarnings(platform.Settings{}, nil); len(w) != 1 || !strings.Contains(w[0], "plug in a USB Wi-Fi adapter") {
		t.Fatalf("%q", w)
	}
}
