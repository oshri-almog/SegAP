package compile

import (
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

var bandName = map[string]string{"2g": "2.4 GHz", "5g": "5 GHz"}

// The ways an access point keeps networks apart (render.OsRadio.Mode).
const (
	ModeVlan   = "vlan"   // a VLAN interface per network, made by hostapd
	ModeSingle = "single" // one network, in its bridge
)

// modeFor is how radio r carries this many networks, or why it can't. The only place that decides it.
func modeFor(r platform.Radio, networks int) (mode, why string) {
	switch {
	case r.ApVlan:
		return ModeVlan, ""
	case networks <= 1:
		return ModeSingle, ""
	case r.Bus == "usb":
		return "", "This USB Wi-Fi adapter can run one network, as its driver has no AP/VLAN. Use another adapter for more, or switch the others off."
	}
	return "", "The built-in Wi-Fi can run one network. Use a USB Wi-Fi adapter for more, or switch the others off."
}

// choice is which radio runs which band, and why a wanted band has none.
type choice struct {
	radio map[string]platform.Radio
	why   map[string]string
}

// choose picks the radios: the ones platform.json names, else USB adapters with AP/VLAN that the device doesn't use
// itself. The built-in chip is used only when it is named. One radio runs one band.
func choose(c *config.Config, o Options) choice {
	ch := choice{radio: map[string]platform.Radio{}, why: map[string]string{}}
	var bands []string // wanted, 2.4 GHz first
	for _, b := range []string{"2g", "5g"} {
		if has(c.EffectiveBands(), b) {
			bands = append(bands, b)
		}
	}
	named := map[string]platform.Radio{}
	taken := map[string]bool{}
	var open []string // bands without a named radio
	for _, b := range bands {
		mac, ok := config.NormalizeMAC(o.Platform.Radios[b])
		if !ok {
			open = append(open, b)
			continue
		}
		r, found := radioByMAC(o.Radios, mac)
		switch {
		case !found, r.Netdev == "":
			ch.why[b] = fmt.Sprintf("The Wi-Fi radio chosen for %s (%s) isn't there: SegAP's %s network is not set up until it is", bandName[b], mac, bandName[b])
		case len(r.Bands[b]) == 0:
			ch.why[b] = fmt.Sprintf("The Wi-Fi radio chosen for %s (%s) can't run an access point on %s here: SegAP's %s network is not set up", bandName[b], mac, bandName[b], bandName[b])
		default:
			named[b], taken[mac] = r, true
		}
	}
	first := prefer(o, taken)
	if a, b := named["2g"], named["5g"]; a.PermMAC != "" && a.PermMAC == b.PermMAC {
		if o.runs(a, other(first)) {
			first = other(first)
		}
		ch.radio[first] = a
		ch.why[other(first)] = oneRadio(o, first, taken)
		return ch
	}
	for b, r := range named {
		ch.radio[b] = r
	}
	var free []platform.Radio
	for _, r := range o.Radios {
		// (One without a network interface of its own was taken apart by somebody.)
		// One that runs SegAP's access point can't have a connection of the device's own, whatever profiles are saved.
		unused := r.InUse == "" || r.Channel == 0 && (o.runs(r, "2g") || o.runs(r, "5g"))
		if r.Bus == "usb" && r.ApVlan && unused && r.Netdev != "" && !taken[macOf(r)] {
			free = append(free, r)
		}
	}
	// The same radio every time, whatever order the kernel found them in; a weak one last; one that knows fewer bands first,
	// so that the other is left for the band only it has.
	sort.SliceStable(free, func(i, j int) bool {
		if a, b := free[i].Weak != "", free[j].Weak != ""; a != b {
			return b
		}
		if a, b := bandsOf(free[i]), bandsOf(free[j]); a != b {
			return a < b
		}
		return macOf(free[i]) < macOf(free[j])
	})
	if len(open) == 2 {
		best := -1 // how many of the pair aren't weak, then how many stay as they run
		for _, a := range free {
			for _, b := range free {
				if macOf(a) == macOf(b) || len(a.Bands["2g"]) == 0 || len(b.Bands["5g"]) == 0 {
					continue
				}
				stay := 0
				if o.runs(a, "2g") {
					stay++
				}
				if o.runs(b, "5g") {
					stay++
				}
				for _, r := range []platform.Radio{a, b} {
					if r.Weak == "" {
						stay += 3
					}
				}
				if stay > best {
					ch.radio["2g"], ch.radio["5g"], best = a, b, stay
				}
			}
		}
		if best >= 0 {
			return ch
		}
		if r, ok := o.pick(free, other(first)); ok && o.runs(r, other(first)) {
			first = other(first)
		}
		for _, band := range []string{first, other(first)} {
			r, ok := o.pick(free, band)
			if !ok {
				continue
			}
			ch.radio[band] = r
			if len(r.Bands[other(band)]) > 0 {
				ch.why[other(band)] = oneRadio(o, band, map[string]bool{macOf(r): true})
			} else {
				ch.why[other(band)] = noRadio(other(band), free)
			}
			return ch
		}
	}
	for _, b := range open {
		if r, ok := o.pick(free, b); ok {
			ch.radio[b] = r
		} else {
			ch.why[b] = noRadio(b, free)
		}
	}
	return ch
}

// runs: r carries SegAP's access point on band now.
func (o Options) runs(r platform.Radio, band string) bool {
	return o.Running[band] != "" && o.Running[band] == macOf(r)
}

// pick is the radio of free for band: the one that runs it, else the first that can. A weak one that runs gives way to a
// better one: that costs one restart, when the better one is plugged in.
func (o Options) pick(free []platform.Radio, band string) (platform.Radio, bool) {
	best := -1
	for i, r := range free {
		if len(r.Bands[band]) > 0 && (best < 0 || o.runs(r, band) && (r.Weak == "" || free[best].Weak != "")) {
			best = i
		}
	}
	if best < 0 {
		return platform.Radio{}, false
	}
	return free[best], true
}

func noRadio(band string, free []platform.Radio) string {
	if len(free) > 0 {
		return fmt.Sprintf("The USB Wi-Fi adapter has no %s that may be used here: SegAP's %s network is not set up", bandName[band], bandName[band])
	}
	return fmt.Sprintf("There is no Wi-Fi radio for SegAP on %s: connect a USB Wi-Fi adapter with AP/VLAN support, or choose a radio on the Wi-Fi page. SegAP's %s network is not set up",
		bandName[band], bandName[band])
}

// prefer is the band one radio runs when both are wanted: 2.4 GHz, which every device knows. But next to the device's
// own Wi-Fi on 2.4 GHz an access point there disturbs it until it drops: then 5 GHz.
func prefer(o Options, ours map[string]bool) string {
	if ownBand(o, ours) == "2g" {
		return "5g"
	}
	return "2g"
}

// ownChannels are the channels of the device's own Wi-Fi connections beside SegAP. ours are the radios SegAP takes: a
// connection on one of them ends.
func ownChannels(o Options, ours map[string]bool) []int {
	var out []int
	for _, r := range o.Radios {
		if r.Channel > 0 && !ours[macOf(r)] {
			out = append(out, r.Channel)
		}
	}
	return out
}

// ownBand is their band, 2.4 GHz if there is one on it: that is the one that can be disturbed. A radio that only knows
// 2.4 GHz says it also while it isn't connected. "": there is no connection, or its band isn't known.
func ownBand(o Options, ours map[string]bool) string {
	band := ""
	for _, r := range o.Radios {
		switch {
		case ours[macOf(r)] || r.InUse == "" && r.Channel == 0:
		case r.Channel > 14:
			band = "5g"
		case r.Channel > 0, len(r.Bands["5g"]) == 0:
			return "2g"
		}
	}
	return band
}

func oneRadio(o Options, band string, ours map[string]bool) string {
	s := fmt.Sprintf("SegAP has one Wi-Fi radio, and that runs one band at a time: it runs %s, not %s", bandName[band], bandName[other(band)])
	if band == "5g" {
		if ownBand(o, ours) == "2g" {
			s += ", because the " + config.DeviceWord + "'s own Wi-Fi is on 2.4 GHz and would be disturbed"
		}
		s += ". Devices that know only 2.4 GHz can't join; a second USB Wi-Fi adapter runs both"
	}
	return s
}

func other(band string) string {
	if band == "2g" {
		return "5g"
	}
	return "2g"
}

func bandsOf(r platform.Radio) int {
	n := 0
	for _, ch := range r.Bands {
		if len(ch) > 0 {
			n++
		}
	}
	return n
}

func macOf(r platform.Radio) string {
	if m, ok := config.NormalizeMAC(r.PermMAC); ok {
		return m
	}
	return r.PermMAC
}

func radioByMAC(list []platform.Radio, mac string) (platform.Radio, bool) {
	for _, r := range list {
		if macOf(r) == mac {
			return r, true
		}
	}
	return platform.Radio{}, false
}

// adaptRadios gives the renderer the radios SegAP uses, one per band. Their settings are SegAP's alone: channel "auto",
// and as the width "as the radio is" the widest one. (The renderer keeps the family of a radio's mode: VHT on 5 GHz here
// only carries the width; what the radio can do is settled in settingsOf.)
func adaptRadios(c *config.Config, si *render.SysInfo, o Options) {
	ch := choose(c, o)
	si.Radios = nil
	for _, b := range []string{"2g", "5g"} {
		r, ok := ch.radio[b]
		if !ok {
			continue
		}
		mode := "HT20"
		if b == "5g" {
			mode = fmt.Sprintf("VHT%d", widest(r, b))
		}
		si.Radios = append(si.Radios, render.Radio{Name: r.Netdev, Band: b, Phy: r.Phy, Channel: "auto", Htmode: mode})
	}
}

func hasWidth(r platform.Radio, band string, w int) bool { return w == 20 || hasInt(r.Widths[band], w) }

func widest(r platform.Radio, band string) int {
	for _, w := range []int{80, 40} {
		if hasWidth(r, band, w) {
			return w
		}
	}
	return 20
}

// radioWarnings puts the reason in place of the renderer's "has no radio", and adds what the choice means.
func (k *compiler) radioWarnings(ch choice) {
	for _, b := range []string{"2g", "5g"} {
		why := ch.why[b]
		if why == "" || len(k.p.Groups) == 0 {
			continue
		}
		plain := "This " + config.DeviceWord + " has no " + bandName[b] + " radio: SegAP's " + bandName[b] + " network is not set up"
		done := false
		for i, w := range k.p.Warnings {
			if w == plain {
				k.p.Warnings[i], done = why, true
			}
		}
		if !done {
			k.warn("%s", why)
		}
	}
}

// checkInUse: a radio the device uses itself is lost to it while SegAP runs.
func (k *compiler) checkInUse(r platform.Radio) {
	if r.InUse == "" {
		return
	}
	others, only := false, false
	for _, z := range k.si.Zones {
		if z.Name != wanZone {
			continue
		}
		for _, d := range z.Devices {
			if d == r.Netdev {
				only = true
			} else {
				others = true
			}
		}
	}
	if only && !others {
		k.problem("platform.radios", "The %s's own Wi-Fi (%s) is its only way to the internet, so SegAP can't use that radio. Use a USB Wi-Fi adapter, or connect the %s with a cable first",
			config.DeviceWord, oneLine(r.InUse), config.DeviceWord)
		return
	}
	k.warn("The %s's own Wi-Fi (%s) is off while SegAP runs, as SegAP uses its radio", config.DeviceWord, oneLine(r.InUse))
}

// ---------------------------------------------------------------- channel and width

// tuning is what a radio is set to.
type tuning struct {
	channel, width int
	wide           bool // 802.11ac: 80 MHz is possible
	power          int  // the limit in dBm (0: none)
}

// settingsOf reads the renderer's radio options.
func (k *compiler) settingsOf(b render.BandAP, r platform.Radio) tuning {
	t := tuning{width: 20, wide: b.Band == "5g" && hasWidth(r, b.Band, 80)}
	channel := "auto"
	for _, o := range k.p.RadioOpts {
		if o.Radio != b.Radio {
			continue
		}
		switch o.Option {
		case "channel":
			channel = o.Value
		case "htmode":
			w, err := strconv.Atoi(strings.TrimLeft(o.Value, "VHTE"))
			if err != nil || w != 20 && w != 40 && w != 80 {
				k.problem("", "SegAP on this %s doesn't know the Wi-Fi mode %q", config.DeviceWord, o.Value)
				continue
			}
			t.width = w
		case "txpower":
			if o.Value != "" {
				var err error
				if t.power, err = strconv.Atoi(o.Value); err != nil {
					k.problem("", "SegAP on this %s doesn't know the transmit power %q", config.DeviceWord, o.Value)
				}
			}
		default:
			k.problem("", "SegAP on this %s doesn't know the Wi-Fi option %s", config.DeviceWord, o.Option)
		}
	}
	allowed := r.Bands[b.Band]
	wanted := t.width
	for !hasWidth(r, b.Band, t.width) {
		t.width /= 2
	}
	byRadio := t.width
	if channel == "auto" {
		t.channel = k.autoChannel(b.Band, allowed, t.width)
	} else {
		t.channel, _ = strconv.Atoi(channel)
		if !hasInt(allowed, t.channel) {
			path := "channel"
			if b.Band == "5g" {
				path = "channel5"
			}
			k.problem(path, "Channel %s can't be used on this radio with the Wi-Fi country %s. It can use %s, or automatic", channel, k.o.Platform.Country, usable(b.Band, allowed))
		}
	}
	for t.width > 20 && !fits(b.Band, t.channel, t.width, allowed) {
		t.width /= 2
	}
	if t.width < wanted && (b.Band == "2g" || k.c.Width5 != nil) { // asked for, not only the default
		why := "the radio, its driver or the Wi-Fi country doesn't allow more"
		if byRadio > t.width {
			why = fmt.Sprintf("the channels beside %d may not be used", t.channel)
		}
		k.warn("%s runs %d MHz wide, not %d: %s", bandName[b.Band], t.width, wanted, why)
	}
	return t
}

// apartFromOwn is apart for the nearest of the device's own connections on the band.
func (k *compiler) apartFromOwn(band string, c int) int {
	best := -1
	for _, own := range k.own {
		if d := apart(band, c, own); (own <= 14) == (band == "2g") && (best < 0 || d < best) {
			best = d
		}
	}
	return max(best, 0)
}

// apart is how far channel c is from the device's own Wi-Fi: 5 channels don't overlap (2.4 GHz), nor does another
// 80 MHz block (5 GHz).
func apart(band string, c, own int) int {
	if band == "5g" {
		if block80(c) != block80(own) {
			return 1
		}
		return 0
	}
	return min(max(c-own, own-c), 5)
}

func usable(band string, allowed []int) string {
	var out []string
	for _, c := range allowed {
		if band == "2g" || hasInt(config.Channels5, c) {
			out = append(out, strconv.Itoa(c))
		}
	}
	if len(out) == 0 {
		return "none"
	}
	return strings.Join(out, ", ")
}

// autoChannel picks a channel for "auto": the caller's (Options.Auto), else without a scan one that doesn't overlap the
// device's own Wi-Fi.
func (k *compiler) autoChannel(band string, allowed []int, width int) int {
	if a := k.o.Auto[band]; hasInt(allowed, a) {
		return a
	}
	list := []int{1, 6, 11}
	if band == "5g" {
		list = config.Channels5 // none of them is a radar channel
	}
	best, bestScore := 0, -1
	for _, c := range list {
		if !hasInt(allowed, c) {
			continue
		}
		score := 0
		if fits(band, c, width, allowed) {
			score = 1
		}
		score += 2 * k.apartFromOwn(band, c)
		if score > bestScore {
			best, bestScore = c, score
		}
	}
	if best == 0 && len(allowed) > 0 {
		best = allowed[0]
	}
	if best == 0 {
		k.problem("", "No %s channel may be used with the Wi-Fi country %s", bandName[band], k.o.Platform.Country)
	}
	return best
}

// second is the other half of a 40 MHz channel, relative to the first: +1 above, -1 below, 0 none.
func second(band string, ch int, allowed []int) int {
	if band == "5g" {
		// The pairs are fixed: 36+40, 44+48, 149+153, 157+161.
		n := 0
		switch {
		case ch >= 36 && ch <= 144:
			n = (ch - 36) / 4
		case ch >= 149 && ch <= 161:
			n = (ch - 149) / 4
		default:
			return 0
		}
		s := 1 - 2*(n%2)
		if hasInt(allowed, ch+4*s) {
			return s
		}
		return 0
	}
	switch {
	case ch <= 7 && hasInt(allowed, ch+4):
		return 1
	case ch >= 5 && hasInt(allowed, ch-4):
		return -1
	}
	return 0
}

// block80 is the middle of the 80 MHz block channel ch is in (0: none).
func block80(ch int) int {
	switch {
	case ch >= 36 && ch <= 144:
		return 42 + (ch-36)/16*16
	case ch >= 149 && ch <= 161:
		return 155
	}
	return 0
}

// fits: every part of the wide channel may be used.
func fits(band string, ch, width int, allowed []int) bool {
	switch width {
	case 20:
		return hasInt(allowed, ch)
	case 40:
		return second(band, ch, allowed) != 0
	}
	mid := block80(ch)
	if band != "5g" || mid == 0 {
		return false
	}
	for _, c := range []int{mid - 6, mid - 2, mid + 2, mid + 6} {
		if !hasInt(allowed, c) {
			return false
		}
	}
	return true
}

func hasInt(list []int, v int) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}
