package wifi

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

// Unit is the systemd unit that runs the access point ifname's hostapd.
func Unit(ifname string) string {
	return "segap-hostapd@" + strings.TrimPrefix(ifname, "segap-") + ".service"
}

// unitState is what systemd says of a unit.
type unitState struct {
	active     string // active | activating | deactivating | inactive | failed
	invocation string // names this run of it in the journal
	pid        string // its main process ("" or "0": not known)
}

func (u unitState) down() bool { return u.active == "inactive" || u.active == "failed" }

// unit asks systemd; a zero answer means that it didn't say.
func (m *Manager) unit(name string) unitState {
	out, err := m.Sys.Query("systemctl", "show", "-p", "ActiveState", "-p", "InvocationID", "-p", "MainPID", name)
	if err != nil {
		return unitState{}
	}
	kv, _, _ := kvLines(out)
	return unitState{active: kv["ActiveState"], invocation: kv["InvocationID"], pid: kv["MainPID"]}
}

// conf is what segapd itself needs of a hostapd config.
type conf struct {
	file, ifname, dir, pskFile, vlanFile, denyFile, country string
	channel                                                 int
}

// readConf finds the config that names ifname.
func (m *Manager) readConf(ifname string) (conf, error) {
	names, _ := m.Sys.ListDir(platform.WifiDir)
	for _, n := range names {
		if !strings.HasSuffix(n, ".conf") {
			continue
		}
		data, err := m.Sys.ReadFile(platform.WifiDir + "/" + n)
		if err != nil {
			continue
		}
		if c := parseConf(string(data)); c.ifname == ifname {
			c.file = platform.WifiDir + "/" + n
			if c.dir == "" {
				c.dir = platform.HostapdDir
			}
			if m.CtrlDir != "" {
				c.dir = m.CtrlDir
			}
			return c, nil
		}
	}
	return conf{}, fmt.Errorf("there are no hostapd settings for %s in %s", ifname, platform.WifiDir)
}

func parseConf(text string) conf {
	var c conf
	for _, l := range strings.Split(text, "\n") {
		k, v, ok := strings.Cut(l, "=")
		if !ok || strings.HasPrefix(l, "#") {
			continue
		}
		switch k {
		case "interface":
			c.ifname = v
		case "ctrl_interface":
			// also "DIR=/run/x GROUP=y"
			c.dir, _, _ = strings.Cut(strings.TrimPrefix(v, "DIR="), " ")
		case "wpa_psk_file":
			c.pskFile = v
		case "vlan_file":
			c.vlanFile = v
		case "deny_mac_file":
			c.denyFile = v
		case "country_code":
			c.country = v
		case "channel":
			c.channel, _ = strconv.Atoi(v)
		}
	}
	return c
}

// noCountry reports whether no country is set, neither in the config nor on the device.
func (m *Manager) noCountry(c conf) bool {
	if c.country != "" {
		return false
	}
	out, err := m.Sys.Query("iw", "reg", "get")
	if err != nil {
		return false
	}
	for _, l := range strings.Split(out, "\n") {
		if f := strings.Fields(l); len(f) >= 2 && f[0] == "country" {
			return strings.HasPrefix(f[1], "00")
		}
	}
	return false
}

const needCountry = "the Wi-Fi country isn't set: choose it in SegAP's web page"

// hints turn hostapd's messages into something a user can act on. The first that fits wins.
var hints = []struct{ part, say string }{
	{"rfkill: WLAN hard", "the Wi-Fi radio is switched off by a switch of its own"},
	{"rfkill: WLAN", "the Wi-Fi radio is switched off (rfkill). Starting SegAP again switches it on"}, // host.HoldRadio
	{"RF-kill", "the Wi-Fi radio is switched off (rfkill). Starting SegAP again switches it on"},
	{"not allowed for AP mode", ""}, // the channel: channelHint
	{"Could not select hw_mode and channel", ""},
	{"not found from the channel list", ""},
	{"Failed to set country code", "the Wi-Fi country isn't accepted: choose another in SegAP's web page"},
	{"Resource busy", "the Wi-Fi radio is busy: another program or connection uses it"},
	{"resource busy", "the Wi-Fi radio is busy: another program or connection uses it"},
	{"unknown configuration item", "hostapd doesn't know one of SegAP's settings"},
	{"found in configuration file", "hostapd doesn't accept SegAP's settings"},
	{"Invalid PSK", "hostapd doesn't accept a Wi-Fi password"},
	{"nl80211 driver initialization failed", "the Wi-Fi driver refused to run an access point"},
}

