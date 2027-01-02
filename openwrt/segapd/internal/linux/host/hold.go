package host

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

const (
	// RadioFile keeps NetworkManager off the radios given to SegAP, also at the next boot before segapd starts.
	RadioFile = "/etc/NetworkManager/conf.d/90-segap-radio.conf"
	// BoardFile does it for the HaLow boards in an enabled link (a rule by serial: a board's MAC and name can change).
	// Both are also SegAP's own list of what it holds where systemd-networkd runs the network, whose files are in networkd.go.
	BoardFile = "/etc/udev/rules.d/90-segap-boards.rules"

	// forcedNote marks in both files what NetworkManager had to be told a second time, over D-Bus: giving that back
	// takes the opposite command.
	forcedNote = "# also nmcli device set: "
	heldNote   = "# held: "
	// blockedNote names the radios that were switched off (rfkill) when SegAP got them. The file is in /etc, so this is
	// still known after a reboot.
	blockedNote = "# was switched off: "
	// ipv6Note has accept_ra and addr_gen_mode of each radio from before ("<MAC>=0,1"). NetworkManager sets both when it first
	// sees a radio, but not on one that it gets later, as after a start of the system with the file there.
	ipv6Note = "# IPv6 before: "

	procIPv6  = "/proc/sys/net/ipv6/conf/"
	sysPhys   = "/sys/class/ieee80211"
	sysRfkill = "/sys/class/rfkill"
)

// held is what one of the two files holds: MACs or serials, those that needed the command, those that were switched off,
// and the radios' IPv6 settings from before.
type held struct{ ids, forced, blocked, ipv6 []string }

func readHeld(s system.System, path string) (held, error) {
	var h held
	data, err := s.ReadFile(path)
	if err != nil && !system.IsNotExist(err) {
		return h, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		if v, ok := strings.CutPrefix(line, heldNote); ok {
			h.ids = strings.Fields(v)
		}
		if v, ok := strings.CutPrefix(line, forcedNote); ok {
			h.forced = strings.Fields(v)
		}
		if v, ok := strings.CutPrefix(line, blockedNote); ok {
			h.blocked = strings.Fields(v)
		}
		if v, ok := strings.CutPrefix(line, ipv6Note); ok {
			h.ipv6 = strings.Fields(v)
		}
	}
	return h, nil
}

func (h held) header(what string) string {
	out := "# Written by SegAP: " + what + " SegAP runs them, NetworkManager leaves them alone.\n# SegAP removes this file when it stops. Don't edit it.\n" +
		heldNote + strings.Join(h.ids, " ") + "\n"
	if len(h.forced) > 0 {
		out += forcedNote + strings.Join(h.forced, " ") + "\n"
	}
	if len(h.blocked) > 0 {
		out += blockedNote + strings.Join(h.blocked, " ") + "\n"
	}
	if len(h.ipv6) > 0 {
		out += ipv6Note + strings.Join(h.ipv6, " ") + "\n"
	}
	return out
}

// with is list with or without v.
func with(list []string, v string, in bool) []string {
	var out []string
	for _, x := range list {
		if x != v {
			out = append(out, x)
		}
	}
	if in {
		out = append(out, v)
	}
	sort.Strings(out)
	return out
}

// ---------------------------------------------------------------- radios

// ownNames are SegAP's own interfaces, as in the package's 50-segap.conf. That file isn't enough: netplan, which Raspberry Pi
// OS uses, has NetworkManager manage every Wi-Fi and cable by a file in /run, which wins over one in /usr/lib.
const ownNames = "interface-name:br-sg*,interface-name:segap-*,interface-name:sg*,"

func (h held) radioText() string {
	if len(h.ids) == 0 {
		return ""
	}
	return h.header("the Wi-Fi radios given to SegAP.") + "\n[device-segap-radio]\nmatch-device=" + ownNames + "mac:" + strings.Join(h.ids, ",mac:") + "\nmanaged=0\n"
}

