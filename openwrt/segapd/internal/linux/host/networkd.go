package host

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// A device whose network systemd-networkd runs (Armbian; netplan only writes files for it) instead of NetworkManager.
// Everything SegAP tells it is in files of its own, in front of netplan's 10-netplan-*: an interface gets the first file
// that fits. PI-NETWORKD.md has what was measured.
const (
	networkdUnit = "systemd-networkd.service"
	networkDir   = "/etc/systemd/network"

	// NetworkdConf keeps networkd from deleting SegAP's ip rules, which it does whenever it sets up an interface.
	NetworkdConf = "/etc/systemd/networkd.conf.d/90-segap.conf"
	// NetworkFile keeps it off SegAP's own interfaces.
	NetworkFile = networkDir + "/03-segap.network"
	// LinkFile keeps udev from renaming SegAP's access points: Debian names everything on USB after its MAC, and the
	// interface of an access point on a USB adapter would be wlx<mac> a moment after it was made. (With NetworkManager
	// as well; Raspberry Pi OS has switched that off.)
	LinkFile = networkDir + "/03-segap.link"

	// heldRadios and heldBoard+<serial>+.network are RadioFile's and BoardFile's counterparts.
	heldRadios = networkDir + "/03-segap-radio.network"
	heldBoard  = networkDir + "/03-segap-board-"

	// confState says which start of networkd runs "with" or "without" NetworkdConf, where the file alone doesn't tell.
	confState = platform.RunDir + "/networkd.conf"
	// reloadDue is there from before a file changes until networkd has read it.
	reloadDue = platform.RunDir + "/networkd.reload"

	// lastMetric is a HaLow board's that SegAP doesn't use: after a cable (100), Wi-Fi (600), networkd's own default
	// (1024) and the USB port (2000).
	lastMetric = 3000
)

const (
	byUs      = "# Written by SegAP, which removes it when it stops. Don't edit it.\n"
	unmanaged = "\n[Link]\nUnmanaged=yes\nRequiredForOnline=no\n"

	confText = byUs + "# Without this systemd-networkd deletes SegAP's routing rules each time a network card is plugged in.\n" +
		"[Network]\nManageForeignRoutingPolicyRules=no\nManageForeignRoutes=no\n"
	// The names of render.BridgeName, APIfname and PortName, TsVeth and TsPeer.
	ownText = byUs + "[Match]\nName=br-sg* segap-* sg[0-9] sg[0-9]p sg[0-9][0-9] sg[0-9][0-9]p sg[0-9][0-9][0-9] sg[0-9][0-9][0-9]p\n" + unmanaged
	// No NamePolicy but "keep": the interface stays what it was made as.
	linkText = byUs + "[Match]\nOriginalName=segap-*\n\n[Link]\nNamePolicy=keep\n"
)

// ownSamples are interfaces as SegAP makes them, for what networkd would do with one that isn't there yet.
var ownSamples = []facts.NetDev{
	{Names: []string{render.BridgeName("g1")}, Type: "bridge", Kind: "bridge", Props: map[string]string{"ID_NET_DRIVER": "bridge"}},
	{Names: []string{render.BridgeName("a-long-name")}, Type: "bridge", Kind: "bridge", Props: map[string]string{"ID_NET_DRIVER": "bridge"}},
	{Names: []string{render.TsVeth(1)}, Type: "ether", Kind: "veth", Props: map[string]string{"ID_NET_DRIVER": "veth"}},
	// What udev says of these depends on the radio.
	{Names: []string{render.APIfname("2g")}, Type: "wlan", Wlan: "ap"},
	{Names: []string{render.APIfname("5g")}, Type: "wlan", Wlan: "ap"},
	{Names: []string{render.PortName("5g", 1)}, Type: "wlan", Wlan: "ap-vlan"},
}

