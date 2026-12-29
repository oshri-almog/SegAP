package facts

import (
	"runtime"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// cleanText makes text of a file fit for the web page and the management server's database: the device tree ends its
// texts with a NUL, which PostgreSQL refuses.
func cleanText(v string) string {
	v, _, _ = strings.Cut(v, "\x00")
	v = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, strings.ToValidUTF8(v, ""))
	return strings.TrimSpace(v)
}

func readText(s system.System, path string) string {
	data, err := s.ReadFile(path)
	if err != nil {
		return ""
	}
	return cleanText(strings.TrimSpace(string(data)))
}

// Hostname is the device's name.
func Hostname(s system.System) string { return readText(s, "/proc/sys/kernel/hostname") }

// Device is the device as the management server shows it.
func Device(s system.System) mgmt.Device {
	d := mgmt.Device{Name: Hostname(s), Model: model(s), OS: osName(s), Arch: arch(s), MAC: DeviceMAC(s)}
	if d.Name == "" {
		d.Name = d.Model
	}
	return d
}

func model(s system.System) string {
	// The device tree of a Raspberry Pi, else a PC's or virtual machine's product name.
	for _, p := range []string{"/proc/device-tree/model", "/sys/firmware/devicetree/base/model", "/sys/class/dmi/id/product_name"} {
		if m := readText(s, p); m != "" {
			return m
		}
	}
	return "Linux"
}

// osName is the system's name for people from /etc/os-release.
func osName(s system.System) string {
	data, err := s.ReadFile("/etc/os-release")
	if err != nil {
		return ""
	}
	v := map[string]string{}
	for _, line := range strings.Split(string(data), "\n") {
		k, val, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok || strings.HasPrefix(k, "#") {
			continue
		}
		if q, err := strconv.Unquote(val); err == nil && strings.HasPrefix(val, `"`) {
			val = q
		}
		v[k] = cleanText(strings.Trim(val, `"'`))
	}
	if v["PRETTY_NAME"] != "" {
		return v["PRETTY_NAME"]
	}
	return strings.TrimSpace(v["NAME"] + " " + v["VERSION_ID"])
}

// arch is the package architecture (uname -m would name the kernel's, which can be another one).
func arch(s system.System) string {
	if out, err := s.Query("dpkg", "--print-architecture"); err == nil {
		if a := cleanText(out); a != "" {
			return a
		}
	}
	return runtime.GOARCH
}

// onboardUsbLan are the Ethernet ports of a Raspberry Pi 3B and 3B+, which are on the board's own USB.
var onboardUsbLan = []string{"0424:ec00", "0424:7800"}

// DeviceMAC is the MAC that names the device ("" if none is known yet). Its last digits are in the names of the device's
// Tailscale machines, so it is taken from what doesn't change: the Ethernet port on the board, else the built-in Wi-Fi.
// Only a device with neither is named by what is plugged into its USB, and not right after its start: the driver of the
// built-in Wi-Fi may still be loading, and the agent keeps the first answer that isn't empty. Never a HaLow board, and
// nothing goes by a name like eth0: a USB cable adapter and a board swap theirs between boots.
func DeviceMAC(s system.System) string {
	links, err := Links(s)
	if err != nil {
		return ""
	}
	var onboard, given, wifi, usbLan, usbWifi []string
	for _, l := range links {
		if l.MAC == "" || l.Board || l.Bus == "" {
			continue
		}
		if localMAC(l.MAC) { // a phone's on USB is random; a board's or a virtual machine's stays, unless the kernel made it up
			if l.Kind == KindEthernet && l.Bus != "usb" && readTrim(s, "/sys/class/net/"+l.Name+"/addr_assign_type") == "0" {
				given = append(given, l.MAC)
			}
			continue
		}
		switch {
		case l.Kind == KindEthernet && (l.Bus != "usb" || slices.Contains(onboardUsbLan, l.UsbID)):
			onboard = append(onboard, l.MAC)
		case l.Kind == KindEthernet:
			usbLan = append(usbLan, l.MAC)
		}
	}
	names, _ := s.ListDir(sysPhys)
	for _, phy := range names {
		dir := sysPhys + "/" + phy
		m := permMAC(s, dir, "")
		switch {
		case m == "":
		case bus(s, dir) == "usb":
			usbWifi = append(usbWifi, m)
		default:
			wifi = append(wifi, m)
		}
	}
	lists := [][]string{onboard, given, wifi}
	if !justStarted(s) {
		lists = append(lists, usbLan, usbWifi)
	}
	for _, list := range lists {
		if len(list) > 0 {
			return slices.Min(list)
		}
	}
	return ""
}

