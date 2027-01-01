package facts

import (
	"encoding/json"
	"path"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// What systemd-networkd's files say, on a device whose network it runs in place of NetworkManager (Armbian, with netplan
// as the author of the files). It has no command that tells which file an interface that isn't there yet would get, so
// the files are read here by its own rules: systemd.network(5), systemd.syntax(7).

// BoardsLastFile is the file SegAP keeps for HaLow boards it doesn't use (host.SystemdOn).
const BoardsLastFile = "/etc/systemd/network/05-segap-halow.network"

// NetworkdDirs are networkd's folders: a file in an earlier one hides those of the same name in the later ones.
var NetworkdDirs = []string{"/etc/systemd/", "/run/systemd/", "/usr/local/lib/systemd/", "/usr/lib/systemd/"}

// IniLine is "Key=Value" in a [Section] of the file at Path.
type IniLine struct{ Path, Section, Key, Value string }

// parseIni reads a file as systemd does: comments, sections, lines that go on after a backslash.
func parseIni(file, text string) []IniLine {
	var out []IniLine
	section, before := "", ""
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" && before == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if l, more := strings.CutSuffix(line, `\`); more {
			before += l + " "
			continue
		}
		line, before = strings.TrimSpace(before+line), ""
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = line[1 : len(line)-1]
			continue
		}
		if k, v, ok := strings.Cut(line, "="); ok {
			out = append(out, IniLine{file, section, strings.TrimSpace(k), strings.TrimSpace(v)})
		}
	}
	return out
}

// inOrder are the files in sub ("network", "networkd.conf.d") that end in suffix, in the order networkd reads them: by
// name, whatever folder they are in.
func inOrder(s system.System, sub, suffix string) ([]string, error) {
	paths := map[string]string{}
	var names []string
	for _, dir := range NetworkdDirs {
		list, err := s.ListDir(dir + sub)
		if err != nil {
			return nil, err
		}
		for _, n := range list {
			if strings.HasSuffix(n, suffix) && paths[n] == "" {
				paths[n] = dir + sub + "/" + n
				names = append(names, n)
			}
		}
	}
	sort.Strings(names)
	out := make([]string, 0, len(names))
	for _, n := range names {
		out = append(out, paths[n])
	}
	return out, nil
}

// OnlyMatch is what NetFiles reads of a file of networkd's: which interfaces it is for, and whether networkd leaves them alone.
// The rest can have secrets in it, and some files only root and networkd can read (netplan's).
func OnlyMatch(file, text string) string {
	var b strings.Builder
	for _, l := range parseIni(file, text) {
		if l.Section == "Match" || l.Section == "Link" && l.Key == "Unmanaged" {
			b.WriteString("[" + l.Section + "]\n" + l.Key + "=" + l.Value + "\n")
		}
	}
	return b.String()
}

func readInis(s system.System, paths []string) ([]IniLine, error) {
	var out []IniLine
	for _, p := range paths {
		data, err := s.ReadFile(p)
		if system.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		out = append(out, parseIni(p, string(data))...)
	}
	return out, nil
}

// NetworkdConf is networkd's own configuration (networkd.conf, then networkd.conf.d): of two lines with the same key the
// later one counts. What a running networkd has read may be older.
func NetworkdConf(s system.System) ([]IniLine, error) {
	var paths []string
	for _, dir := range NetworkdDirs {
		if p := dir + "networkd.conf"; system.Exists(s, p) {
			paths = append(paths, p)
			break
		}
	}
	more, err := inOrder(s, "networkd.conf.d", ".conf")
	if err != nil {
		return nil, err
	}
	return readInis(s, append(paths, more...))
}

// NetFile is a .network file with its drop-ins, as far as SegAP needs it.
type NetFile struct {
	Name, Path string
	Unmanaged  bool
	match      []IniLine // the [Match] section
}

// NetFiles are networkd's files. An interface gets the first one that fits.
func NetFiles(s system.System) ([]NetFile, error) {
	paths, err := inOrder(s, "network", ".network")
	if err != nil {
		return nil, err
	}
	var out []NetFile
	for _, p := range paths {
		f := NetFile{Name: path.Base(p), Path: p}
		more, err := inOrder(s, "network/"+f.Name+".d", ".conf")
		if err != nil {
			return nil, err
		}
		lines, err := readInis(s, append([]string{p}, more...))
		if err != nil {
			return nil, err
		}
		for _, l := range lines {
			switch {
			case l.Section == "Match" && l.Value == "": // it takes back what was said before
				f.match = slices.DeleteFunc(f.match, func(m IniLine) bool { return m.Key == l.Key })
			case l.Section == "Match":
				f.match = append(f.match, l)
			case l.Section == "Link" && l.Key == "Unmanaged":
				f.Unmanaged = IniTrue(l.Value)
			}
		}
		out = append(out, f)
	}
	return out, nil
}

