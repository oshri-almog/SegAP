package host

import (
	"encoding/binary"
	"errors"
	"sort"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The kernel's own list of what each country allows (package wireless-regdb, format 20: net/wireless/reg.c, struct
// fwdb_*). It is read to know, before the country changes, whether the device's Wi-Fi connection may stay on its
// channel: `iw reg set` has no "what if", and the kernel drops the connection a minute later.
const regdbFile = "/lib/firmware/regulatory.db"

// band is a frequency range a country allows, in kHz.
type band struct {
	from, to, width uint32
	auto            bool // AUTO-BW: a channel may reach into the neighbouring ranges
}

var errRegdb = errors.New("the list of the countries' Wi-Fi channels (" + regdbFile + ", package wireless-regdb) can't be read")

// countryBands reads cc's ranges; none: the list doesn't know cc.
func countryBands(s system.System, cc string) ([]band, error) {
	data, err := s.ReadFile(regdbFile)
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
			out = append(out, band{from: be.Uint32(r[4:]), to: be.Uint32(r[8:]), width: be.Uint32(r[12:]), auto: r[1]&16 != 0})
		}
		sort.Slice(out, func(i, j int) bool { return out[i].from < out[j].from })
		return out, nil
	}
}

// allowed: a connection of width MHz around center MHz may go on, by the kernel's rules: each of its 20 MHz channels
// lies in one range, and that range takes the width (AUTO-BW: together with those that touch it).
func allowed(bands []band, center, width uint32) bool {
	if width < 20 {
		width = 20
	}
	for f := center - width/2 + 10; f < center+width/2; f += 20 {
		ok := false
		for i, b := range bands {
			if (f-10)*1000 < b.from || (f+10)*1000 > b.to {
				continue
			}
			max := b.width
			if b.auto {
				lo, hi := i, i
				for lo > 0 && bands[lo-1].to == bands[lo].from {
					lo--
				}
				for hi < len(bands)-1 && bands[hi].to == bands[hi+1].from {
					hi++
				}
				max = bands[hi].to - bands[lo].from
			}
			ok = ok || max >= width*1000
		}
		if !ok {
			return false
		}
	}
	return true
}
