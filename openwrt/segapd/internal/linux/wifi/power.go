package wifi

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/regdb"
)

// checkPower proves that the access point doesn't send stronger than its country allows. The kernel sees to that by the
// country in force, which isn't always the one that was set: when the device's own Wi-Fi connects again to a router that
// announces another one, that one counts, also while the access point runs. What a driver says is taken as it is; the country's list missing, nothing can be compared.
func (m *Manager) checkPower(a *ap, channel int) error {
	have := m.powerOf(a.ifname)
	if have == 0 {
		return nil
	}
	law, err := regdb.Country(m.Sys, a.conf.country)
	if err != nil {
		return nil
	}
	most := float64(law.Power(freqOf(channel))) / 100
	if most == 0 || have <= most+0.5 {
		return nil
	}
	m.Logf("%s sends with %.0f dBm, but %s allows %.0f: setting it down", a.ifname, have, a.conf.country, most)
	if err := m.limitPower(a, most); err != nil {
		return fmt.Errorf("the radio sends with %.0f dBm, the Wi-Fi country %s allows %.0f, and it can't be set down: %w", have, a.conf.country, most, err)
	}
	if have = m.powerOf(a.ifname); have > most+0.5 {
		return fmt.Errorf("the radio sends with %.0f dBm, although the Wi-Fi country %s allows only %.0f", have, a.conf.country, most)
	}
	return nil
}

// applyTxPower gives the running access point the limit it was given (0: only the country's).
func (m *Manager) applyTxPower(a *ap) error {
	if a.r.TxPower > 0 {
		return m.limitPower(a, float64(a.r.TxPower))
	}
	if err := m.Sys.Exec("iw", "dev", a.ifname, "set", "txpower", "auto"); err != nil {
		return err
	}
	if !a.radioPower && m.otherUse(a.phy, a.ifname) == "" {
		// The limit of a start can be one that "iw dev" set, and that it can't take back while the access point runs.
		a.radioPower = true
	}
	m.freePower(a)
	return m.checkPower(a, a.channel)
}

// limitPower sets the most the access point may send with, in dBm. With an adapter that has one channel for the whole
// radio, Linux 6.18 accepts a limit for one interface and does nothing with it while the access point runs, neither down
// nor up. Then the whole radio gets it, if it is SegAP's alone.
func (m *Manager) limitPower(a *ap, dBm float64) error {
	limit := strconv.Itoa(int(100 * dBm)) // in mBm
	if err := m.Sys.Exec("iw", "dev", a.ifname, "set", "txpower", "limit", limit); err != nil {
		return err
	}
	have := m.powerOf(a.ifname)
	enough := have <= dBm+0.5
	if enough && !a.radioPower && (have == 0 || have >= dBm-0.5) {
		return nil
	}
	if n := m.otherUse(a.phy, a.ifname); n != "" {
		if enough {
			return nil
		}
		return fmt.Errorf("the driver sets it for the whole radio only, and %s has a connection on it", n)
	}
	if err := m.Sys.Exec("iw", "phy", a.phy, "set", "txpower", "limit", limit); err != nil {
		return err
	}
	a.radioPower = true
	m.save(a)
	if have := m.powerOf(a.ifname); have > dBm+0.5 {
		return fmt.Errorf("the radio still sends with %.0f dBm instead of %.0f", have, dBm)
	}
	return nil
}

// freePower takes the limit off the whole radio again: it outlives the access point.
func (m *Manager) freePower(a *ap) {
	if !a.radioPower {
		return
	}
	phy, _ := m.radioByMAC(a.mac)
	if phy == "" {
		phy = a.phy
	}
	if phys, _ := m.Sys.ListDir(sysPhy); slices.Contains(phys, phy) { // unplugged, its limit is gone with it
		if err := m.Sys.Exec("iw", "phy", phy, "set", "txpower", "auto"); err != nil {
			m.Logf("%s: the limit of its transmit power stays on the radio: %v", a.ifname, err)
			return
		}
	}
	a.radioPower = false
	m.save(a)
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
