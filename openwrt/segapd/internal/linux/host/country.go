package host

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// sleep is replaced in tests.
var sleep = time.Sleep

var ccRe = regexp.MustCompile(`^[A-Z]{2}$`)

// Country is the Wi-Fi country in force ("00": none is set; "98": the kernel's mix of a set one and an access point's).
func Country(s system.System) (string, error) {
	out, err := s.Query("iw", "reg", "get")
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(out, "\n") {
		// The first block is the whole device's; a radio may have its own after it.
		if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "country "); ok && len(rest) >= 2 {
			return rest[:2], nil
		}
	}
	return "", fmt.Errorf("iw reg get: no country in its answer")
}

// SetCountry sets the Wi-Fi country of the whole device, if it isn't set already. It refuses one in which the device's
// own Wi-Fi connection can't stay on its channel. It lasts until the next reboot (SegAP sets it at each start): the
// system's own setting, in a file on the boot partition, is not touched. The caller keeps Country's answer (Routes has
// it) for RestoreCountry.
func SetCountry(s system.System, cc string) error {
	if !ccRe.MatchString(cc) {
		return fmt.Errorf("%q is not a country code", cc)
	}
	cur, err := Country(s)
	if err != nil {
		return err
	}
	if cur == cc {
		return nil
	}
	bands, err := countryBands(s, cc)
	if err != nil {
		return err
	}
	if len(bands) == 0 {
		return fmt.Errorf("Wi-Fi country %s is not known", cc)
	}
	devs, err := wifiDevs(s)
	if err != nil {
		return err
	}
	for _, d := range devs {
		if d.Center == 0 || ownDev(d.Name) {
			continue // no connection, or SegAP's: that starts again
		}
		if !allowed(bands, d.Center, d.Width) || (d.Center2 != 0 && !allowed(bands, d.Center2, d.Width)) {
			return fmt.Errorf("the %s's own Wi-Fi (%s) is on channel %d, %d MHz wide, which is not allowed in %s: the connection would be lost. "+
				"Change your Wi-Fi router's channel first, or choose the country you are in", config.DeviceWord, d.Name, d.Channel, d.Width, cc)
		}
	}
	if err := setCountry(s, cc); err != nil {
		return undo{func() error { return RestoreCountry(s, cur) }}.run(err)
	}
	return nil
}

// RestoreCountry puts back what Country said before a SetCountry, without its checks: the connections worked with it.
func RestoreCountry(s system.System, old string) error {
	if old == "" {
		return nil
	}
	cur, err := Country(s)
	if err == nil && cur == old {
		return nil
	}
	if old != "00" && !ccRe.MatchString(old) {
		// A mix with an access point's country, which can't be set. It came from the one the system has set.
		old = systemCountry(s)
	}
	if err == nil && cur == old {
		return nil
	}
	return setCountry(s, old)
}

// systemCountry is the one the system sets at boot (raspi-config puts it on the kernel's command line); "00": none.
func systemCountry(s system.System) string {
	if cc, err := readTrim(s, "/sys/module/cfg80211/parameters/ieee80211_regdom"); err == nil && ccRe.MatchString(cc) {
		return cc
	}
	return "00"
}

func setCountry(s system.System, cc string) error {
	if err := s.Exec("iw", "reg", "set", cc); err != nil {
		return err
	}
	// The kernel takes it over a moment later.
	cur := ""
	for i := 0; i < 20; i++ {
		var err error
		if cur, err = Country(s); err != nil {
			return err
		}
		if cur == cc || cur == "98" {
			return nil
		}
		sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("the Wi-Fi country stays %s: the system did not accept %s", cur, cc)
}

// wifiDev is a Wi-Fi interface as `iw dev` shows it. Channel to Center2 are 0 while it is on none.
type wifiDev struct {
	Name, Type                      string
	Channel, Center, Center2, Width uint32 // MHz, but Channel
}

var numRe = regexp.MustCompile(`[0-9]+`)

func wifiDevs(s system.System) ([]wifiDev, error) {
	out, err := s.Query("iw", "dev")
	if err != nil {
		return nil, err
	}
	var devs []wifiDev
	for _, line := range strings.Split(out, "\n") {
		k, v, _ := strings.Cut(strings.TrimSpace(line), " ")
		if k == "Interface" {
			devs = append(devs, wifiDev{Name: v})
			continue
		}
		if len(devs) == 0 || strings.HasPrefix(line, "\t\t\t") {
			continue
		}
		d := &devs[len(devs)-1]
		switch k {
		case "type":
			d.Type = v
		case "channel":
			// channel 36 (5180 MHz), width: 80 MHz, center1: 5210 MHz
			for i, part := range strings.Split(v, ",") {
				name, num, _ := strings.Cut(part, ":")
				if i == 0 {
					name, num = "", v
				}
				n64, _ := strconv.ParseUint(numRe.FindString(num), 10, 32)
				n := uint32(n64)
				switch strings.TrimSpace(name) {
				case "":
					d.Channel = n
				case "width":
					d.Width = n
				case "center1":
					d.Center = n
				case "center2":
					d.Center2 = n
				}
			}
			if d.Center == 0 {
				_, f, _ := strings.Cut(v, "(")
				n, _ := strconv.ParseUint(numRe.FindString(f), 10, 32)
				d.Center, d.Width = uint32(n), 20
			}
		}
	}
	return devs, nil
}
