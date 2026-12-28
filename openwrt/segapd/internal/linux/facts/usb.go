package facts

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// What can be wrong with a USB device.
const (
	UsbNoPower  = "no-power"  // the kernel refused it: its hub can't give it what it asks for
	UsbNotReady = "not-ready" // the kernel didn't start it, for another reason
	UsbDriverCD = "driver-cd" // a Wi-Fi adapter that still shows itself as the CD with its Windows driver
	UsbBusPower = "bus-power" // a hub without a power supply of its own
)

// UsbTrouble is a USB device that doesn't work as it should, or won't for long.
type UsbTrouble struct {
	Dev    string `json:"dev"` // 1-1.3
	ID     string `json:"id"`  // vendor:product
	Name   string `json:"name"`
	Kind   string `json:"kind"`
	NeedMA int    `json:"needMa,omitempty"` // what it asks for, in mA
	Text   string `json:"text"`             // in plain words, with what to do
}

const powerAdvice = "Use a USB hub with its own plain 5 V supply (3 A), or feed the hub from a USB-A charger with an A-to-C cable. " +
	"A USB-C laptop charger may give such a hub nothing"

// driverCDs are Wi-Fi adapters as they first appear. usb-modeswitch turns them into adapters.
var driverCDs = map[string]bool{"0bda:1a2b": true}

// UsbTroubles reads them from sysfs. A device the kernel didn't configure has an empty bConfigurationValue. The reason is
// only in the kernel's log, so it is worked out by the kernel's own rule: a port of a hub that runs on bus power gives
// 100 mA, and a device is refused when all its configurations ask for more. A hub on its own supply gives 500 mA, which
// no USB 2 device exceeds; one that gives a neighbour more than 100 mA has such a supply. Without a neighbour, a device
// that failed with a USB error at that same moment looks the same.
func UsbTroubles(s system.System) []UsbTrouble {
	out := []UsbTrouble{}
	names, _ := s.ListDir(usb.SysUSB)
	slices.Sort(names)
	var hubs []UsbTrouble
	refused := map[string]bool{} // by the hub it is on
	for _, dev := range names {
		if strings.Contains(dev, ":") {
			continue // an interface of a device
		}
		t, ok := usbDevice(s, dev)
		if !ok {
			continue
		}
		config, err := s.ReadFile(usb.SysUSB + "/" + dev + "/bConfigurationValue")
		if err != nil {
			continue // unplugged just now
		}
		v := strings.TrimSpace(string(config))
		switch {
		case v == "" || v == "0":
			if readTrim(s, usb.SysUSB+"/"+dev+"/authorized") == "0" {
				continue // someone switched it off
			}
			if t = notStarted(s, t, names); t.Kind == UsbNoPower {
				refused[usbParent(dev)] = true
			}
			out = append(out, t)
		case driverCDs[t.ID]:
			t.Kind = UsbDriverCD
			t.Text = fmt.Sprintf("A USB Wi-Fi adapter (%s) shows only the CD with its Windows driver. Unplug it and plug it in again. "+
				"If that doesn't help, check that the package usb-modeswitch is installed", t.ID)
			out = append(out, t)
		case busPowered(s, dev, names):
			t.Kind = UsbBusPower
			t.Text = fmt.Sprintf("The USB hub %s has no power supply of its own: a Wi-Fi adapter or a HaLow board may get too little power on it. %s",
				t.label(), powerAdvice)
			hubs = append(hubs, t)
		}
	}
	for _, h := range hubs {
		if !refused[h.Dev] { // else the refused device already says it
			out = append(out, h)
		}
	}
	return out
}

func usbDevice(s system.System, dev string) (UsbTrouble, bool) {
	base := usb.SysUSB + "/" + dev
	vendor := readTrim(s, base+"/idVendor")
	if vendor == "" {
		return UsbTrouble{}, false
	}
	name := readTrim(s, base+"/product")
	if m := readTrim(s, base+"/manufacturer"); m != "" && !strings.HasPrefix(name, m) {
		name = strings.TrimSpace(m + " " + name)
	}
	return UsbTrouble{Dev: dev, ID: vendor + ":" + readTrim(s, base+"/idProduct"), Name: cleanText(name)}, true
}

