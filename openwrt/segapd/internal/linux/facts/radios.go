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
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/regdb"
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
	Bands       map[string][]apChan // band -> the channels it has
	HT40        map[string]bool     // band -> its driver has 40 MHz channels
	VHT80       bool                // and 80 MHz ones, on 5 GHz
}

// apChan is a channel of a radio.
type apChan struct {
	number int
	freq   uint32 // MHz
	ok     bool   // an access point may start there now
}

var (
	freqRe     = regexp.MustCompile(`^\* ([0-9]{4})(?:\.[0-9]+)? MHz \[([0-9]{1,3})\](.*)$`)
	channelsRe = regexp.MustCompile(`#channels <= ([0-9]{1,3})`)
	limitRe    = regexp.MustCompile(`^Maximum associated stations in AP mode: ([0-9]{1,5})$`)
)

// apChannel reads one frequency: its band ("" for one SegAP has no use for: 6 GHz, 60 GHz, HaLow) and whether an access
// point may start there now. Not where the country switches the channel off or lets only others go first (no IR; older
// kernels say passive scan and no IBSS), and not where radar has priority: that would mean minutes of silence.
func apChannel(line string) (band string, ch apChan) {
	m := freqRe.FindStringSubmatch(line)
	if m == nil {
		return "", ch
	}
	mhz, _ := strconv.Atoi(m[1])
	if band = bandOf(mhz); band == "" {
		return "", ch
	}
	ch.freq, ch.ok = uint32(mhz), true
	ch.number, _ = strconv.Atoi(m[2])
	flags := strings.ToLower(m[3])
	for _, no := range []string{"disabled", "no ir", "passive", "no ibss", "radar"} {
		ch.ok = ch.ok && !strings.Contains(flags, no)
	}
	return band, ch
}

// bandOf is the band of a channel's middle ("": neither 2.4 nor 5 GHz, or channel 14, which is for 802.11b only).
func bandOf(mhz int) string {
	switch {
	case mhz >= 2412 && mhz <= 2472:
		return "2g"
	case mhz >= 5170 && mhz <= 5895:
		return "5g"
	}
	return ""
}

