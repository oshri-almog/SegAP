// Package usb runs SegAP's HaLowRouter boards on the router's USB (P2-SPEC.md), as the Android engine's "usb"
// part does: it finds the boards in sysfs, keeps GL's USB tethering off them, runs each configured link in its
// direction (a DHCP client when the board is the router, a static address when the router is), follows the
// boards' internet, talks to their serial console and HTTP API, and polls their status and HaLow devices.
//
// The firewall and the routes of networks pinned to a board come from the renderer (render.UsbInfo is this
// package's view of the links); the links' own addresses, routes and rules (render.UsbNet) are applied here.
package usb

import (
	"sort"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// USB ids of HaLowRouter boards (Espressif's vendor id).
const (
	Vendor         = "303a"
	ProductNet     = "4071" // HaLowRouter with USB networking
	ProductConsole = "1001" // the ESP32-S3's own USB-Serial/JTAG: networking off, or flashing / safe mode
)

// SysUSB is where the USB devices are.
const SysUSB = "/sys/bus/usb/devices"

// Board is a HaLowRouter board on USB, as sysfs shows it.
type Board struct {
	Serial  string `json:"serial"`  // the factory MAC, 12 upper-case hex digits: the same in every USB mode
	Product string `json:"product"` // 4071 | 1001
	Fw      string `json:"fw,omitempty"`
	Iface   string `json:"iface,omitempty"` // its network interface on the router (4071), found under the device
	Ifindex int    `json:"ifindex,omitempty"`
	MAC     string `json:"mac,omitempty"` // the router's end of the USB link (lower case)
	Tty     string `json:"tty,omitempty"` // its serial console (ttyACM0)
	Dev     string `json:"dev"`           // the sysfs device (1-1)
	// Foreign: the device's own internet connection runs over it (Manager.Foreign). SegAP leaves it alone: it is an
	// uplink like any other, not one of SegAP's boards.
	Foreign bool `json:"foreign,omitempty"`
}

// Networking reports whether the board has its USB network interface now.
func (b *Board) Networking() bool { return b.Product == ProductNet && b.Iface != "" }

// Scan is what is on USB now.
type Scan struct {
	Boards []Board
	// Others are the network interfaces of other USB devices (a phone, a modem), in sysfs order.
	Others []string
}

// Board returns the board with serial, preferring the entry with a network interface (a board can show up twice
// for a moment while it switches modes), or nil.
func (s *Scan) Board(serial string) *Board {
	var found *Board
	for i := range s.Boards {
		b := &s.Boards[i]
		if b.Serial != serial {
			continue
		}
		if found == nil || (!found.Networking() && b.Networking()) {
			found = b
		}
	}
	return found
}

// Netdevs are the network interfaces of every board (but the foreign ones').
func (s *Scan) Netdevs() []string {
	var out []string
	for _, b := range s.Boards {
		if b.Iface != "" && !b.Foreign {
			out = append(out, b.Iface)
		}
	}
	sort.Strings(out)
	return out
}

// IsBoardNetdev reports whether name is a board's network interface.
func (s *Scan) IsBoardNetdev(name string) bool {
	for _, b := range s.Boards {
		if b.Iface == name && !b.Foreign {
			return true
		}
	}
	return false
}

func readTrim(s system.System, path string) string {
	data, err := s.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

// FwFromBCD reads bcdDevice: the firmware version in BCD ("0181" = 1.8.1, "0150" = 1.5.0); "" if it isn't one.
func FwFromBCD(b string) string {
	if len(b) != 4 {
		return ""
	}
	for _, c := range b {
		if c < '0' || c > '9' {
			return ""
		}
	}
	major := strings.TrimLeft(b[:2], "0")
	if major == "" {
		major = "0"
	}
	return major + "." + b[2:3] + "." + b[3:4]
}

// ScanUSB walks /sys/bus/usb/devices: boards by vendor 303a and product 4071 or 1001 (serial = the factory
// MAC); a board's network interface and console are the ones under its interfaces (<dev>:1.*/net/*, tty/*),
// never found by name: names move between boards on replug.
func ScanUSB(s system.System) Scan {
	var out Scan
	devs, _ := s.ListDir(SysUSB)
	sort.Strings(devs)
	for _, d := range devs {
		base := SysUSB + "/" + d
		vendor := readTrim(s, base+"/idVendor")
		if vendor == "" || strings.Contains(d, ":") {
			continue // a USB interface, not a device
		}
		product := readTrim(s, base+"/idProduct")
		var nets []struct {
			name, path string
		}
		var ttys []string
		entries, _ := s.ListDir(base)
		sort.Strings(entries)
		for _, e := range entries {
			if !strings.HasPrefix(e, d+":") {
				continue
			}
			ns, _ := s.ListDir(base + "/" + e + "/net")
			sort.Strings(ns)
			for _, n := range ns {
				nets = append(nets, struct{ name, path string }{n, base + "/" + e + "/net/" + n})
			}
			ts, _ := s.ListDir(base + "/" + e + "/tty")
			sort.Strings(ts)
			ttys = append(ttys, ts...)
		}
		if vendor != Vendor || (product != ProductNet && product != ProductConsole) {
			for _, n := range nets {
				out.Others = append(out.Others, n.name)
			}
			continue
		}
		serial := config.NormalizeSerial(readTrim(s, base+"/serial"))
		if serial == "" {
			continue
		}
		b := Board{Serial: serial, Product: product, Dev: d}
		if len(ttys) > 0 {
			b.Tty = ttys[0]
		}
		if product == ProductNet {
			b.Fw = FwFromBCD(readTrim(s, base+"/bcdDevice"))
			if len(nets) > 0 {
				b.Iface = nets[0].name
				b.Ifindex, _ = strconv.Atoi(readTrim(s, nets[0].path+"/ifindex"))
				b.MAC = strings.ToLower(readTrim(s, nets[0].path+"/address"))
			}
		}
		out.Boards = append(out.Boards, b)
	}
	return out
}