// HoldRadio takes the radio with permMAC from NetworkManager or systemd-networkd, or gives it back. Only their configuration
// is read again: the connections go on. A radio that is switched off (rfkill), as all are on a fresh Raspberry Pi OS, is
// switched on, this one only, and off again when it is given back. Nothing happens when it is so already. Call it before
// every start of the access point: NetworkManager can switch all radios off again. Without NetworkManager a radio that the
// device's own Wi-Fi connection uses isn't taken; that error is meant for the user.
func HoldRadio(s system.System, permMAC string, hold bool) error {
	mac := strings.ToLower(permMAC)
	if !macRe.MatchString(mac) {
		return fmt.Errorf("%q is not a MAC address", permMAC)
	}
	if platform.Unprivileged(s) {
		return platform.AskRoot(s, platform.ActRadio, platform.RootRadio{MAC: mac, Hold: hold})
	}
	old, err := readHeld(s, RadioFile)
	if err != nil {
		return err
	}
	switches, err := rfkills(s, mac)
	if err != nil {
		return err
	}
	next := held{ids: with(old.ids, mac, hold), forced: old.forced, blocked: old.blocked, ipv6: old.ipv6}
	k := radioKind(s)
	if hold {
		if !contains(old.ids, mac) {
			next.ipv6 = append(without(old.ipv6, mac), ipv6Of(s, mac)...)
			sort.Strings(next.ipv6)
		}
		if len(switches["1"]) > 0 {
			next.blocked = with(old.blocked, mac, true)
		}
		// Last: neither program may find a radio that just went on.
		k.after = func(u *undo) error { return flip(s, u, switches["1"], "1", "0") }
	} else {
		next.forced, next.blocked = with(old.forced, mac, false), with(old.blocked, mac, false)
		next.ipv6 = without(old.ipv6, mac)
		k.before = func(u *undo) error {
			ipv6Back(s, u, old.ipv6, mac) // first: once NetworkManager has the radio these are its own
			if contains(old.blocked, mac) {
				return flip(s, u, switches["0"], "0", "1")
			}
			return nil
		}
	}
	return networkdRadio(s, next.ids, func() error { return switchHeld(s, k, old, next) })
}

// HeldRadios are the permanent MACs of the radios that are given to SegAP.
func HeldRadios(s system.System) ([]string, error) {
	h, err := readHeld(s, RadioFile)
	return h.ids, err
}

// rfkills are the switches of the radio with the permanent MAC mac: their files by what is in them ("1": off).
func rfkills(s system.System, mac string) (map[string][]string, error) {
	out := map[string][]string{}
	names, err := s.ListDir(sysRfkill)
	if err != nil {
		return nil, err
	}
	for _, n := range names {
		dir := sysRfkill + "/" + n + "/"
		var v [3]string
		for i, f := range []string{"type", "name", "soft"} {
			if v[i], err = readTrim(s, dir+f); err != nil && !system.IsNotExist(err) {
				return nil, err
			}
		}
		if v[0] != "wlan" || v[1] == "" || strings.Contains(v[1], "/") {
			continue
		}
		perm, err := readTrim(s, sysPhys+"/"+v[1]+"/macaddress")
		if err != nil && !system.IsNotExist(err) {
			return nil, err
		}
		if strings.EqualFold(perm, mac) {
			out[v[2]] = append(out[v[2]], dir+"soft")
		}
	}
	return out, nil
}

// flip writes to into the switches, which have from.
func flip(s system.System, u *undo, files []string, from, to string) error {
	for _, f := range files {
		u.add(func() error { return s.WriteFile(f, []byte(from)) })
		if err := s.WriteFile(f, []byte(to)); err != nil {
			return err
		}
	}
	return nil
}

var (
	ipv6Names = [2]string{"accept_ra", "addr_gen_mode"}
	ipv6RE    = regexp.MustCompile(`^([0-9a-f:]{17})=(\d),(\d)$`)
)