func (t UsbTrouble) label() string {
	if t.Name == "" {
		return t.ID
	}
	return fmt.Sprintf("%q (%s)", t.Name, t.ID)
}

// neighbourGets: another device on the same hub was started although it asks for more than port mA.
func neighbourGets(s system.System, dev string, names []string, port int) bool {
	for _, n := range names {
		if n == dev || strings.Contains(n, ":") || usbParent(n) != usbParent(dev) {
			continue
		}
		base := usb.SysUSB + "/" + n
		ma, err := strconv.Atoi(strings.TrimSuffix(readTrim(s, base+"/bMaxPower"), "mA"))
		if v := readTrim(s, base+"/bConfigurationValue"); err == nil && ma > port && v != "" && v != "0" {
			return true
		}
	}
	return false
}

// notStarted says why the kernel left a device without a configuration. names are all USB devices.
func notStarted(s system.System, t UsbTrouble, names []string) UsbTrouble {
	data, _ := s.ReadFile(usb.SysUSB + "/" + t.Dev + "/descriptors")
	speed, _ := strconv.ParseFloat(readTrim(s, usb.SysUSB+"/"+t.Dev+"/speed"), 64)
	t.NeedMA = leastPower(data, speed >= 5000)
	port := 100 // mA, of a hub on bus power
	if speed >= 5000 {
		port = 150
	}
	if t.NeedMA > port && usbParent(t.Dev) != "" && !neighbourGets(s, t.Dev, names, port) {
		t.Kind = UsbNoPower
		t.Text = fmt.Sprintf("The USB device %s got too little power and was not started: it asks for %d mA, which its hub can't give without a power supply of its own. %s",
			t.label(), t.NeedMA, powerAdvice)
		return t
	}
	t.Kind = UsbNotReady
	t.Text = fmt.Sprintf("The USB device %s was not started. Unplug it and plug it in again, best into another port", t.label())
	return t
}

// leastPower is what the most modest of a device's configurations asks for, in mA (0: not known). data are its
// descriptors as sysfs has them: the device's 18 bytes, then each configuration with everything in it.
func leastPower(data []byte, usb3 bool) int {
	unit, least := 2, 0
	if usb3 {
		unit = 8
	}
	for at := 18; at+9 <= len(data) && data[at+1] == 2; {
		if ma := int(data[at+8]) * unit; least == 0 || ma < least {
			least = ma
		}
		at += max(int(data[at+2])|int(data[at+3])<<8, 9)
	}
	return least
}

// usbParent is the hub a device is plugged into ("" for one on a port of the computer itself): 1-1.4.3 -> 1-1.4.
func usbParent(dev string) string {
	if i := strings.LastIndexByte(dev, '.'); i > 0 {
		return dev[:i]
	}
	return ""
}

// busPowered: dev is a hub that says it never has a supply of its own (bmAttributes without "self powered"). One that can
// run both ways says "self powered" always; that it runs on bus power shows only when a device is refused. A hub inside
// another device (a keyboard's) is left out.
func busPowered(s system.System, dev string, names []string) bool {
	if readTrim(s, usb.SysUSB+"/"+dev+"/bDeviceClass") != "09" || strings.HasPrefix(dev, "usb") {
		return false
	}
	attr, err := strconv.ParseUint(readTrim(s, usb.SysUSB+"/"+dev+"/bmAttributes"), 16, 8)
	if err != nil || attr&0x40 != 0 {
		return false
	}
	for _, n := range names {
		if !strings.Contains(n, ":") && usbParent(n) == dev && readTrim(s, usb.SysUSB+"/"+n+"/removable") == "fixed" &&
			readTrim(s, usb.SysUSB+"/"+n+"/bDeviceClass") != "09" {
			return false
		}
	}
	return true
}