// networkPrograms tells who runs the device's network now.
func networkPrograms(s system.System) (nm, networkd bool, err error) {
	// A line per unit. The exit code also says "failed" when one of them isn't active.
	out, err := s.Query("systemctl", "is-active", "NetworkManager.service", networkdUnit)
	f := strings.Fields(out)
	if len(f) < 2 {
		return false, false, fmt.Errorf("systemctl doesn't say which program runs the network: %w", err)
	}
	return running(f[0]), running(f[1]), nil
}

func running(state string) bool {
	return state == "active" || state == "reloading" || state == "activating"
}

// SystemdOn writes SegAP's settings for udev and systemd-networkd and brings them into force. To be called before SegAP
// makes its first interface, and again when the uplinks change (HaLow boards that aren't used are put last, and which
// board may be asked for names depends on that). Nothing happens when all is as wanted; with NetworkManager only the file
// for udev is written.
//
// networkd reads its .network files with "networkctl reload", which touches only interfaces whose file changed. It reads
// networkd.conf only at its start, so that takes one restart: addresses, leases and connections stay.
func SystemdOn(s system.System) error {
	nm, networkd, err := networkPrograms(s)
	if err != nil {
		return err
	}
	var u undo
	back, err := putLink(s, linkText)
	if err != nil {
		return err
	}
	u.add(back)
	if !networkd || nm {
		return nil
	}
	last, err := boardsLastText(s)
	if err != nil {
		return u.run(err)
	}
	if back, err = putNetworks(s, map[string]string{NetworkFile: ownText, facts.BoardsLastFile: last}); err != nil {
		return u.run(err)
	}
	u.add(back)
	if err := confOn(s); err != nil {
		return u.run(err)
	}
	return nil
}

// SystemdOff removes all of it, from what is there, so it also works after a crash: when SegAP stops, after ReleaseHeld,
// and when the package is removed. While the system shuts down the files stay, as ReleaseHeld's.
//
// networkd isn't started again: until its next start it only goes on to leave other programs' rules alone. It isn't told
// either that the file for unused HaLow boards is gone: a board that got an ordinary network card's place at this moment
// would take the internet connection over.
func SystemdOff(s system.System) error {
	if out, _ := s.Query("systemctl", "is-system-running"); strings.TrimSpace(out) == "stopping" {
		return nil
	}
	var errs []string
	fail := func(err error) {
		if err != nil {
			errs = append(errs, err.Error())
		}
	}
	names, err := s.ListDir(networkDir)
	fail(err)
	gone := map[string]string{NetworkFile: "", heldRadios: ""}
	for _, n := range names {
		p := networkDir + "/" + n
		if strings.HasPrefix(p, heldBoard) && strings.HasSuffix(p, ".network") {
			gone[p] = ""
		}
	}
	_, err = putNetworks(s, gone)
	fail(err)
	_, err = putLink(s, "")
	fail(err)
	fail(confOff(s))
	fail(s.Remove(facts.BoardsLastFile))
	// What a power cut left of a file being written.
	for _, n := range names {
		if n = strings.TrimSuffix(n, ".tmp"); strings.HasPrefix(n, "03-segap") || networkDir+"/"+n == facts.BoardsLastFile {
			fail(s.Remove(networkDir + "/" + n + ".tmp"))
		}
	}
	fail(s.Remove(NetworkdConf + ".tmp"))
	return joined(errs)
}

// ---------------------------------------------------------------- files

// putLink writes or removes LinkFile. back puts the old one back.
func putLink(s system.System, text string) (back func() error, err error) {
	old, err := s.ReadFile(LinkFile)
	if err != nil && !system.IsNotExist(err) {
		return nil, err
	}
	if string(old) == text && (text != "" || err != nil) {
		return func() error { return nil }, nil
	}
	put := func(text string) error {
		if err := putFile(s, LinkFile, text); err != nil {
			return err
		}
		_ = s.Exec("udevadm", "control", "--reload") // else udev sees it by itself within 3 seconds
		return nil
	}
	back = func() error { return put(string(old)) }
	if err := put(text); err != nil {
		return nil, undo{back}.run(err)
	}
	return back, nil
}

