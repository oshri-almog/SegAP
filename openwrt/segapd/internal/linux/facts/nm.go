package facts

import (
	"path"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// profile is a saved NetworkManager connection. Its secrets are never asked for.
type profile struct {
	UUID    string
	ID      string // its name
	Type    string // 802-11-wireless, 802-3-ethernet
	Auto    bool   // NetworkManager connects it by itself
	Ifname  string // what binds it to an adapter: a name, a MAC, patterns
	MAC     string
	Match   []string // match.interface-name
	Driver  []string // match.driver
	Path    []string // match.path
	SSID    string
	Devices []string // the interfaces it is active on
}

// profileFields are read for each profile. nmcli leaves out those a profile's type doesn't have.
const profileFields = "connection.uuid,connection.id,connection.type,connection.autoconnect,connection.interface-name," +
	"802-11-wireless.ssid,802-11-wireless.mac-address,802-3-ethernet.mac-address," +
	"match.interface-name,match.driver,match.path,GENERAL.DEVICES"

// nmcli runs a reading nmcli command. ok is false when it can't say anything; none: there is no NetworkManager (not
// installed, or not running), which is an answer.
func nmcli(s system.System, args ...string) (out string, none, ok bool) {
	// Its states are translated otherwise; C alone would turn a network name's letters into question marks. It answers in
	// a moment, or NetworkManager hangs: the USB loop asks too, and must not stand still for a command's usual minute.
	out, err := s.Query(append([]string{"timeout", "10", "env", "LC_ALL=C.UTF-8", "nmcli", "-t", "-f"}, args...)...)
	if err == nil {
		return out, false, true
	}
	msg := err.Error()
	if strings.Contains(msg, "exit status 127") || strings.Contains(msg, "exit status 8:") {
		return "", true, true
	}
	return out, false, false
}

// splitTerse splits a line of nmcli's terse table: colons between the fields, a backslash before one inside a field.
func splitTerse(line string) []string {
	var out []string
	var b strings.Builder
	for i := 0; i < len(line); i++ {
		switch c := line[i]; {
		case c == '\\' && i+1 < len(line):
			i++
			b.WriteByte(line[i])
		case c == ':':
			out = append(out, b.String())
			b.Reset()
		default:
			b.WriteByte(c)
		}
	}
	return append(out, b.String())
}

func splitList(v string) []string {
	return strings.FieldsFunc(v, func(r rune) bool { return r == ',' || r == ' ' })
}

// parseProfiles reads `nmcli -t -f <fields> connection show <uuid>...`: a line per field, not escaped, and an empty line
// between two profiles.
func parseProfiles(out string) []profile {
	var list []profile
	for _, line := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(strings.TrimRight(line, "\r"), ":")
		if !ok {
			continue
		}
		if k == "connection.uuid" {
			list = append(list, profile{UUID: v})
			continue
		}
		if len(list) == 0 {
			continue
		}
		p := &list[len(list)-1]
		switch k {
		case "connection.id":
			p.ID = v
		case "connection.type":
			p.Type = v
		case "connection.autoconnect":
			p.Auto = v == "yes"
		case "connection.interface-name":
			p.Ifname = v
		case "802-11-wireless.ssid":
			p.SSID = v
		case "802-11-wireless.mac-address", "802-3-ethernet.mac-address":
			p.MAC, _ = config.NormalizeMAC(v)
		case "match.interface-name":
			p.Match = splitList(v)
		case "match.driver":
			p.Driver = splitList(v)
		case "match.path":
			p.Path = splitList(v)
		case "GENERAL.DEVICES":
			p.Devices = splitList(v)
		}
	}
	return list
}

// profilesByID reads the named profiles. One that was deleted in the meantime makes nmcli fail after the others.
func profilesByID(s system.System, uuids []string) (list []profile, ok bool) {
	if len(uuids) == 0 {
		return nil, true
	}
	out, _, ok := nmcli(s, append([]string{profileFields, "connection", "show"}, uuids...)...)
	list = parseProfiles(out)
	return list, ok || len(list) > 0
}

