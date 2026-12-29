package facts

import (
	"errors"
	"path"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const sysPhys = "/sys/class/ieee80211"

// phyInfo is a radio in `iw phy`.
type phyInfo struct {
	Index       int // -1: not said
	Name        string
	Ap, ApVlan  bool
	ClientLimit int
	TwoChannels bool
	Bands       map[string][]int // band -> channels an access point may use now (empty: it has the band, but none)
}

var (
	freqRe     = regexp.MustCompile(`^\* ([0-9]{4})(?:\.[0-9]+)? MHz \[([0-9]{1,3})\](.*)$`)
	channelsRe = regexp.MustCompile(`#channels <= ([0-9]{1,3})`)
	limitRe    = regexp.MustCompile(`^Maximum associated stations in AP mode: ([0-9]{1,5})$`)
)

// apChannel reads one frequency: its band ("" for one SegAP has no use for: 6 GHz, 60 GHz, HaLow) and whether an access
// point may start there now. Not where the country switches the channel off or lets only others go first (no IR; older
// kernels say passive scan and no IBSS), and not where radar has priority: that would mean minutes of silence.
func apChannel(line string) (band string, channel int, ok bool) {
	m := freqRe.FindStringSubmatch(line)
	if m == nil {
		return "", 0, false
	}
	mhz, _ := strconv.Atoi(m[1])
	channel, _ = strconv.Atoi(m[2])
	switch {
	case mhz >= 2412 && mhz <= 2472:
		band = "2g"
	case mhz >= 5170 && mhz <= 5895:
		band = "5g"
	default: // also channel 14: 802.11b only
		return "", 0, false
	}
	flags := strings.ToLower(m[3])
	for _, no := range []string{"disabled", "no ir", "passive", "no ibss", "radar"} {
		if strings.Contains(flags, no) {
			return band, channel, false
		}
	}
	return band, channel, true
}

// parsePhys reads `iw phy`.
func parsePhys(out string) []phyInfo {
	var list []phyInfo
	section := ""
	for _, line := range strings.Split(out, "\n") {
		text := strings.TrimSpace(line)
		if name, ok := strings.CutPrefix(line, "Wiphy "); ok {
			list = append(list, phyInfo{Index: -1, Name: strings.TrimSpace(name), Bands: map[string][]int{}})
			section = ""
			continue
		}
		if len(list) == 0 || text == "" {
			continue
		}
		p := &list[len(list)-1]
		if !strings.HasPrefix(line, "\t\t") { // one tab: a new section
			section = text
			if v, ok := strings.CutPrefix(text, "wiphy index: "); ok {
				if n, err := strconv.Atoi(v); err == nil && n >= 0 {
					p.Index = n
				}
			}
			if m := limitRe.FindStringSubmatch(text); m != nil {
				p.ClientLimit, _ = strconv.Atoi(m[1])
			}
			continue
		}
		switch {
		case section == "Supported interface modes:" || strings.HasPrefix(section, "software interface modes"):
			switch text {
			case "* AP":
				p.Ap = true
			case "* AP/VLAN":
				p.ApVlan = true
			}
		case strings.HasPrefix(section, "valid interface combinations"):
			if m := channelsRe.FindStringSubmatch(text); m != nil {
				n, _ := strconv.Atoi(m[1])
				p.TwoChannels = p.TwoChannels || n >= 2
			}
		case strings.HasPrefix(section, "Band "):
			band, ch, ok := apChannel(text)
			if band == "" {
				continue
			}
			if p.Bands[band] == nil {
				p.Bands[band] = []int{}
			}
			if ok && !slices.Contains(p.Bands[band], ch) {
				p.Bands[band] = append(p.Bands[band], ch)
			}
		}
	}
	return list
}

// wifiDev is an interface in `iw dev`.
type wifiDev struct {
	Phy   int
	Name  string
	Index int
	Type  string
	SSID  string // of a client: the network it is connected to
}

// parseDevs reads `iw dev`.
func parseDevs(out string) []wifiDev {
	var list []wifiDev
	phy, in := -1, false
	for _, line := range strings.Split(out, "\n") {
		text := strings.TrimSpace(line)
		if v, ok := strings.CutPrefix(line, "phy#"); ok {
			phy, in = -1, false
			if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && n >= 0 {
				phy = n
			}
			continue
		}
		if strings.HasPrefix(line, "\t") && !strings.HasPrefix(line, "\t\t") { // an interface, or one without a name
			name, ok := strings.CutPrefix(text, "Interface ")
			if in = ok && phy >= 0 && name != ""; in {
				list = append(list, wifiDev{Phy: phy, Name: name})
			}
			continue
		}
		if !in || strings.HasPrefix(line, "\t\t\t") {
			continue
		}
		d := &list[len(list)-1]
		switch k, v, _ := strings.Cut(text, " "); k {
		case "ifindex":
			d.Index, _ = strconv.Atoi(v)
		case "type":
			d.Type = v
		case "ssid":
			d.SSID = v
		}
	}
	return list
}

// ownDev is the radio's own interface (wlan1), whatever other programs and SegAP added to it: the first one made.
func ownDev(devs []wifiDev, phy int) *wifiDev {
	var best *wifiDev
	for i := range devs {
		d := &devs[i]
		if d.Phy != phy || segapName(d.Name) || d.Type == "AP/VLAN" || d.Type == "monitor" || d.Type == "P2P-device" {
			continue
		}
		if best == nil || d.Index < best.Index {
			best = d
		}
	}
	return best
}

// unescapeSSID turns iw's \xNN (also a backslash's own) back into letters where that gives a readable name.
func unescapeSSID(v string) string {
	var b strings.Builder
	for i := 0; i < len(v); i++ {
		if v[i] == '\\' && i+3 < len(v) && v[i+1] == 'x' {
			if n, err := strconv.ParseUint(v[i+2:i+4], 16, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
				continue
			}
		}
		b.WriteByte(v[i])
	}
	out := b.String()
	if !utf8.ValidString(out) || strings.ContainsFunc(out, unicode.IsControl) {
		return v
	}
	return out
}

// Radios are the device's Wi-Fi radios, also those SegAP doesn't use: the built-in ones first, then by MAC, so that the
// order stays when the names swap. A radio whose interface was deleted has an empty Netdev.
func Radios(s system.System) ([]platform.Radio, error) {
	names, err := s.ListDir(sysPhys)
	if err != nil {
		return nil, err
	}
	if len(names) == 0 {
		return nil, nil // none: iw fails without the kernel's Wi-Fi part
	}
	out, err := s.Query("iw", "phy")
	if err != nil {
		return nil, err
	}
	phys := parsePhys(out)
	if len(phys) == 0 {
		return nil, errors.New("iw phy: no radio in its output")
	}
	if out, err = s.Query("iw", "dev"); err != nil {
		return nil, err
	}
	devs := parseDevs(out)
	radios := make([]platform.Radio, 0, len(phys))
	for i := range phys {
		radios = append(radios, newRadio(s, &phys[i], devs))
	}
	sort.SliceStable(radios, func(i, j int) bool {
		if a, b := radios[i].BuiltIn(), radios[j].BuiltIn(); a != b {
			return a
		}
		return radios[i].PermMAC < radios[j].PermMAC
	})
	ssids := map[string]string{} // by phy: a connection can be on another interface than the radio's own
	for _, p := range phys {
		for _, d := range devs {
			if d.Phy == p.Index && d.Type == "managed" && d.SSID != "" {
				ssids[p.Name] = unescapeSSID(d.SSID)
			}
		}
	}
	profiles, known := wifiProfiles(s)
	markInUse(radios, ssids, profiles, known)
	return radios, nil
}

func linkBase(s system.System, p string) string {
	t, err := s.Readlink(p)
	if err != nil {
		return ""
	}
	return path.Base(t)
}

func newRadio(s system.System, p *phyInfo, devs []wifiDev) platform.Radio {
	dir := sysPhys + "/" + p.Name
	r := platform.Radio{
		Phy: p.Name, Driver: linkBase(s, dir+"/device/driver"), Bus: bus(s, dir),
		Bands: map[string][]int{}, HwBands: []string{}, Ap: p.Ap, ApVlan: p.ApVlan, ClientLimit: p.ClientLimit, TwoChannels: p.TwoChannels,
	}
	if d := ownDev(devs, p.Index); d != nil {
		r.Netdev = d.Name
	}
	for _, b := range []string{"2g", "5g"} {
		ch, ok := p.Bands[b]
		if !ok {
			continue
		}
		r.HwBands = append(r.HwBands, b)
		if p.Ap && len(ch) > 0 { // no band rather than an empty one: it can't be used now
			sort.Ints(ch)
			r.Bands[b] = ch
		}
	}
	if r.ClientLimit == 0 {
		r.ClientLimit = reportedLimit[r.Driver]
	}
	r.PermMAC = permMAC(s, dir, r.Netdev)
	return r
}

// reportedLimit is how many devices an access point takes with drivers that don't tell iw. Only for the warning: the
// first one is in the driver's source, the others are what people report.
var reportedLimit = map[string]int{"ath9k_htc": 8, "brcmfmac": 7, "rt2800usb": 30}

// bus is what the radio's chip is on.
func bus(s system.System, dir string) string {
	if b := linkBase(s, dir+"/device/subsystem"); b != "" {
		return b
	}
	t, _ := s.Readlink(dir) // ../../devices/platform/soc/3f980000.usb/usb1/1-1/1-1:1.0/ieee80211/phy1
	switch {
	case strings.Contains(t, "/usb"): // first: a Pi 4's USB is on PCI
		return "usb"
	case strings.Contains(t, "/mmc"):
		return "sdio"
	case strings.Contains(t, "/pci"):
		return "pci"
	}
	return ""
}

// permMAC is the radio's permanent MAC: the kernel's (of the radio, not of an interface, whose MAC NetworkManager or a
// user can change), else what ethtool says ("" if nobody knows).
func permMAC(s system.System, dir, netdev string) string {
	text := readTrim(s, dir+"/macaddress")
	if m, ok := config.NormalizeMAC(text); ok && m != "00:00:00:00:00:00" {
		return m
	}
	if netdev == "" {
		return ""
	}
	out, err := s.Query("ethtool", "-P", netdev) // "Permanent address: 02:00:00:00:00:01"
	if err != nil {
		return ""
	}
	_, text, _ = strings.Cut(out, "address:")
	if m, ok := config.NormalizeMAC(text); ok && m != "00:00:00:00:00:00" {
		return m
	}
	return ""
}

// RenderRadios are the radios as the status and the management server show them, one entry per band an access point can
// use now.
func RenderRadios(radios []platform.Radio) []render.Radio {
	out := []render.Radio{}
	for _, r := range radios {
		name := r.Netdev
		if name == "" {
			name = r.Phy
		}
		for _, b := range r.HwBands {
			if len(r.Bands[b]) == 0 {
				continue
			}
			x := render.Radio{Name: name, Band: b, Phy: r.Phy, Channel: "auto"}
			if r.InUse != "" {
				x.Ifaces = []render.WifiIface{{Section: name, Mode: "sta", Ifname: r.Netdev, Network: r.InUse}}
			}
			out = append(out, x)
		}
	}
	return out
}