// ipv6Of is the note about the radio with the permanent MAC mac: none when it isn't there, or has no IPv6.
func ipv6Of(s system.System, mac string) []string {
	devs, _ := radioDevs(s, mac)
	for _, dev := range devs {
		a, _ := readTrim(s, procIPv6+dev+"/"+ipv6Names[0])
		b, _ := readTrim(s, procIPv6+dev+"/"+ipv6Names[1])
		if note := mac + "=" + a + "," + b; ipv6RE.MatchString(note) {
			return []string{note}
		}
	}
	return nil
}

func without(notes []string, mac string) []string {
	var out []string
	for _, n := range notes {
		if !strings.HasPrefix(n, mac+"=") {
			out = append(out, n)
		}
	}
	return out
}

// ipv6Back puts a radio's two settings back as the note says. A radio is given back also when that doesn't work: without a
// connection they do nothing, and NetworkManager sets both for each connection it makes.
func ipv6Back(s system.System, u *undo, notes []string, mac string) {
	for _, n := range notes {
		m := ipv6RE.FindStringSubmatch(n)
		if m == nil || m[1] != mac {
			continue
		}
		devs, _ := radioDevs(s, mac)
		for _, dev := range devs {
			for i, name := range ipv6Names {
				file := procIPv6 + dev + "/" + name
				is, err := readTrim(s, file)
				if err != nil || is == m[2+i] {
					continue
				}
				u.add(func() error { return s.WriteFile(file, []byte(is)) })
				_ = s.WriteFile(file, []byte(m[2+i]))
			}
		}
	}
}

func radioKind(s system.System) heldKind {
	return heldKind{
		file: RadioFile, text: held.radioText,
		reload: func(...string) error { return reloadNM(s) },
		devs:   func(id string) ([]string, error) { return radioDevs(s, id) },
	}
}

// radioDevs are the interfaces of the radio with the permanent MAC mac, without SegAP's access points.
func radioDevs(s system.System, mac string) ([]string, error) {
	var out []string
	names, err := s.ListDir(sysNet)
	if err != nil {
		return nil, err
	}
	for _, n := range names {
		if ownDev(n) || n == "bonding_masters" {
			continue
		}
		v, err := readTrim(s, sysNet+"/"+n+"/phy80211/macaddress")
		if err != nil && !system.IsNotExist(err) {
			return nil, err
		}
		if strings.EqualFold(v, mac) {
			out = append(out, n)
		}
	}
	return out, nil
}

// ---------------------------------------------------------------- HaLow boards

func (h held) boardText() string {
	if len(h.ids) == 0 {
		return ""
	}
	b := h.header("the HaLow boards SegAP uses.") + "\nACTION==\"remove\", GOTO=\"segap_boards_end\"\n"
	for _, id := range h.ids {
		// The serial as the firmware (plain) and the chip's own USB console (with colons) write it.
		c := ""
		for i := 0; i < len(id); i += 2 {
			c += ":" + id[i:i+2]
		}
		c = c[1:]
		serial := `"` + id + "|" + strings.ToLower(id) + "|" + c + "|" + strings.ToLower(c) + `"`
		b += `SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="` + usb.Vendor + `", ATTR{serial}==` + serial + `, ENV{ID_MM_DEVICE_IGNORE}="1"` + "\n" +
			`SUBSYSTEM=="net|tty", SUBSYSTEMS=="usb", ATTRS{idVendor}=="` + usb.Vendor + `", ATTRS{serial}==` + serial + `, ENV{NM_UNMANAGED}="1", ENV{ID_MM_PORT_IGNORE}="1"` + "\n"
	}
	return b + "LABEL=\"segap_boards_end\"\n"
}