// parsePhys reads `iw phy`.
func parsePhys(out string) []phyInfo {
	var list []phyInfo
	section := ""
	ht40, vht := false, false // of the band that is being read: what it can do comes before its channels
	for _, line := range strings.Split(out, "\n") {
		text := strings.TrimSpace(line)
		if name, ok := strings.CutPrefix(line, "Wiphy "); ok {
			list = append(list, phyInfo{Index: -1, Name: strings.TrimSpace(name), Bands: map[string][]apChan{}, HT40: map[string]bool{}})
			section = ""
			continue
		}
		if len(list) == 0 || text == "" {
			continue
		}
		p := &list[len(list)-1]
		if !strings.HasPrefix(line, "\t\t") { // one tab: a new section
			section, ht40, vht = text, false, false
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
			ht40 = ht40 || text == "HT20/HT40"
			vht = vht || strings.HasPrefix(text, "VHT Capabilities")
			band, ch := apChannel(text)
			if band == "" {
				continue
			}
			p.HT40[band] = p.HT40[band] || ht40
			p.VHT80 = p.VHT80 || band == "5g" && vht // 80 MHz is what every 802.11ac radio has
			if !slices.ContainsFunc(p.Bands[band], func(c apChan) bool { return c.number == ch.number }) {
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
	Chan  int    // 0: none, or not on 2.4 or 5 GHz
}

var devChanRe = regexp.MustCompile(`^([0-9]{1,3}) \(([0-9]{4}) MHz\)`)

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
		case "channel":
			if m := devChanRe.FindStringSubmatch(v); m != nil {
				if mhz, _ := strconv.Atoi(m[2]); bandOf(mhz) != "" {
					d.Chan, _ = strconv.Atoi(m[1])
				}
			}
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
func Radios(s system.System) ([]platform.Radio, error) { return RadiosIn(s, "") }

// RadiosIn are the radios with the channels they will have once country cc is set ("": those of the one in force). A
// change of the country has to be planned before it is made: without one, a radio has no 5 GHz channel at all.
func RadiosIn(s system.System, cc string) ([]platform.Radio, error) {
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
	law, err := rulesFor(s, phys, cc)
	if err != nil {
		return nil, err
	}
	radios := make([]platform.Radio, 0, len(phys))
	for i := range phys {
		radios = append(radios, newRadio(s, &phys[i], devs, law))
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
				for i := range radios {
					if radios[i].Phy == p.Name && d.Chan > 0 {
						radios[i].Channel = d.Chan
					}
				}
			}
		}
	}
	profiles, known := wifiProfiles(s)
	markInUse(radios, ssids, profiles, known)
	markUnits(s, radios)
	return radios, nil
}

// rulesFor are the rules for the widths. For another country than the one in force they also decide which channels an
// access point may use. (98 is the kernel's mix of the country set with an access point's: it takes no other until that
// connection ends, so what is in force counts.)
func rulesFor(s system.System, phys []phyInfo, cc string) (regdb.Rules, error) {
	out, _ := s.Query("iw", "reg", "get") // without an answer no wide channel is offered
	now, law := regdb.InForce(out)
	if cc == "" || cc == now || now == "98" {
		return law, nil
	}
	law, err := regdb.Country(s, cc)
	if err != nil {
		return law, err
	}
	for i := range phys {
		for _, list := range phys[i].Bands {
			for k := range list {
				list[k].ok = law.AP(list[k].freq)
			}
		}
	}
	return law, nil
}

// widths are the ones every channel of the band allows that can be used and has a place in a wide one: which channel it
// will be isn't known here, and hostapd doesn't start with a width that is refused.
func (p *phyInfo) widths(band string, law regdb.Rules) []int {
	out := []int{20}
	for _, w := range []int{40, 80} {
		if w == 40 && !p.HT40[band] || w == 80 && (band != "5g" || !p.VHT80) {
			break
		}
		wide := false
		for _, c := range p.Bands[band] {
			if !c.ok || c.number > 161 { // 165 and up stand alone
				continue
			}
			if wide = law.Width(c.freq) >= uint32(w); !wide {
				break
			}
		}
		if !wide {
			break
		}
		out = append(out, w)
	}
	return out
}

func linkBase(s system.System, p string) string {
	t, err := s.Readlink(p)
	if err != nil {
		return ""
	}
	return path.Base(t)
}

func newRadio(s system.System, p *phyInfo, devs []wifiDev, law regdb.Rules) platform.Radio {
	dir := sysPhys + "/" + p.Name
	r := platform.Radio{
		Phy: p.Name, Driver: linkBase(s, dir+"/device/driver"), Bus: bus(s, dir),
		Bands: map[string][]int{}, HwBands: []string{}, Ap: p.Ap, ApVlan: p.ApVlan, ClientLimit: p.ClientLimit, TwoChannels: p.TwoChannels,
	}
	if d := ownDev(devs, p.Index); d != nil {
		r.Netdev = d.Name
	}
	for _, b := range []string{"2g", "5g"} {
		list, ok := p.Bands[b]
		if !ok {
			continue
		}
		r.HwBands = append(r.HwBands, b)
		var ch []int
		for _, c := range list {
			if c.ok {
				ch = append(ch, c.number)
			}
		}
		if p.Ap && len(ch) > 0 { // no band rather than an empty one: it can't be used now
			sort.Ints(ch)
			r.Bands[b] = ch
			if r.Widths == nil {
				r.Widths = map[string][]int{}
			}
			r.Widths[b] = p.widths(b, law)
		}
	}
	if r.ClientLimit == 0 {
		r.ClientLimit = reportedLimit[r.Driver]
	}
	if r.Ap {
		r.Weak = weakDrivers[r.Driver]
	}
	r.PermMAC = permMAC(s, dir, r.Netdev)
	return r
}

// reportedLimit is how many devices an access point takes with drivers that don't tell iw. Only for the warning: the
// first one is in the driver's source, the others are what people report.
var reportedLimit = map[string]int{"ath9k_htc": 8, "brcmfmac": 7, "rt2800usb": 30}

// weakDrivers make bad access points. rtl8192cu: measured on a Pi, also with hostapd alone (PI-DESIGN.md 17.8); mt7921u: what
// people report. (What SegAP does about a bad start: platform.StartsBadly.)
var weakDrivers = map[string]string{
	"rtl8192cu": "often starts badly as an access point: devices connect, but get no data. Another USB Wi-Fi adapter is better",
	"mt7921u":   "is reported to crash as an access point",
}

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