// IniTrue reads a yes or no.
func IniTrue(v string) bool {
	switch strings.ToLower(v) {
	case "1", "yes", "y", "true", "t", "on":
		return true
	}
	return false
}

// NetDev is an interface as a [Match] section sees it.
type NetDev struct {
	Names []string // its name and the alternative ones
	MAC   string   // "": one that no file names (SegAP's own are made up)
	Type  string   // ether | wlan | bridge
	Kind  string   // bridge | veth; "" for one with hardware
	Wlan  string   // ap | ap-vlan; "": not known
	// Props are udev's properties. nil: not known, and what depends on them counts as fitting.
	Props map[string]string
}

// Fits: networkd would run d with this file, if no earlier one fits. Where that can't be told it says yes.
func (f NetFile) Fits(d NetDev) bool {
	if len(f.match) == 0 {
		return false // networkd ignores such a file
	}
	lists := map[string][]string{}
	for _, m := range f.match {
		v, not := strings.CutPrefix(m.Value, "!")
		words := strings.Fields(strings.ReplaceAll(v, `"`, ""))
		if m.Key == "Property" { // all must hold; for the others one is enough
			for _, w := range words {
				k, want, _ := strings.Cut(w, "=")
				if d.Props == nil {
					continue
				}
				is, there := d.Props[k]
				if (there && fnmatch(want, is)) == not {
					return false
				}
			}
			continue
		}
		for _, w := range words {
			if not {
				w = "!" + w
			}
			lists[m.Key] = append(lists[m.Key], w)
		}
	}
	prop := func(key string) []string {
		if d.Props == nil {
			return nil
		}
		return []string{d.Props[key]}
	}
	for key, list := range lists {
		var is []string
		switch key {
		case "Name":
			is = d.Names
		case "Type":
			is = []string{d.Type}
		case "Kind":
			is = []string{d.Kind}
		case "MACAddress", "PermanentMACAddress":
			is = []string{strings.ToLower(d.MAC)}
			for i := range list {
				list[i] = strings.ToLower(strings.ReplaceAll(list[i], "-", ":"))
			}
		case "WLANInterfaceType":
			if d.Wlan != "" {
				is = []string{d.Wlan}
			}
		case "Path":
			is = prop("ID_PATH")
		case "Driver":
			is = prop("ID_NET_DRIVER")
		}
		if is != nil && !anyOf(list, is) {
			return false
		}
	}
	return true
}

// anyOf is networkd's rule for a list of patterns: none with "!" may fit, and one of the others must, if there are any.
func anyOf(list, is []string) bool {
	positive, hit := false, false
	for _, pat := range list {
		pat, not := strings.CutPrefix(pat, "!")
		for _, v := range is {
			if ok := fnmatch(pat, v); ok && not {
				return false
			} else if ok {
				hit = true
			}
		}
		positive = positive || !not
	}
	return hit || !positive
}

func fnmatch(pat, v string) bool {
	// path.Match knows [^a] for fnmatch's [!a], and keeps * within a folder.
	ok, err := path.Match(strings.ReplaceAll(strings.ReplaceAll(pat, "[!", "[^"), "/", "\x01"), strings.ReplaceAll(v, "/", "\x01"))
	return ok && err == nil
}

// Specific: the file is meant for one interface or one kind of adapter, not for whatever is plugged in ("e*").
func (f NetFile) Specific() bool {
	names, wild := 0, false
	for _, m := range f.match {
		switch m.Key {
		case "MACAddress", "PermanentMACAddress", "Path", "Property", "Driver":
			return true
		case "Name":
			names++
			wild = wild || strings.HasPrefix(m.Value, "!") || strings.ContainsAny(m.Value, "*?[")
		}
	}
	return names > 0 && !wild
}

// UdevProps are udev's properties of a network interface.
func UdevProps(s system.System, netdev string) (map[string]string, error) {
	out, err := s.Query("udevadm", "info", "-q", "property", "-p", "/sys/class/net/"+netdev)
	if err != nil {
		return nil, err
	}
	props := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		if k, v, ok := strings.Cut(strings.TrimRight(line, "\r"), "="); ok {
			props[k] = v
		}
	}
	return props, nil
}