// putNetworks brings .network files (path to text, "": none) to what is wanted and has networkd read them. back puts the
// old ones back.
func putNetworks(s system.System, want map[string]string) (back func() error, err error) {
	paths := make([]string, 0, len(want))
	for p := range want {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	old, change := map[string]string{}, map[string]bool{}
	for _, p := range paths {
		data, err := s.ReadFile(p)
		if err != nil && !system.IsNotExist(err) {
			return nil, err
		}
		old[p] = string(data)
		if old[p] != want[p] || want[p] == "" && err == nil { // an empty file goes as well
			change[p] = true
		}
	}
	back = func() error { return nil }
	if len(change) == 0 && !system.Exists(s, reloadDue) {
		return back, nil
	}
	put := func(texts map[string]string) error {
		if err := s.WriteFile(reloadDue, []byte("1\n")); err != nil {
			return err
		}
		for _, p := range paths {
			if !change[p] {
				continue
			}
			if err := putFile(s, p, texts[p]); err != nil {
				return err
			}
		}
		if err := reloadNetworkd(s); err != nil {
			return err
		}
		_ = s.Remove(reloadDue) // if it stays, networkd is asked once more than needed
		return nil
	}
	back = func() error { return put(old) }
	if err := put(want); err != nil {
		return nil, undo{back}.run(err)
	}
	return back, nil
}

func reloadNetworkd(s system.System) error {
	err := s.Exec("networkctl", "reload")
	if err != nil {
		if _, networkd, e := networkPrograms(s); e == nil && !networkd {
			return nil // it reads them when it starts
		}
	}
	return err
}

// invocation is the id of networkd's present start.
func invocation(s system.System) (string, error) {
	out, err := s.Query("systemctl", "show", "--property=InvocationID", "--value", networkdUnit)
	return strings.TrimSpace(out), err
}

func confOn(s system.System) error {
	data, err := s.ReadFile(NetworkdConf)
	if err != nil && !system.IsNotExist(err) {
		return err
	}
	now, err := invocation(s)
	if err != nil {
		return err
	}
	state, err := readTrim(s, confState)
	if err != nil && !system.IsNotExist(err) {
		return err
	}
	old := string(data)
	u := undo{}
	if old != confText {
		if state != "with "+now {
			state = "without " + now
			if err := s.WriteFile(confState, []byte(state+"\n")); err != nil {
				return err
			}
		}
		u.add(func() error { return putFile(s, NetworkdConf, old) })
		if err := putFile(s, NetworkdConf, confText); err != nil {
			return u.run(err)
		}
	}
	if state == "without "+now {
		if err := s.Exec("systemctl", "restart", networkdUnit); err != nil {
			return u.run(err)
		}
	}
	return nil
}

func confOff(s system.System) error {
	if !system.Exists(s, NetworkdConf) {
		return nil
	}
	// SegAP can start again without another restart of networkd.
	if now, err := invocation(s); err == nil && now != "" {
		if state, _ := readTrim(s, confState); state != "without "+now {
			if err := s.WriteFile(confState, []byte("with "+now+"\n")); err != nil {
				return err
			}
		}
	}
	return s.Remove(NetworkdConf)
}

// ---------------------------------------------------------------- radios and boards given to SegAP

// networkdLinks are networkd's interfaces with its state for each: unmanaged, pending, configuring, configured, failed...
func networkdLinks(s system.System) (map[string]string, error) {
	out, err := s.Query("networkctl", "--no-pager", "--no-legend", "--full", "list")
	if err != nil {
		return nil, err
	}
	links := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		if f := strings.Fields(line); len(f) == 5 { // number, name, type, state of the link, networkd's
			links[f[1]] = f[4]
		}
	}
	return links, nil
}

// networkdRuns: the state is one of an interface that networkd has set up or is about to.
func networkdRuns(state string) bool {
	return state != "" && state != "unmanaged" && state != "linger"
}

