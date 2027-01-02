// Package platform holds what the Linux packages share: the platform's own settings (platform.json), a Wi-Fi radio as
// facts finds it, and SegAP's places on a Raspberry Pi. It knows nothing of the other packages.
package platform

import (
	"encoding/json"
	"path"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// SegAP's places on a plain Linux (all of them made by segapd or its package; nothing is in /tmp).
const (
	EtcDir   = "/etc/segap"
	RunDir   = "/run/segap"     // state, sockets, hostapd's and dnsmasq's files, leases: gone after a reboot
	StateDir = "/var/lib/segap" // Tailscale logins and program, firmware images
	Socket   = RunDir + "/segapd.sock"

	// Root's own. segapduser may write in the three above, so root must not: a link there would lead it anywhere. Only
	// ReadPlain is safe. The first two are readable for all and hold no secret.
	RootEtcDir   = "/etc/segap-root"     // the USB port's settings
	RootRunDir   = "/run/segap-root"     // the helper's socket, the USB port's state, what systemd-networkd was told
	RootStateDir = "/var/lib/segap-root" // the accounts' record, upgrades

	File     = EtcDir + "/platform.json"
	PrevFile = EtcDir + "/platform.prev.json" // the one a rollback brings back
	WebFile  = EtcDir + "/webui.json"         // the web page's port

	WifiDir     = RunDir + "/wifi"    // hostapd's config, password, VLAN and block lists
	HostapdDir  = RunDir + "/hostapd" // its control sockets
	HostFile    = RunDir + "/host.json"
	LeaseFile   = RunDir + "/dhcp.leases"
	DnsmasqDir  = RunDir + "/dnsmasq"  // the renderer's place for a router's dnsmasq file, which is never written here
	UsbState    = RunDir + "/usb.json" // the USB loop's: the addresses and routes it set on the boards
	GuiPort     = 8443
	TsNode      = "/usr/lib/segap/ts-node" // starts the Tailscale of a network, in a view of its own
	DefaultWord = "Raspberry Pi"           // config.DeviceWord on one (Word)
)

// Word is what the messages call this device (config.DeviceWord).
func Word(s system.System) string {
	if model, err := s.ReadFile("/proc/device-tree/model"); err == nil && strings.HasPrefix(string(model), DefaultWord) {
		return DefaultWord
	}
	return "device"
}

// WebPort is the port the web page is set to: {"port": 8443} in WebFile. Without the file, or with a broken one, GuiPort.
// The page, the firewall that closes the port to SegAP's networks and the USB port's guard all read it here.
func WebPort(s system.System) int { return WebPortIn(s, EtcDir) }

// WebPortIn is WebPort with another folder than EtcDir. On the device itself a link, a pipe or a huge file counts as a
// broken one (ReadPlain).
func WebPortIn(s system.System, etcDir string) int {
	read := s.ReadFile
	if Live(s) {
		read = ReadPlain
	}
	var c struct {
		Port int `json:"port"`
	}
	if data, err := read(etcDir + "/" + path.Base(WebFile)); err == nil && json.Unmarshal(data, &c) == nil && c.Port > 0 && c.Port < 1<<16 {
		return c.Port
	}
	return GuiPort
}

// Settings is platform.json: what belongs to this device and not to the config, so that neither a config set nor the
// server can change it.
type Settings struct {
	Country string            `json:"country"`
	Radios  map[string]string `json:"radios"` // band -> the radio's permanent MAC; missing: the default
}

// Load reads platform.json; without one the settings are empty.
func Load(s system.System) (Settings, error) {
	var st Settings
	data, err := s.ReadFile(File)
	if err != nil {
		if system.IsNotExist(err) {
			return st, nil
		}
		return st, err
	}
	return st, json.Unmarshal(data, &st)
}

// Planned are the settings a plan is made with: next (render.SysInfo.Platform, those of a change that isn't stored yet),
// else the stored ones.
func Planned(s system.System, next json.RawMessage) (Settings, error) {
	if len(next) == 0 {
		return Load(s)
	}
	var st Settings
	return st, json.Unmarshal(next, &st)
}

// Radio is a Wi-Fi radio of the device.
type Radio struct {
	Netdev  string `json:"netdev"` // wlan1
	Phy     string `json:"phy"`
	Driver  string `json:"driver"`
	PermMAC string `json:"permMac"` // lower case, with colons
	Bus     string `json:"bus"`     // usb | sdio | pci

	Bands       map[string][]int `json:"bands"`       // band -> channels an access point may use now
	ApVlan      bool             `json:"apVlan"`      // it takes a VLAN per network
	ClientLimit int              `json:"clientLimit"` // how many devices it is said to take, for warnings (0: not known)
	TwoChannels bool             `json:"twoChannels"` // iw phy: a combination with 2 channels
	InUse       string           `json:"inUse"`       // "" | the device's own connection or saved profile that uses it

	// Widths are the channel widths in MHz (20, 40, 80) that the driver has and the country allows an access point, by
	// band. Not known: 20 MHz, as hostapd doesn't start with one that is refused.
	Widths map[string][]int `json:"widths,omitempty"`
	// Channel is the one the radio is connected on now, as a client on 2.4 or 5 GHz (0: it isn't).
	Channel int `json:"channel,omitempty"`

	// Weak is what is wrong with it as an access point, as the end of a sentence about it ("": nothing known). SegAP takes
	// it by itself only when there is no other.
	Weak string `json:"weak,omitempty"`

	Ap      bool     `json:"ap"`      // it can be an access point at all
	HwBands []string `json:"hwBands"` // the bands it has, also those without a channel in Bands (the country forbids them)
}

// StartsBadly: an access point on a USB adapter with this driver often comes up without moving any data.
func StartsBadly(driver string) bool { return driver == "rtl8192cu" }

// WeakText is the sentence about that, for every place that says it ("": nothing known).
func (r Radio) WeakText() string {
	name := r.Netdev
	if name == "" {
		name = r.Phy
	}
	if r.Weak == "" {
		return ""
	}
	return "The Wi-Fi adapter " + name + " (" + r.Driver + ") " + r.Weak
}

// BuiltIn: the device's own chip, not something on USB.
func (r Radio) BuiltIn() bool { return r.Bus != "usb" }
