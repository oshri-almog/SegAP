package usb

import (
	"encoding/json"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// GL's USB tethering (decision 4: SegAP owns HaLow boards). GL's /etc/hotplug.d/usb/31-tethering points
// network.tethering at the last USB network interface and reloads the network: with a board plugged in, that is
// the board, which SegAP runs itself. SegAP's loop takes it back, never by editing GL's scripts:
//   - tethering on a board and another USB network interface (a phone, a modem): tethering moves to that one
//     (ifup: GL's own reload just restarted the router's Tailscale anyway);
//   - tethering on a board and nothing else: network.tethering.disabled=1, recorded in the marker, ifdown (ifdown
//     doesn't restart GL's Tailscale; ifup and a reload do);
//   - SegAP turned it off and no board is left (for a while: a board switching modes is gone for seconds), or GL
//     pointed it at another device since, or SegAP stops: disabled removed, brought up once (tetherUp).

// Tether is network.tethering and what is on USB.
type Tether struct {
	Exists   bool
	Option   string // "ifname" or "device": the option that names the interface
	Ifname   string
	Disabled bool
	Marker   bool     // SegAP turned it off
	Boards   []string // the boards' network interfaces
	Others   []string // other USB network interfaces
	// NoBoardFor is how long no HaLow board (in any mode) has been on USB; 0 while one is.
	NoBoardFor time.Duration
}

// TetherAction is what to do: "" (nothing), "switch" (to Ifname), "disable", "restore", "forget" (drop the
// marker: someone else changed tethering since).
type TetherAction struct {
	Kind   string
	Ifname string
}

// How long no board must be on USB before SegAP gives tethering back: NoBoardGrace with a phone or modem there to use
// it, else RestartGrace. A board that restarts (a change, a firmware) is away for up to a minute, and giving tethering
// back restarts GL's Tailscale, which takes a slow router off the management server for minutes.
const (
	NoBoardGrace = 15 * time.Second
	RestartGrace = 2 * time.Minute
)

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// DecideTethering is the correction's state machine.
func DecideTethering(t Tether) TetherAction {
	switch {
	case !t.Exists:
		if t.Marker {
			return TetherAction{Kind: "forget"}
		}
		return TetherAction{}
	case t.Ifname != "" && contains(t.Boards, t.Ifname):
		// Also when it is off already: fw4 counts the interface it names as GL's wan, and the board's traffic would be
		// refused there before it gets to its link's rules.
		if len(t.Others) > 0 && !t.Disabled {
			return TetherAction{Kind: "switch", Ifname: t.Others[len(t.Others)-1]}
		}
		return TetherAction{Kind: "disable"}
	case t.Marker && !t.Disabled:
		return TetherAction{Kind: "forget"} // turned back on by someone else (and not on a board)
	case t.Marker && t.Disabled && len(t.Boards) == 0 && (t.NoBoardFor >= RestartGrace || len(t.Others) > 0 && t.NoBoardFor >= NoBoardGrace):
		return TetherAction{Kind: "restore"}
	case t.Marker && t.Disabled && t.Ifname != "" && !contains(t.Boards, t.Ifname) && contains(t.Others, t.Ifname):
		// GL pointed it at a phone or modem plugged in since: that one may be the uplink again.
		return TetherAction{Kind: "restore"}
	}
	return TetherAction{}
}

// readTether reads network.tethering ("uci -q show network.tethering").
func readTether(s system.System) Tether {
	t := Tether{Option: "ifname"}
	out, err := s.Query("uci", "-q", "show", "network.tethering")
	if err != nil {
		return t
	}
	for _, sec := range system.ParseUCIShow(out) {
		if sec.Name != "tethering" {
			continue
		}
		t.Exists = true
		t.Disabled = sec.Get("disabled") == "1"
		if d := sec.Get("device"); d != "" && sec.Get("ifname") == "" {
			t.Option, t.Ifname = "device", d
		} else {
			t.Ifname = sec.Get("ifname")
		}
	}
	return t
}

type tetherMarker struct {
	Ifname string `json:"ifname"`
	At     string `json:"at"`
	Off    bool   `json:"off,omitempty"` // it was off before SegAP: it stays off when given back
}

// tetherBatch runs uci batch on network with SegAP's own save dir (LuCI's and GL's pending changes stay theirs).
func tetherBatch(s system.System, saveDir, text string) error {
	if err := s.MkdirAll(saveDir); err != nil {
		return err
	}
	_ = s.Remove(path.Join(saveDir, "network"))
	return system.UCIBatch(s, saveDir, text)
}

// applyTether carries out an action.
func applyTether(s system.System, p Paths, t Tether, a TetherAction, logf func(string, ...any)) error {
	switch a.Kind {
	case "switch":
		logf("GL's USB tethering was on a HaLow board (%s): moved to %s", t.Ifname, a.Ifname)
		if err := tetherBatch(s, p.UCISaveDir, "set network.tethering."+t.Option+"="+render.Quote(a.Ifname)+"\ncommit network\n"); err != nil {
			return err
		}
		return s.Exec("ifup", "tethering")
	case "disable":
		if t.Disabled {
			logf("GL's USB tethering is off but names a HaLow board (%s): the name is taken out", t.Ifname)
		} else {
			logf("GL's USB tethering was on a HaLow board (%s): turned off (SegAP runs the board)", t.Ifname)
		}
		// The marker keeps the interface tethering had when SegAP first turned it off.
		mk := tetherMarker{Ifname: t.Ifname, Off: t.Disabled && !t.Marker}
		if data, err := s.ReadFile(p.TetherMarker); err == nil {
			var old tetherMarker
			if json.Unmarshal(data, &old) == nil && old.Ifname != "" {
				mk.Ifname, mk.Off = old.Ifname, old.Off
			}
		}
		mk.At = time.Now().UTC().Format(time.RFC3339)
		data, _ := json.Marshal(mk)
		// The marker first: if anything below fails, stop still knows to give tethering back.
		if err := s.WriteFile(p.TetherMarker, append(data, '\n')); err != nil {
			return err
		}
		if err := tetherBatch(s, p.UCISaveDir, "set network.tethering.disabled='1'\ndelete network.tethering."+t.Option+"\ncommit network\n"); err != nil {
			return err
		}
		if !t.Disabled {
			if err := s.Exec("ifdown", "tethering"); err != nil {
				return err
			}
		}
		// netifd forgets the name, then the firewall does.
		if err := s.Exec("ubus", "call", "network", "reload"); err != nil {
			return err
		}
		return s.Exec("fw4", "reload")
	case "restore":
		logf("GL's USB tethering given back (%s)", strings.TrimSpace(t.Ifname))
		return restoreTether(s, p)
	case "forget":
		return s.Remove(p.TetherMarker)
	}
	return nil
}

func netdevExists(s system.System, name string) bool {
	return name != "" && system.Exists(s, "/sys/class/net/"+name)
}

// glUsbNetdev is the interface GL's 31-tethering (switch_devices) would pick: the last of /sys/class/net whose
// device path is a USB one, not a *wwan* one; "" if there is none.
func glUsbNetdev(s system.System) string {
	names, _ := s.ListDir("/sys/class/net")
	sort.Strings(names)
	pick := ""
	for _, n := range names {
		if strings.Contains(n, "wwan") {
			continue
		}
		if target, err := s.Readlink("/sys/class/net/" + n); err == nil && strings.Contains(target, "usb") {
			pick = n
		}
	}
	return pick
}

// restoreTether gives GL's tethering back if SegAP turned it off (stop, or no board left). Bringing it up restarts
// GL's Tailscale once (tetherUp).
//
// GL's 31-tethering deletes network.tethering.ifname when that interface goes away (a board re-enumerating while
// SegAP had tethering off) and sets it again only while tethering is enabled. So an ifname that is missing or
// names no interface is set first, as GL's switch_devices would: the interface recorded in the marker if it
// exists, else the last USB network interface. With none, tethering is only switched back on, without ifup (GL
// sets it when a USB interface comes).
func restoreTether(s system.System, p Paths) error {
	data, err := s.ReadFile(p.TetherMarker)
	if err != nil {
		return nil
	}
	var mk tetherMarker
	_ = json.Unmarshal(data, &mk)
	t := readTether(s)
	if !t.Exists {
		return s.Remove(p.TetherMarker)
	}
	ifname, repaired := t.Ifname, false
	var b strings.Builder
	if !netdevExists(s, ifname) {
		ifname = ""
		if netdevExists(s, mk.Ifname) {
			ifname = mk.Ifname
		} else {
			ifname = glUsbNetdev(s)
		}
		if ifname != "" {
			repaired = true
			b.WriteString("set network.tethering." + t.Option + "=" + render.Quote(ifname) + "\n")
		}
	}
	if t.Disabled && !mk.Off {
		b.WriteString("delete network.tethering.disabled\n")
	}
	if b.Len() > 0 {
		b.WriteString("commit network\n")
		if err := tetherBatch(s, p.UCISaveDir, b.String()); err != nil {
			return err
		}
	}
	if ifname != "" && (t.Disabled || repaired) && !mk.Off {
		if repaired {
			// After GL's ifdown the interface is down; netifd's DHCP client needs it up.
			if err := s.Exec("ip", "link", "set", "dev", ifname, "up"); err != nil {
				return err
			}
		}
		if err := tetherUp(s); err != nil {
			return err
		}
	}
	return s.Remove(p.TetherMarker)
}

// tetherUp brings GL's tethering up exactly once: netifd reloads its config (tethering is enabled again, maybe on a
// repaired interface) and the interface is set up. /sbin/ifup would reload, then take it down and up again: a
// second "ifup" for the iface hotplug, which restarts GL's Tailscale each time. Bringing an interface up always
// fires it once: a real hand-back restarts GL's Tailscale once.
func tetherUp(s system.System) error {
	if err := s.Exec("ubus", "call", "network", "reload"); err != nil {
		return err
	}
	return s.Exec("ubus", "call", "network.interface", "up", `{"interface":"tethering"}`)
}