// letGo waits up to 2 seconds for networkd to leave dev alone.
func letGo(s system.System, dev, file string) error {
	for i := 0; ; i++ {
		links, err := networkdLinks(s)
		if err != nil {
			return err
		}
		if !networkdRuns(links[dev]) {
			return nil
		}
		if i == 10 {
			break
		}
		sleep(200 * time.Millisecond)
	}
	return fmt.Errorf("systemd-networkd doesn't let go of %s. A file in /etc/systemd/network that sorts before %s probably names it: "+
		"rename that file so that its name begins with 04 or more, then run: sudo networkctl reload", dev, strings.TrimPrefix(file, networkDir+"/"))
}

// holdNetworks brings the files (as putNetworks) to want and checks that networkd leaves devs alone (interface to file).
// rest is what else belongs to the change; if it fails, the files go back.
func holdNetworks(s system.System, want map[string]string, devs func() (map[string]string, error), rest func() error) error {
	nm, networkd, err := networkPrograms(s)
	if err != nil {
		return err
	}
	if !networkd || nm {
		for p := range want {
			want[p] = "" // from when networkd ran the network
		}
	}
	back, err := putNetworks(s, want)
	if err != nil {
		return err
	}
	u := undo{back}
	if networkd && !nm {
		list, err := devs()
		if err != nil {
			return u.run(err)
		}
		for dev, file := range list {
			if err := letGo(s, dev, file); err != nil {
				return u.run(err)
			}
		}
	}
	if err := rest(); err != nil {
		return u.run(err)
	}
	return nil
}

// networkdRadio is HoldRadio's part for systemd-networkd, around its part for NetworkManager (rest). macs are all radios
// held after it. A radio that a supplicant of the device connects isn't taken: that would go on beside the access point,
// and come back at each boot.
func networkdRadio(s system.System, macs []string, rest func() error) error {
	old, err := s.ReadFile(heldRadios)
	if err != nil && !system.IsNotExist(err) {
		return err
	}
	devs := func() (map[string]string, error) {
		out := map[string]string{}
		for _, mac := range macs {
			list, err := radioDevs(s, mac)
			if err != nil {
				return nil, err
			}
			for _, dev := range list {
				out[dev] = heldRadios
			}
		}
		return out, nil
	}
	nm, networkd, err := networkPrograms(s)
	if err != nil {
		return err
	}
	text := ""
	if networkd && !nm && len(macs) > 0 {
		units, err := facts.RadioUnits(s)
		if err != nil {
			return err
		}
		for _, mac := range macs {
			if strings.Contains(string(old), mac) {
				continue // held already: segapd starts again
			}
			list, err := radioDevs(s, mac)
			if err != nil {
				return err
			}
			for _, dev := range list {
				if units[dev] != "" {
					return radioInUse(dev, units[dev])
				}
			}
		}
		text = byUs + "# The Wi-Fi radios given to SegAP.\n[Match]\nPermanentMACAddress=" + strings.Join(macs, " ") + "\n" + unmanaged
	}
	return holdNetworks(s, map[string]string{heldRadios: text}, devs, rest)
}

func radioInUse(dev, unit string) error {
	fix := "Switch that off first (sudo systemctl disable --now " + unit + ")"
	if strings.HasPrefix(unit, "netplan-") {
		fix = "Remove " + dev + " from the files in /etc/netplan first and run: sudo netplan apply"
	}
	return fmt.Errorf("the %s's own Wi-Fi connection uses the radio %s (%s). %s, or choose another radio", config.DeviceWord, dev, unit, fix)
}