var (
	badLine = regexp.MustCompile(`(?i)fail|error|could ?n.t|could not|invalid|not allowed|unable|refus|denied|no such`)
	// These only say that something went wrong before.
	vagueLine = regexp.MustCompile(`Interface initialization failed|Failed to initialize interface|Failed with result|` +
		`Main process exited|Control process exited|Failed to start|AP-DISABLED|hostapd_free_hapd_data|CTRL-EVENT-TERMINATING`)
	quoted = regexp.MustCompile(`PSK '.*' on line`)
	open   = regexp.MustCompile(`PSK '.*`)
)

// clean takes a password out of a line of hostapd's.
func clean(line string) string {
	line = open.ReplaceAllString(quoted.ReplaceAllString(line, "PSK *** on line"), "PSK ***")
	if len(line) > 200 {
		line = line[:200] + "..."
	}
	return line
}

// explain is why the unit's last run ended or didn't get ready: a hint for the user and hostapd's own line. "" when
// the journal says nothing.
func (m *Manager) explain(a *ap, st unitState) string {
	var lines []string
	if st.invocation != "" {
		out, err := m.Sys.Query("journalctl", "-o", "cat", "--no-pager", "-n", "80", "_SYSTEMD_INVOCATION_ID="+st.invocation)
		if err == nil {
			lines = strings.Split(out, "\n")
		}
	}
	for _, h := range hints {
		for _, l := range lines {
			if !strings.Contains(l, h.part) {
				continue
			}
			say := h.say
			if say == "" {
				say = m.channelHint(a)
			}
			return say + " (hostapd: " + clean(strings.TrimSpace(l)) + ")"
		}
	}
	for i := len(lines) - 1; i >= 0; i-- {
		if badLine.MatchString(lines[i]) && !vagueLine.MatchString(lines[i]) {
			return "hostapd: " + clean(strings.TrimSpace(lines[i]))
		}
	}
	return ""
}

var freqLine = regexp.MustCompile(`\[(\d+)\]\s*(.*)$`)

// channelHint says what is wrong with the channel, by what the driver reports for it.
func (m *Manager) channelHint(a *ap) string {
	if m.noCountry(a.conf) {
		return needCountry
	}
	ch := a.r.Channel
	if ch == 0 {
		ch = a.conf.channel
	}
	why := ""
	out, err := m.Sys.Query("iw", "phy", a.phy, "info")
	if err == nil {
		found := false
		for _, l := range strings.Split(out, "\n") {
			f := freqLine.FindStringSubmatch(l)
			if f == nil || !strings.Contains(l, "MHz") || f[1] != strconv.Itoa(ch) {
				continue
			}
			found = true
			switch {
			case strings.Contains(f[2], "disabled"):
				why = ": the country forbids it"
			case strings.Contains(f[2], "no IR"):
				why = ": the country allows no access point on it"
			case strings.Contains(f[2], "radar"):
				why = ": it needs radar detection"
			}
		}
		if !found {
			why = ": this radio doesn't have it"
		}
	}
	return fmt.Sprintf("channel %d can't be used%s. Choose another channel, or check the Wi-Fi country", ch, why)
}

// stopUnit ends the unit's hostapd and waits for it. It doesn't use systemctl's own waiting, which can take 90 s.
func (m *Manager) stopUnit(name string) error {
	if m.unit(name).down() {
		return nil
	}
	if err := m.Sys.Exec("systemctl", "stop", "--no-block", name); err != nil {
		return err
	}
	begun, killed := m.now(), false
	for {
		if m.unit(name).down() {
			return nil
		}
		waited := m.now().Sub(begun)
		if waited >= m.Limits.StopGive {
			return fmt.Errorf("%s doesn't stop", name)
		}
		if waited >= m.Limits.StopKill && !killed {
			killed = true
			m.Logf("%s doesn't stop: killing it", name)
			_ = m.Sys.Exec("systemctl", "kill", "-s", "KILL", name)
		}
		m.sleep(m.Limits.Poll)
	}
}

func (m *Manager) startUnit(name string) error {
	// Forget earlier failures, or systemd refuses to start it "too often". An unknown unit has none.
	_ = m.Sys.Exec("systemctl", "reset-failed", name)
	return m.Sys.Exec("systemctl", "start", "--no-block", name)
}