// justStarted: the device runs for less than two minutes.
func justStarted(s system.System) bool {
	up, _, _ := strings.Cut(readTrim(s, "/proc/uptime"), " ")
	sec, err := strconv.ParseFloat(up, 64)
	return err == nil && sec < 120
}

// localMAC: a locally administered address, made up by software.
func localMAC(mac string) bool {
	b, err := strconv.ParseUint(mac[:2], 16, 8)
	return err != nil || b&2 != 0
}

// SystemCountry is the Wi-Fi country already set on the device ("" if none): what it starts with, else what is in force.
func SystemCountry(s system.System) string {
	if cc := strings.ToUpper(readTrim(s, "/sys/module/cfg80211/parameters/ieee80211_regdom")); validCountry(cc) {
		return cc
	}
	out, err := s.Query("iw", "reg", "get")
	if err != nil {
		return ""
	}
	return parseReg(out)
}

func validCountry(cc string) bool {
	return len(cc) == 2 && strings.Trim(cc, "ABCDEFGHIJKLMNOPQRSTUVWXYZ") == ""
}

// parseReg reads the global country of `iw reg get` ("" for 00, the world's). What follows are the radios' own rules.
func parseReg(out string) string {
	for _, line := range strings.Split(out, "\n") {
		if v, ok := strings.CutPrefix(strings.TrimSpace(line), "country "); ok {
			cc, _, _ := strings.Cut(v, ":")
			if validCountry(cc) {
				return cc
			}
			return ""
		}
	}
	return ""
}

// Countries are the two-letter codes, sorted: the system's list, else the one built in.
func Countries(s system.System) []string {
	data, err := s.ReadFile("/usr/share/zoneinfo/iso3166.tab")
	if err == nil {
		if list := parseCountries(string(data)); len(list) >= 200 { // a broken file would hide someone's country
			return list
		}
	}
	return strings.Fields(countryCodes)
}

func parseCountries(text string) []string {
	var out []string
	for _, line := range strings.Split(text, "\n") {
		if cc, _, ok := strings.Cut(line, "\t"); ok && validCountry(cc) {
			out = append(out, cc)
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// countryCodes is ISO 3166-1 of 2024.
const countryCodes = `AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG
GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ
LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR
NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ
TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`

// Warnings are what the web page says about the device's radios and USB: in plain words, with what to do. radios are
// Radios' answer if known, st the settings they are chosen by.
func Warnings(s system.System, st platform.Settings, troubles []UsbTrouble, radios []platform.Radio, known bool) []string {
	var out []string
	for _, t := range troubles {
		out = append(out, t.Text)
	}
	if known {
		out = append(out, radioWarnings(st, radios)...)
	}
	return append(out, boardWarnings(s)...)
}

var bandName = map[string]string{"2g": "2.4 GHz", "5g": "5 GHz"}

func radioWarnings(st platform.Settings, radios []platform.Radio) []string {
	var out []string
	usable, macs := false, map[string]bool{}
	for _, r := range radios {
		macs[r.PermMAC] = true
		name := r.Netdev
		if name == "" {
			name = r.Phy
		}
		if !r.Ap {
			out = append(out, "The Wi-Fi radio "+name+" ("+r.Driver+") can't be an access point: SegAP can't use it")
			continue
		}
		usable = usable || len(r.Bands) > 0
		for _, b := range r.HwBands {
			if len(r.Bands[b]) == 0 {
				out = append(out, "The Wi-Fi radio "+name+" has "+bandName[b]+", but the Wi-Fi country set now allows no access point there")
			}
		}
		if r.Driver == "mt7921u" {
			out = append(out, "The Wi-Fi adapter "+name+" ("+r.Driver+") is reported to crash as an access point")
		}
		if r.Bus == "usb" && r.ClientLimit > 0 && r.ClientLimit < 10 {
			out = append(out, "The Wi-Fi adapter "+name+" ("+r.Driver+") takes about "+strconv.Itoa(r.ClientLimit)+" devices at a time")
		}
	}
	if !usable {
		out = append(out, "No Wi-Fi radio that can be an access point was found: plug in a USB Wi-Fi adapter")
	}
	for _, b := range []string{"2g", "5g"} {
		if m, _ := config.NormalizeMAC(st.Radios[b]); m != "" && !macs[m] {
			out = append(out, "The Wi-Fi radio chosen for "+bandName[b]+" ("+m+") is not there: plug it in, or choose another one")
		}
	}
	return out
}

func boardWarnings(s system.System) []string {
	stray, _ := StrayBoards(s)
	var out []string
	for _, b := range stray {
		out = append(out, "The HaLow board on "+b.Netdev+" got this device's general network connection ("+b.Profile+
			"), which is meant for its network cable. Add the board on the page HaLow boards: SegAP then keeps it out of NetworkManager")
	}
	return out
}