// networkdRan: systemd-networkd has looked at the interfaces since the device started. Cheap, for what is asked every
// second; where NetworkManager runs the network the folder is empty.
func networkdRan(s system.System) bool {
	names, _ := s.ListDir("/run/systemd/netif/links")
	return len(names) > 0
}

// networkdFile is the .network file an interface is run with ("": none, or networkd doesn't answer).
func networkdFile(s system.System, netdev string) string {
	out, err := s.Query("timeout", "10", "networkctl", "--no-pager", "--json=short", "status", netdev)
	var link struct{ NetworkFile string }
	if err != nil || json.Unmarshal([]byte(out), &link) != nil {
		return ""
	}
	return link.NetworkFile
}

// networkdStray is foreignBoard's exception for systemd-networkd: the board has its default route only because a file for
// every network card fits it as well (netplan's "e*" on Armbian), or because of SegAP's own file that puts boards last,
// and the device has another way out. Then it isn't the device's own connection.
func networkdStray(s system.System, links []Link, netdev string) bool {
	if !networkdRan(s) {
		return false
	}
	otherWay := false
	for _, l := range links {
		otherWay = otherWay || (l.Name != netdev && !l.Board && (l.Default || (l.Kind == KindEthernet && l.Bus != "" && l.Carrier)))
	}
	if !otherWay {
		return false
	}
	file := networkdFile(s, netdev)
	if file == "" || file == BoardsLastFile {
		return file != ""
	}
	files, err := NetFiles(s)
	if err != nil {
		return false
	}
	for _, f := range files {
		if f.Path == file {
			return !f.Specific()
		}
	}
	return false
}

// ---------------------------------------------------------------- radios

// supplicantUnits are the units that connect one Wi-Fi interface without NetworkManager; what follows is its name.
var supplicantUnits = []string{"wpa_supplicant@", "wpa_supplicant-nl80211@", "netplan-wpa-"}

// RadioUnits are the interfaces that a unit of these connects now, or will at the next boot, with that unit. The files
// of these units hold passwords and are not read.
func RadioUnits(s system.System) (map[string]string, error) {
	out := map[string]string{}
	add := func(unit string) {
		name, ok := strings.CutSuffix(unit, ".service")
		for _, p := range supplicantUnits {
			if dev, is := strings.CutPrefix(name, p); ok && is && dev != "" {
				out[unescapeUnit(dev)] = unit
			}
		}
	}
	for _, dir := range []string{"/etc/systemd/system/multi-user.target.wants", "/run/systemd/system/systemd-networkd.service.wants"} {
		names, err := s.ListDir(dir)
		if err != nil {
			return nil, err
		}
		for _, n := range names {
			add(n)
		}
	}
	argv := []string{"systemctl", "list-units", "--state=active,activating,reloading", "--no-legend", "--plain", "--full", "--no-pager"}
	for _, p := range supplicantUnits {
		argv = append(argv, p+"*.service")
	}
	text, err := s.Query(argv...)
	if err != nil {
		return nil, err
	}
	for _, line := range strings.Split(text, "\n") {
		if f := strings.Fields(line); len(f) > 0 {
			add(f[0])
		}
	}
	return out, nil
}

// unescapeUnit turns systemd's \x2d in a unit's name back into the letter.
func unescapeUnit(v string) string {
	var b strings.Builder
	for i := 0; i < len(v); i++ {
		if strings.HasPrefix(v[i:], `\x`) && i+4 <= len(v) {
			if n, err := strconv.ParseUint(v[i+2:i+4], 16, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
				continue
			}
		}
		b.WriteByte(v[i])
	}
	return b.String()
}

// unknownUnits is Radio.InUse of a built-in radio when systemd doesn't answer, as unknownUse.
const unknownUnits = "unknown: systemctl doesn't answer"

// markUnits is markInUse for a device without NetworkManager: a radio is the device's own when one of RadioUnits is for
// its interface, connected or not.
func markUnits(s system.System, radios []platform.Radio) {
	if len(radios) == 0 || !networkdRan(s) {
		return
	}
	units, err := RadioUnits(s)
	for i := range radios {
		r := &radios[i]
		switch {
		case r.InUse != "" || r.Netdev == "":
		case err == nil:
			r.InUse = units[r.Netdev]
		case r.BuiltIn():
			r.InUse = unknownUnits
		}
	}
}
