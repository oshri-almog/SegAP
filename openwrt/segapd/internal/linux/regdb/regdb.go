// Package regdb knows which Wi-Fi channels a country allows, from the kernel's own list and from the rules in force. It is
// a package of its own because facts, host and wifi need it, and host needs facts.
package regdb

import (
	"encoding/binary"
	"errors"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// File is the kernel's own list of what each country allows (package wireless-regdb, format 20: net/wireless/reg.c, struct
// fwdb_*). It is read to know, before the country changes, whether the device's Wi-Fi connection may stay on its
// channel: `iw reg set` has no "what if", and the kernel drops the connection a minute later.
const File = "/lib/firmware/regulatory.db"

// band is a frequency range a country allows, in kHz.
type band struct {
	from, to, width uint32
	auto            bool   // AUTO-BW: a channel may reach into the neighbouring ranges
	noAP            bool   // no access point may start there by itself: radar has priority, or others have to go first
	power           uint32 // the most an antenna may send, in 1/100 dBm (0: not known)
}

// Rules are what a country allows (frequencies and widths in MHz).
type Rules struct{ bands []band }

// Country is what cc allows, whatever country is in force now.
func Country(s system.System, cc string) (Rules, error) {
	bands, err := countryBands(s, cc)
	if err == nil && len(bands) == 0 {
		err = errors.New("Wi-Fi country " + cc + " is not known")
	}
	return Rules{bands}, err
}

var ruleRe = regexp.MustCompile(`^\((\d+) - (\d+) @ (\d+)\),(.*)$`)

// InForce reads the whole device's rules in `iw reg get` (what follows them are the radios' own), and their country.
func InForce(out string) (cc string, r Rules) {
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if rest, ok := strings.CutPrefix(line, "country "); ok {
			if cc != "" {
				break
			}
			cc, _, _ = strings.Cut(rest, ":")
		}
		m := ruleRe.FindStringSubmatch(line)
		if m == nil || cc == "" {
			continue
		}
		var n [3]uint32
		for i := range n {
			v, _ := strconv.ParseUint(m[i+1], 10, 21) // in kHz it still has room; a larger one is nonsense
			n[i] = uint32(v) * 1000
		}
		has := func(flag string) bool { return strings.Contains(m[4], flag) }
		r.bands = append(r.bands, band{from: n[0], to: n[1], width: n[2], auto: has("AUTO-BW"),
			noAP: has("DFS") || has("PASSIVE-SCAN") || has("NO-IR") || has("NO-IBSS")})
	}
	return cc, r
}

// AP reports whether an access point may start on the 20 MHz channel around freq.
func (r Rules) AP(freq uint32) bool {
	for _, b := range r.bands {
		if b.holds(freq) && !b.noAP && b.width >= 20000 {
			return true
		}
	}
	return false
}

// Width is the widest channel that the 20 MHz channel around freq may be a part of, as far as its own range goes (0: it
// isn't allowed at all). The other parts have to be allowed too.
func (r Rules) Width(freq uint32) uint32 { return maxWidth(r.bands, freq) / 1000 }

// Power is the most an access point may send on the 20 MHz channel around freq, in 1/100 dBm (0: not known, or it isn't
// allowed there). Only the rules from Country know it.
func (r Rules) Power(freq uint32) uint32 {
	for _, b := range r.bands {
		if b.holds(freq) {
			return b.power
		}
	}
	return 0
}

// holds: the 20 MHz channel around freq (MHz) lies in the range.
func (b band) holds(freq uint32) bool {
	return freq >= 10 && (freq-10)*1000 >= b.from && (freq+10)*1000 <= b.to
}

var errRegdb = errors.New("the list of the countries' Wi-Fi channels (" + File + ", package wireless-regdb) can't be read")

// countryBands reads cc's ranges; none: the list doesn't know cc.
func countryBands(s system.System, cc string) ([]band, error) {
	data, err := s.ReadFile(File)
	if err != nil {
		return nil, errRegdb
	}
	return parseRegdb(data, cc)
}

func parseRegdb(d []byte, cc string) ([]band, error) {
	be := binary.BigEndian
	// at is the n bytes at off, nil beyond the end.
	at := func(off, n int) []byte {
		if off < 0 || off+n > len(d) {
			return nil
		}
		return d[off : off+n]
	}
	if h := at(0, 8); h == nil || string(h[:4]) != "RGDB" || be.Uint32(h[4:]) != 20 {
		return nil, errRegdb
	}
	for off := 8; ; off += 4 {
		c := at(off, 4)
		if c == nil {
			return nil, errRegdb
		}
		ptr := int(be.Uint16(c[2:])) * 4
		if ptr == 0 {
			return nil, nil // the end of the countries
		}
		if string(c[:2]) != cc {
			continue
		}
		coll := at(ptr, 4) // len, number of rules, DFS region
		if coll == nil {
			return nil, errRegdb
		}
		list := at(ptr+(int(coll[0])+1)/2*2, int(coll[1])*2)
		if list == nil {
			return nil, errRegdb
		}
		var out []band
		for i := 0; i < len(list); i += 2 {
			r := at(int(be.Uint16(list[i:]))*4, 16) // len, flags, power, start, end, width
			if r == nil {
				return nil, errRegdb
			}
			out = append(out, band{from: be.Uint32(r[4:]), to: be.Uint32(r[8:]), width: be.Uint32(r[12:]), power: uint32(be.Uint16(r[2:])),
				auto: r[1]&16 != 0, noAP: r[1]&(4|8) != 0}) // DFS, no IR
		}
		sort.Slice(out, func(i, j int) bool { return out[i].from < out[j].from })
		return out, nil
	}
}

// Connection reports whether a connection of width MHz around center MHz may go on, by the kernel's rules: each of its 20 MHz channels
// lies in one range, and that range takes the width (AUTO-BW: together with those that touch it).
func (r Rules) Connection(center, width uint32) bool {
	if width < 20 {
		width = 20
	}
	for f := center - width/2 + 10; f < center+width/2; f += 20 {
		if maxWidth(r.bands, f) < width*1000 {
			return false
		}
	}
	return true
}

// maxWidth is the widest channel (kHz) the ranges allow that has the 20 MHz channel around freq (MHz) in it.
func maxWidth(bands []band, freq uint32) uint32 {
	var most uint32
	for i, b := range bands {
		if !b.holds(freq) {
			continue
		}
		w := b.width
		if b.auto {
			lo, hi := i, i
			for lo > 0 && bands[lo-1].to == bands[lo].from {
				lo--
			}
			for hi < len(bands)-1 && bands[hi].to == bands[hi+1].from {
				hi++
			}
			w = bands[hi].to - bands[lo].from
		}
		most = max(most, w)
	}
	return most
}
