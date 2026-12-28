package facts

import (
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// nicDescriptors are the beginning of the recorded descriptors of a Wi-Fi adapter: one configuration, 500 mA.
var nicDescriptors = []byte{0x12, 1, 0, 2, 0, 0, 0, 0x40, 0xda, 0x0b, 0x12, 0xc8, 0, 0, 1, 2, 3, 1,
	9, 2, 0x35, 0, 1, 1, 0, 0xa0, 0xfa, 9, 4, 0, 0, 5, 0xff, 0xff, 0xff, 2, 7, 5, 0x84, 2, 0, 2, 0, 7, 5, 5, 2, 0, 2, 0, 7, 5, 6, 2, 0, 2, 0,
	7, 5, 7, 2, 0, 2, 0, 7, 5, 0x87, 3, 0x40, 0, 3}

func troubles(s system.System) string {
	var out []string
	for _, t := range UsbTroubles(s) {
		out = append(out, t.Dev+" "+t.Kind)
	}
	return strings.Join(out, ", ")
}

func TestUsbTroubles(t *testing.T) {
	refuse := func(f *system.Fake, dev string) {
		usbDev(f, dev, map[string]string{"bConfigurationValue": "", "bMaxPower": "", "bmAttributes": "", "descriptors": string(nicDescriptors)})
	}
	for _, c := range []struct {
		name string
		edit func(*system.Fake)
		want string
	}{
		{"as recorded", func(*system.Fake) {}, ""},
		{"no USB at all", func(f *system.Fake) { *f = *system.NewFake() }, ""},
		{"the kernel refused the adapter and the board", func(f *system.Fake) { refuse(f, "1-1.1.1"); refuse(f, "1-1.4") }, "1-1.1.1 no-power, 1-1.4 no-power"},
		{"0 is refused too", func(f *system.Fake) {
			refuse(f, "1-1.4")
			usbDev(f, "1-1.4", map[string]string{"bConfigurationValue": "0\n"})
		}, "1-1.4 no-power"},
		{"a modest device that didn't start", func(f *system.Fake) {
			refuse(f, "1-1.4")
			d := append([]byte{}, nicDescriptors...)
			d[26] = 50
			usbDev(f, "1-1.4", map[string]string{"descriptors": string(d)})
		}, "1-1.4 not-ready"},
		{"no descriptors", func(f *system.Fake) { refuse(f, "1-1.4"); delete(f.Files, "/sys/bus/usb/devices/1-1.4/descriptors") }, "1-1.4 not-ready"},
		{"on the Pi's own port", func(f *system.Fake) { refuse(f, "1-1") }, "1-1 not-ready"},
		{"switched off by the user", func(f *system.Fake) {
			refuse(f, "1-1.1.1")
			usbDev(f, "1-1.1.1", map[string]string{"authorized": "0\n"})
		}, ""},
		{"a driver CD", func(f *system.Fake) {
			usbDev(f, "1-1.1.1", map[string]string{"idProduct": "1a2b\n", "product": "DISK\n"})
		}, "1-1.1.1 driver-cd"},
		{"a hub without its own supply", func(f *system.Fake) { usbDev(f, "1-1.1", map[string]string{"bmAttributes": "a0\n"}) }, "1-1.1 bus-power"},
		{"said once: by the device it refused", func(f *system.Fake) {
			usbDev(f, "1-1.1", map[string]string{"bmAttributes": "a0\n"})
			refuse(f, "1-1.1.1")
		}, "1-1.1.1 no-power"},
		{"a keyboard with a hub", func(f *system.Fake) {
			usbDev(f, "1-1.1", map[string]string{"bmAttributes": "a0\n"})
			usbDev(f, "1-1.1.1", map[string]string{"removable": "fixed\n", "bDeviceClass": "00\n"})
		}, ""},
		{"a neighbour gets 500 mA from the same hub: it isn't the power", func(f *system.Fake) {
			refuse(f, "1-1.1.1")
			usbDev(f, "1-1.1.2", map[string]string{"bMaxPower": "496mA\n"})
		}, "1-1.1.1 not-ready"},
		{"a neighbour that was refused, and one on another hub, prove nothing", func(f *system.Fake) {
			refuse(f, "1-1.1.1")
			usbDev(f, "1-1.1.2", map[string]string{"bMaxPower": "496mA\n", "bConfigurationValue": ""})
			usbDev(f, "1-1.4", map[string]string{"bMaxPower": "500mA\n"})
		}, "1-1.1.1 no-power, 1-1.1.2 not-ready"},
		{"gone in between", func(f *system.Fake) { delete(f.Files, "/sys/bus/usb/devices/1-1.4/bConfigurationValue") }, ""},
	} {
		f := zero2w(t)
		c.edit(f)
		if got := troubles(f); got != c.want {
			t.Errorf("%s: %s", c.name, got)
		}
	}
	f := zero2w(t)
	refuse(f, "1-1.1.1")
	u := UsbTroubles(f)[0]
	if u.NeedMA != 500 || u.ID != "0bda:c812" || !strings.Contains(u.Text, `"Realtek 802.11ac NIC" (0bda:c812)`) || !strings.Contains(u.Text, "3 A") ||
		!strings.Contains(u.Text, "USB-C laptop charger") || strings.Contains(u.Text, "123456") {
		t.Fatalf("%+v", u)
	}
}

func TestLeastPower(t *testing.T) {
	two := append(append([]byte{}, nicDescriptors[:18]...), 9, 2, 9, 0, 0, 1, 0, 0x80, 250, 9, 2, 9, 0, 0, 2, 0, 0x80, 49)
	for _, c := range []struct {
		data []byte
		usb3 bool
		want int
	}{{nicDescriptors, false, 500}, {nicDescriptors, true, 2000}, {two, false, 98}, {nil, false, 0}, {nicDescriptors[:20], false, 0}, {make([]byte, 100), false, 0}} {
		if got := leastPower(c.data, c.usb3); got != c.want {
			t.Errorf("%d, not %d", got, c.want)
		}
	}
	for i := range two { // every cut and every broken length ends
		for _, v := range []byte{0, 1, 2, 255} {
			d := append([]byte{}, two...)
			d[i] = v
			_ = leastPower(d[:i], false)
			_ = leastPower(d, false)
		}
	}
}