// HoldBoards makes serials the boards that NetworkManager, systemd-networkd and ModemManager leave alone: those in an enabled
// link and no others (none: the rule file goes). Only their own devices are looked at again.
func HoldBoards(s system.System, serials []string) error {
	if platform.Unprivileged(s) {
		return platform.AskRoot(s, platform.ActBoards, platform.RootBoards{Serials: append([]string{}, serials...)})
	}
	old, err := readHeld(s, BoardFile)
	if err != nil {
		return err
	}
	var next held
	for _, serial := range serials {
		id := config.NormalizeSerial(serial)
		if id == "" {
			return fmt.Errorf("%q is not a board's serial number", serial)
		}
		next.ids = with(next.ids, id, true)
	}
	for _, id := range old.forced {
		if contains(next.ids, id) {
			next.forced = append(next.forced, id)
		}
	}
	k := heldKind{
		file: BoardFile, text: held.boardText,
		reload: func(ids ...string) error {
			if err := s.Exec("udevadm", "control", "--reload"); err != nil {
				return err
			}
			argv := []string{"udevadm", "trigger", "--action=change", "--settle"}
			n := len(argv)
			for _, b := range usb.ScanUSB(s).Boards {
				if !contains(ids, b.Serial) {
					continue
				}
				argv = append(argv, usb.SysUSB+"/"+b.Dev)
				if b.Iface != "" {
					argv = append(argv, sysNet+"/"+b.Iface)
				}
				if b.Tty != "" {
					argv = append(argv, "/sys/class/tty/"+b.Tty)
				}
			}
			if len(argv) == n {
				return nil // not plugged in: the rule counts when they are
			}
			return s.Exec(argv...)
		},
		devs: func(id string) ([]string, error) {
			if b := usbBoard(s, id); b != nil && b.Iface != "" {
				return []string{b.Iface}, nil
			}
			return nil, nil
		},
	}
	return networkdBoards(s, next.ids, func() error { return switchHeld(s, k, old, next) })
}

func usbBoard(s system.System, serial string) *usb.Board {
	scan := usb.ScanUSB(s)
	return scan.Board(serial)
}

// ReleaseHeld gives every radio and board back, from what the two files say, so it also works after a crash. While the
// system shuts down they stay: at the next boot NetworkManager would else take the radio before SegAP starts.
func ReleaseHeld(s system.System) error {
	if platform.Unprivileged(s) {
		return platform.AskRoot(s, platform.ActRelease, nil)
	}
	if out, _ := s.Query("systemctl", "is-system-running"); strings.TrimSpace(out) == "stopping" {
		return nil
	}
	var errs []string
	h, err := readHeld(s, RadioFile)
	if err != nil {
		errs = append(errs, err.Error())
	}
	for _, mac := range h.ids {
		if err := HoldRadio(s, mac, false); err != nil {
			errs = append(errs, err.Error())
		}
	}
	if err == nil && len(h.ids) == 0 {
		// A file without its list (edited, or cut short by a power loss) goes all the same.
		if err := switchHeld(s, radioKind(s), held{}, held{}); err != nil {
			errs = append(errs, err.Error())
		} else if err := s.Remove(RadioFile); err != nil {
			errs = append(errs, err.Error())
		}
	}
	if err := HoldBoards(s, nil); err != nil {
		errs = append(errs, err.Error())
	}
	return joined(errs)
}

// ---------------------------------------------------------------- both

type heldKind struct {
	file   string
	text   func(held) string
	reload func(ids ...string) error // make the file count for these
	// devs are an id's network interfaces now.
	devs func(id string) ([]string, error)
	// before and after are more to do at the beginning and the end (nil: nothing).
	before, after func(u *undo) error
}