// wifiProfiles are the saved Wi-Fi connections; ok is false when NetworkManager doesn't answer.
func wifiProfiles(s system.System) (list []profile, ok bool) {
	out, none, ok := nmcli(s, "UUID,TYPE", "connection", "show")
	if none || !ok {
		return nil, ok
	}
	var uuids []string
	for _, line := range strings.Split(out, "\n") {
		if f := splitTerse(strings.TrimSpace(line)); len(f) == 2 && f[0] != "" && f[1] == "802-11-wireless" {
			uuids = append(uuids, f[0])
		}
	}
	return profilesByID(s, uuids)
}

// bound: the profile names an adapter.
func (p *profile) bound() bool {
	return p.Ifname != "" || p.MAC != "" || len(p.Match)+len(p.Driver)+len(p.Path) > 0
}

// matches reads one of NetworkManager's match lists: patterns of which one must fit, "!" for what must not, "&" for what
// must as well.
func matches(list []string, v string) bool {
	any, hit := false, false
	for _, pat := range list {
		must := strings.HasPrefix(pat, "&")
		pat = strings.TrimLeft(pat, "&|")
		pat, not := strings.CutPrefix(pat, "!")
		ok, err := path.Match(pat, v)
		ok = ok && err == nil
		switch {
		case not && ok, must && !not && !ok:
			return false
		case !not && !must:
			any, hit = true, hit || ok
		}
	}
	return hit || !any
}

// fits: the profile is bound to this radio. What match.path says is udev's name for a place on the board (ID_PATH), which
// is not read here: such a profile counts for the built-in radio, so that the user is asked rather than cut off.
func (p *profile) fits(r *platform.Radio) bool {
	return p.bound() && (p.Ifname == "" || p.Ifname == r.Netdev) && (p.MAC == "" || p.MAC == r.PermMAC) &&
		matches(p.Match, r.Netdev) && matches(p.Driver, r.Driver) && (len(p.Path) == 0 || r.BuiltIn())
}

func (p *profile) label() string {
	if p.SSID != "" {
		return p.SSID
	}
	if p.ID != "" {
		return p.ID
	}
	return p.UUID
}

// unknownUse is Radio.InUse of the built-in radio when NetworkManager doesn't answer: it may well be the device's own.
const unknownUse = "unknown: NetworkManager doesn't answer"

// markInUse fills Radio.InUse by the rule of design 6.4: a radio is the device's own when it is connected now (ssids: by
// phy), or when a saved profile that connects by itself is bound to it. A profile bound to nothing counts for the radio
// it is active on, else for the built-in one, or the only one there is: SegAP may be up at boot before NetworkManager has
// connected it. The default route plays no part.
func markInUse(radios []platform.Radio, ssids map[string]string, profiles []profile, known bool) {
	builtIn := -1
	for i := range radios {
		r := &radios[i]
		if builtIn < 0 && r.BuiltIn() {
			builtIn = i
		}
		r.InUse = ssids[r.Phy]
		for k := range profiles {
			if p := &profiles[k]; r.InUse == "" && r.Netdev != "" && has(p.Devices, r.Netdev) {
				r.InUse = p.label()
			}
		}
		for k := range profiles {
			if p := &profiles[k]; r.InUse == "" && p.Auto && p.fits(r) {
				r.InUse = p.label()
			}
		}
	}
	if builtIn < 0 && len(radios) == 1 {
		builtIn = 0
	}
	if builtIn < 0 {
		return
	}
	r := &radios[builtIn]
	for k := range profiles {
		if p := &profiles[k]; r.InUse == "" && p.Auto && !p.bound() && len(p.Devices) == 0 {
			r.InUse = p.label()
		}
	}
	if r.InUse == "" && !known {
		r.InUse = unknownUse
	}
}
