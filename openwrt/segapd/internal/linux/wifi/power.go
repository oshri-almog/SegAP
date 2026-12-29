package wifi

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
)

// checkPower proves that the access point doesn't send stronger than its country allows. The kernel sees to that by the
// country in force, which isn't always the one that was set: an access point of the neighbourhood that announces another
// one changes it. What a driver says is taken as it is; the country's list missing, nothing can be compared.
func (m *Manager) checkPower(a *ap, channel int) error {
	law, err := host.CountryRules(m.Sys, a.conf.country)
	if err != nil {
		return nil
	}
	most := float64(law.Power(freqOf(channel))) / 100
	have := m.powerOf(a.ifname)
	if most == 0 || have <= most+0.5 {
		return nil
	}
	m.Logf("%s sends with %.0f dBm, but %s allows %.0f: setting it down", a.ifname, have, a.conf.country, most)
	if err := m.Sys.Exec("iw", "dev", a.ifname, "set", "txpower", "limit", strconv.Itoa(int(100*most))); err != nil {
		return fmt.Errorf("the radio sends with %.0f dBm, the Wi-Fi country %s allows %.0f, and it can't be set down: %w", have, a.conf.country, most, err)
	}
	if have = m.powerOf(a.ifname); have > most+0.5 {
		return fmt.Errorf("the radio sends with %.0f dBm, although the Wi-Fi country %s allows only %.0f", have, a.conf.country, most)
	}
	return nil
}

// powerOf is the transmit power in dBm (0: the driver doesn't say).
func (m *Manager) powerOf(ifname string) float64 {
	out, err := m.Sys.Query("iw", "dev", ifname, "info")
	if err != nil {
		return 0
	}
	for _, l := range strings.Split(out, "\n") {
		if v, ok := strings.CutPrefix(strings.TrimSpace(l), "txpower "); ok {
			n, _ := strconv.ParseFloat(strings.TrimSuffix(v, " dBm"), 64)
			return n
		}
	}
	return 0
}

// freqOf is the middle of a 20 MHz channel in MHz.
func freqOf(channel int) uint32 {
	switch {
	case channel < 1:
		return 0
	case channel <= 13:
		return uint32(2407 + 5*channel)
	}
	return uint32(5000 + 5*channel)
}