// networkdBoards is HoldBoards' part for systemd-networkd, around the rest of it. A file per board, by serial: a board's
// MAC and name can change, and networkd wants all properties in a file to hold.
func networkdBoards(s system.System, serials []string, rest func() error) error {
	names, err := s.ListDir(networkDir)
	if err != nil {
		return err
	}
	want := map[string]string{}
	for _, n := range names {
		if p := networkDir + "/" + n; strings.HasPrefix(p, heldBoard) && strings.HasSuffix(p, ".network") {
			want[p] = ""
		}
	}
	file := map[string]string{}
	for _, serial := range serials {
		id := config.NormalizeSerial(serial)
		if id == "" {
			return fmt.Errorf("%q is not a board's serial number", serial)
		}
		file[id] = heldBoard + id + ".network"
		want[file[id]] = byUs + "# A HaLow board SegAP uses.\n[Match]\nProperty=ID_VENDOR_ID=" + usb.Vendor + " ID_SERIAL_SHORT=" + anyCase(id) + "\n" + unmanaged
	}
	devs := func() (map[string]string, error) {
		out := map[string]string{}
		for _, b := range usb.ScanUSB(s).Boards {
			if f := file[b.Serial]; f != "" && b.Iface != "" {
				out[b.Iface] = f
			}
		}
		return out, nil
	}
	return holdNetworks(s, want, devs, rest)
}

