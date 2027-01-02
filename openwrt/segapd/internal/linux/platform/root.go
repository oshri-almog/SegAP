package platform

import (
	"encoding/json"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// segapd runs as segapduser with three rights over the network (PI-USERS-DESIGN.md 14). What needs more it asks the root
// helper for (linux/roothelper), which takes one of these actions with a few names and numbers and checks them itself.
//
// The question goes through the System like a command, RootHelper being the program's name: so it stands in the log, and is a sign
// of life for the watchdog, without any more work. Package linux/priv turns it into a request on the helper's socket.
const RootHelper = "segap-root"

// The actions, and what each takes.
const (
	ActRadio       = "radio"        // RootRadio: a Wi-Fi radio is given to SegAP, or back
	ActBoards      = "boards"       // RootBoards: the HaLow boards given to SegAP, all others go back
	ActRelease     = "release"      // all radios and boards go back
	ActNetworkdOn  = "networkd_on"  // SegAP's settings for udev and systemd-networkd
	ActNetworkdOff = "networkd_off" // and away again
	ActUnmanage    = "unmanage"     // RootUnmanage: NetworkManager leaves an access point alone
	ActUnit        = "unit"         // RootUnit
	ActAdapter     = "adapter"      // RootAdapter: a USB Wi-Fi adapter's driver
	ActSockets     = "sockets"      // RootSockets: what ss says, with the programs' names
	ActMessages    = "messages"     // RootMessages: what hostapd or dnsmasq wrote in one of its runs
	ActClosed      = "closed"       // the lines SegAP needs of files that only root can read: path -> text
	ActPortSet     = "usbport_set"  // RootPort
	ActPortKeep    = "usbport_keep"
	ActPortRevert  = "usbport_revert"
	ActTty         = "tty"            // RootTty: a HaLow board's console
	ActUpgrade     = "upgrade"        // RootUpgrade
	ActUpgrading   = "upgrade_status" // how it goes
)

// RootRadio names a radio by its permanent MAC.
type RootRadio struct {
	MAC  string `json:"mac"`
	Hold bool   `json:"hold"`
}

// RootBoards are serial numbers.
type RootBoards struct {
	Serials []string `json:"serials"`
}

// RootUnmanage names one of SegAP's access points.
type RootUnmanage struct {
	Ifname string `json:"ifname"`
}

// RootUnit is what is to be done ("start", "stop", "restart", "kill", "reset") with a unit, by its short name (RootUnits).
type RootUnit struct {
	Unit string `json:"unit"`
	Do   string `json:"do"`
}

// RootUnits are the units of ActUnit by their short names.
var RootUnits = map[string]string{
	"ap-2g": "segap-hostapd@2g.service", "ap-5g": "segap-hostapd@5g.service",
	"dhcp": "segap-dnsmasq@dhcp.service", "dns": "segap-dnsmasq@dns.service",
	"segapd": "segap.service",
}

// RootAdapter is a USB interface with a Wi-Fi radio ("1-1.3:1.0") and the name of its driver, which is taken off it ("unbind") or
// put on again ("bind").
type RootAdapter struct {
	Interface string `json:"interface"`
	Driver    string `json:"driver"`
	Do        string `json:"do"`
}

// RootSockets says which: "tcp", "dhcp" (UDP port 67) or "dns" (the port of SegAP's own).
type RootSockets struct {
	Which string `json:"which"`
}

// RootMessages names a run of a unit by systemd's InvocationID, and how many of its last lines are wanted.
type RootMessages struct {
	Run   string `json:"run"`
	Lines int    `json:"lines"`
}

// RootPort are settings of the USB port, all or some (usbport.Config).
type RootPort struct {
	Config json.RawMessage `json:"config"`
}

// RootTty names a serial console ("ttyACM0").
type RootTty struct {
	Tty string `json:"tty"`
}

// RootUpgrade names a release of SegAP's own.
type RootUpgrade struct {
	Version string `json:"version"`
}

// Asking is a System whose user isn't root and asks the helper (priv.System).
type Asking interface{ AsksRoot() }

// Unprivileged: s has only the three rights.
func Unprivileged(s system.System) bool {
	_, ok := system.Base(s).(Asking)
	return ok
}

// NoUserNamespaces is the setting of this device that forbids them to all but root, as the end of a sentence ("": none does).
// Without them segapd can't run a network's Tailscale (linux/priv/netns.go).
func NoUserNamespaces(s system.System) string {
	for _, x := range []struct{ file, bad string }{
		{"kernel/unprivileged_userns_clone", "0"}, // Debian's own
		{"user/max_user_namespaces", "0"},
		{"kernel/apparmor_restrict_unprivileged_userns", "1"}, // Ubuntu's
	} {
		if v, err := s.ReadFile("/proc/sys/" + x.file); err == nil && strings.TrimSpace(string(v)) == x.bad {
			return "user namespaces are switched off (" + strings.ReplaceAll(x.file, "/", ".") + " = " + x.bad + ")"
		}
	}
	return ""
}

// Live: s is the device itself, not a made-up one.
func Live(s system.System) bool {
	_, ok := system.Base(s).(system.Real)
	return ok || Unprivileged(s)
}

func ask(action string, params any) []string {
	argv := []string{RootHelper, action}
	if params != nil {
		data, _ := json.Marshal(params)
		argv = append(argv, string(data))
	}
	return argv
}

// AskRoot has the helper do something. What it refuses or fails with is the error.
func AskRoot(s system.System, action string, params any) error { return s.Exec(ask(action, params)...) }

// AskRootFor is AskRoot with an answer.
func AskRootFor(s system.System, action string, params, answer any) error {
	out, err := s.Query(ask(action, params)...)
	if err != nil {
		return err
	}
	return json.Unmarshal([]byte(out), answer)
}