// switchHeld goes from old to next: the file, its reload, and then a look whether NetworkManager agrees. Where it still
// runs an interface it is told directly, which lasts until it restarts (then the file counts).
func switchHeld(s system.System, k heldKind, old, next held) error {
	var u undo
	var changed []string
	for _, id := range append(append([]string{}, old.ids...), next.ids...) {
		if contains(old.ids, id) != contains(next.ids, id) && !contains(changed, id) {
			changed = append(changed, id)
		}
	}
	before, err := s.ReadFile(k.file)
	if err != nil && !system.IsNotExist(err) {
		return err
	}
	if k.before != nil {
		if err := k.before(&u); err != nil {
			return u.run(err)
		}
	}
	if text := k.text(next); text != string(before) {
		u.add(func() error { return k.reload(changed...) })
		u.add(func() error { return putFile(s, k.file, string(before)) })
		if err := putFile(s, k.file, text); err != nil {
			return u.run(err)
		}
		if err := k.reload(changed...); err != nil {
			return u.run(err)
		}
	}
	for _, id := range old.forced {
		if contains(next.ids, id) {
			continue
		}
		devs, err := k.devs(id)
		if err != nil {
			return u.run(err)
		}
		for _, dev := range devs {
			u.add(func() error { return setManaged(s, dev, "no") })
			if err := setManaged(s, dev, "yes"); err != nil {
				return u.run(err)
			}
		}
	}
	for _, id := range next.ids {
		devs, err := k.devs(id)
		if err != nil {
			return u.run(err)
		}
		for _, dev := range devs {
			is, err := waitUnmanaged(s, dev)
			if err != nil {
				return u.run(err)
			}
			if is {
				continue
			}
			if !contains(next.forced, id) {
				next.forced = with(next.forced, id, true)
				u.add(func() error { return putFile(s, k.file, string(before)) })
				if err := putFile(s, k.file, k.text(next)); err != nil {
					return u.run(err)
				}
			}
			u.add(func() error { return setManaged(s, dev, "yes") })
			if err := setManaged(s, dev, "no"); err != nil {
				return u.run(err)
			}
			if is, err = waitUnmanaged(s, dev); err == nil && !is {
				err = fmt.Errorf("NetworkManager doesn't let go of %s", dev)
			}
			if err != nil {
				return u.run(err)
			}
		}
	}
	if k.after != nil {
		if err := k.after(&u); err != nil {
			return u.run(err)
		}
	}
	return nil
}

// Unmanaged waits up to 2 seconds until NetworkManager leaves dev alone.
func Unmanaged(s system.System, dev string) (bool, error) { return waitUnmanaged(s, dev) }

func setManaged(s system.System, dev, v string) error {
	return ignoreNoNM(s.Exec("nmcli", "device", "set", dev, "managed", v))
}

// waitUnmanaged looks up to 2 seconds whether NetworkManager has let go of dev. It is asked for the state's number: the
// words are translated.
func waitUnmanaged(s system.System, dev string) (bool, error) {
	for i := 0; ; i++ {
		out, err := s.Query("nmcli", "-g", "GENERAL.STATE", "device", "show", dev)
		if err != nil {
			if noNM(err) || strings.Contains(err.Error(), "exit status 10") {
				return true, nil // it isn't there, or doesn't know the interface
			}
			return false, err
		}
		if n, _, _ := strings.Cut(strings.TrimSpace(out), " "); n == "10" || n == "" {
			return true, nil
		}
		if i == 10 {
			return false, nil
		}
		sleep(200 * time.Millisecond)
	}
}

// reloadNM makes NetworkManager read its configuration again. This command ends with status 1 for every failure, also
// when NetworkManager doesn't run, so another one is asked about that.
func reloadNM(s system.System) error {
	err := s.Exec("nmcli", "general", "reload", "conf")
	if err == nil || noNM(err) {
		return nil
	}
	if _, e := s.Query("nmcli", "-g", "GENERAL.STATE", "device", "show", "lo"); e != nil && noNM(e) {
		return nil
	}
	return err
}

// noNM: NetworkManager isn't installed or doesn't run (nmcli(1): exit status 8), or not even D-Bus does. Then nobody
// holds anything, and the file counts when it starts.
func noNM(err error) bool {
	return missing(err) || strings.Contains(err.Error(), "exit status 8") || strings.Contains(err.Error(), "NMClient object: Could not connect")
}

func ignoreNoNM(err error) error {
	if err != nil && noNM(err) {
		return nil
	}
	return err
}