// anyCase is a pattern for a serial in capitals or small letters.
func anyCase(serial string) string {
	var b strings.Builder
	for _, r := range serial {
		if l := strings.ToLower(string(r)); l != string(r) {
			b.WriteString("[" + string(r) + l + "]")
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// ---------------------------------------------------------------- boards nobody uses

// userNote lists the boards in BoardsLastFile that the user has set up.
const userNote = "# set up by the user: "

// boardsLastText is the file for the HaLow boards that SegAP knows but doesn't use. Plugged in, one looks like any
// network card: netplan's file gives it the metric of the cable, and the way to the internet it offers usually goes
// nowhere. With this file it gets an address and comes last, and isn't asked for names, unless it is the only way out. A
// board for which the user has a file of its own is left out.
func boardsLastText(s system.System) (string, error) {
	data, err := s.ReadFile(facts.BoardsLastFile)
	if err != nil && !system.IsNotExist(err) {
		return "", err
	}
	mine := map[string]bool{}
	for _, line := range strings.Split(string(data), "\n") {
		if v, ok := strings.CutPrefix(line, userNote); ok {
			for _, id := range strings.Fields(v) {
				if config.NormalizeSerial(id) == id {
					mine[id] = true // it may be unplugged now
				}
			}
		}
	}
	boards := map[string]bool{} // their interfaces
	var files []facts.NetFile
	for _, b := range usb.ScanUSB(s).Boards {
		if b.Iface == "" {
			continue
		}
		if files == nil {
			if files, err = facts.NetFiles(s); err != nil {
				return "", err
			}
		}
		props, err := facts.UdevProps(s, b.Iface)
		if err != nil {
			return "", err
		}
		delete(mine, b.Serial)
		dev := facts.NetDev{Names: []string{b.Iface}, MAC: b.MAC, Type: "ether", Props: props}
		for _, f := range files {
			if f.Path == facts.BoardsLastFile || strings.HasPrefix(f.Path, networkDir+"/03-segap") || !f.Fits(dev) {
				continue
			}
			if f.Specific() {
				mine[b.Serial] = true
			}
			break // the one it would get
		}
		boards[b.Iface] = !mine[b.Serial]
	}
	var routes []struct {
		Dev      string `json:"dev"`
		Protocol any    `json:"protocol"`
	}
	if len(boards) > 0 {
		if err := queryJSON(s, &routes, "ip", "-j", "-4", "route", "show", "table", "main", "default"); err != nil {
			return "", err
		}
	}
	names := "no"
	for _, r := range routes {
		if fmt.Sprint(r.Protocol) == render.UsbRouteProto {
			continue // SegAP's own
		}
		if !boards[r.Dev] {
			names = "no"
			break
		}
		names = "yes"
	}
	var left []string
	for id := range mine {
		left = append(left, id)
	}
	sort.Strings(left)
	text := byUs + "# HaLow boards that no link in SegAP uses: they get an address, and are the last way to the internet.\n"
	if len(left) > 0 {
		text += userNote + strings.Join(left, " ") + "\n"
	}
	text += "[Match]\nProperty=ID_VENDOR_ID=" + usb.Vendor + " ID_MODEL_ID=" + usb.ProductNet + "\n"
	for _, id := range left {
		text += "Property=!ID_SERIAL_SHORT=" + anyCase(id) + "\n"
	}
	return text + "\n[Link]\nRequiredForOnline=no\n\n[Network]\nDHCP=ipv4\nLinkLocalAddressing=ipv6\nIPv6AcceptRA=no\n" +
		fmt.Sprintf("\n[DHCPv4]\nRouteMetric=%d\nUseDNS=%s\nUseDomains=no\nUseNTP=no\nUseHostname=no\n", lastMetric, names), nil
}

// ---------------------------------------------------------------- can SegAP run beside it?

const (
	startSegap  = "start SegAP again, which writes them: sudo systemctl restart segap"
	restartBoth = "sudo systemctl restart systemd-networkd segap"
)

// networkdConflict looks whether networkd, as it runs now, leaves SegAP's interfaces and ip rules alone.
func networkdConflict(s system.System) (warnings []string, err error) {
	conf, err := facts.NetworkdConf(s)
	if err != nil {
		return nil, err
	}
	for _, key := range []string{"ManageForeignRoutingPolicyRules", "ManageForeignRoutes"} {
		last := facts.IniLine{Value: "yes"}
		for _, l := range conf {
			if l.Section == "Network" && l.Key == key {
				last = l
			}
		}
		if !facts.IniTrue(last.Value) {
			continue
		}
		fix := "SegAP's settings for it are missing (" + NetworkdConf + "). So " + startSegap
		if last.Path != "" {
			fix = "remove the line " + key + " from the file " + last.Path + ", then run: " + restartBoth
		}
		return nil, &ConflictError{Program: "systemd-networkd as it is set up now, because it deletes SegAP's routing rules", Fix: fix}
	}
	if state, _ := readTrim(s, confState); strings.HasPrefix(state, "without ") {
		now, err := invocation(s)
		if err != nil {
			return nil, err
		}
		if state == "without "+now {
			return nil, &ConflictError{Program: "systemd-networkd, because it hasn't read SegAP's settings yet", Fix: "run: " + restartBoth}
		}
	}

	files, err := facts.NetFiles(s)
	if err != nil {
		return nil, err
	}
	for _, d := range ownSamples {
		for _, f := range files {
			if f.Path == facts.BoardsLastFile || !f.Fits(d) {
				continue
			}
			if !f.Unmanaged {
				return nil, networkdHas(s, d.Names[0], f.Path)
			}
			break
		}
	}
	links, err := networkdLinks(s)
	if err != nil {
		return nil, err
	}
	var names []string
	for n := range links {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		// One that was made a moment ago is pending until networkd has looked at it.
		if st := links[n]; !networkdRuns(st) || st == "pending" || st == "initialized" {
			continue
		}
		switch {
		case ownDev(n):
			return nil, networkdHas(s, n, "")
		case n == render.TsMainIface:
			warnings = append(warnings, "systemd-networkd runs "+n+", the interface of Tailscale, and can take its address away: a file in /etc/systemd/network "+
				"fits every interface. Name only your own network cards under [Match] there, then run: sudo networkctl reload && sudo systemctl restart tailscaled")
		}
	}
	return warnings, nil
}

// networkdHas is the error for an interface of SegAP's that networkd runs, or would, because of file ("": not known).
func networkdHas(s system.System, dev, file string) error {
	e := &ConflictError{Program: "systemd-networkd as it is set up now, because it runs SegAP's own interfaces (" + dev + ")"}
	text, _ := s.ReadFile(NetworkFile)
	switch {
	case string(text) != ownText:
		e.Fix = "SegAP's settings for it are missing (" + NetworkFile + "). So " + startSegap
	case file == "":
		e.Fix = "make it read its files again: sudo networkctl reload"
	default:
		e.Fix = "the file " + file + " fits them and comes before SegAP's " + strings.TrimPrefix(NetworkFile, networkDir+"/") +
			". Name only your own network cards under [Match] there, then run: sudo networkctl reload"
	}
	return e
}
