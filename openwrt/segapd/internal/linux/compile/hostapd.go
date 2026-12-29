package compile

import (
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// hostapd's files, for version 2.10 (hostapd/config_file.c):
//
//   - the config is read line by line, "key=value" with the value taken as it stands: nothing can be quoted or escaped.
//     So the name goes in as ssid2 in hexadecimal, which carries any byte;
//   - the password list: "vlanid=<n> 00:00:00:00:00:00 <password>" (all zeros: any device). The password is the rest of
//     the line after one space, also with spaces, '=', '#' and quotes in it, and is never unescaped. Passwords are 8 to 63
//     printable ASCII characters (config.Validate), so none can be taken for a raw key (64 hexadecimal digits) and none
//     ends the line; with its prefix a line stays below the parser's 127 characters;
//   - the VLAN list: "<n> <interface> <bridge>". Without the third column hostapd makes a bridge of its own.

// station is one network on an access point.
type station struct {
	vid      int
	port     string
	bridge   string
	password string
}

// accessPoints makes hostapd's files, and the plan's ports where there is no VLAN.
func (k *compiler) accessPoints() {
	ch := choose(k.c, k.o)
	ours := map[string]bool{}
	for _, r := range ch.radio {
		ours[macOf(r)] = true
	}
	k.own = ownChannels(k.o, ours)
	k.radioWarnings(ch)
	k.knownWireless()
	for _, b := range k.p.Bands {
		r, ok := ch.radio[b.Band]
		if !ok || r.Netdev != b.Radio {
			k.problem("", "The plan's %s radio %s is not one SegAP chose", bandName[b.Band], b.Radio)
			continue
		}
		k.accessPoint(b, r, ownBand(k.o, ours))
	}
}

// knownWireless: every wireless section is an access point, a VLAN or a password of one of the plan's bands.
func (k *compiler) knownWireless() {
	ap := map[string]bool{}
	for _, b := range k.p.Bands {
		ap["segap_ap_"+b.Band] = true
	}
	for _, s := range k.p.Wireless {
		owner := s.Name
		if s.Type == "wifi-vlan" || s.Type == "wifi-station" {
			owner = optionOf(s, "iface")
		} else if s.Type != "wifi-iface" {
			owner = ""
		}
		if s.Config != "wireless" || !ap[owner] {
			k.problem("", "SegAP on this %s doesn't know the section %s.%s (%s)", config.DeviceWord, s.Config, s.Name, s.Type)
		}
	}
}

func optionOf(s render.Section, name string) string {
	for _, o := range s.Opts {
		if o.Name == name && len(o.Values) > 0 {
			return o.Values[0]
		}
	}
	return ""
}

func (k *compiler) accessPoint(b render.BandAP, r platform.Radio, own string) {
	enabled := 0
	for _, g := range k.c.Groups {
		if g.Enabled { // also a suspended one: it comes back by itself
			enabled++
		}
	}
	mode, why := modeFor(r, enabled)
	if why != "" {
		k.problem("platform.radios", "%s", why)
		return
	}
	k.checkInUse(r)
	if b.Band == "2g" && own == "2g" {
		k.warn("SegAP's 2.4 GHz network runs beside the %s's own Wi-Fi on 2.4 GHz, which can make the %s lose its connection: 5 GHz is better, if the adapter has it",
			config.DeviceWord, config.DeviceWord)
	}
	ap, stations := k.readAP(b)
	if len(stations) == 0 {
		return // a section was refused
	}
	t := k.settingsOf(b, r)
	k.os.Radios = append(k.os.Radios, render.OsRadio{Band: b.Band, Netdev: r.Netdev, MAC: macOf(r), Ifname: b.Ifname, Mode: mode,
		Channel: t.channel, TxPower: t.power, ClientLimit: r.ClientLimit})

	var conf strings.Builder
	line := func(key string, value any) { fmt.Fprintf(&conf, "%s=%v\n", key, value) }
	conf.WriteString("# SegAP's " + bandName[b.Band] + " access point: written by segapd, do not edit.\n")
	line("interface", b.Ifname)
	line("driver", "nl80211")
	line("ctrl_interface", platform.HostapdDir)
	// The messages go to the journal once, over standard output.
	line("logger_syslog", 0)
	line("logger_stdout", -1)
	line("logger_stdout_level", 2)
	line("ssid2", hex.EncodeToString([]byte(ap.one("ssid"))))
	line("ignore_broadcast_ssid", ap.one("hidden"))
	line("country_code", k.o.Platform.Country)
	line("ieee80211d", 1)
	k.radioLines(line, b.Band, t, r)
	line("wmm_enabled", 1)
	line("max_num_sta", k.maxClients(ap, r))
	line("auth_algs", 1)
	line("wpa", 2)
	line("wpa_key_mgmt", "WPA-PSK")
	line("rsn_pairwise", "CCMP")
	line("wpa_psk_file", PskFile(b.Ifname))

	var psk, vlan strings.Builder
	switch mode {
	case ModeVlan:
		line("ap_isolate", ap.one("isolate"))
		// 2: a device is let in only with a VLAN, which every password in the list carries.
		line("dynamic_vlan", 2)
		line("vlan_file", VlanFile(b.Ifname))
		for _, s := range stations {
			fmt.Fprintf(&psk, "vlanid=%d 00:00:00:00:00:00 %s\n", s.vid, s.password)
			fmt.Fprintf(&vlan, "%d %s %s\n", s.vid, s.port, s.bridge)
		}
		k.noHairpin(b.Ifname)
	case ModeSingle:
		s := stations[0]
		g := k.c.Groups[s.vid-1]
		// The driver itself passes on what devices send each other, or not. The bridge must not send it back as well.
		line("ap_isolate", b01(!g.DevicesSeeEachOther))
		line("bridge", s.bridge)
		fmt.Fprintf(&psk, "00:00:00:00:00:00 %s\n", s.password)
		k.singlePort(b.Band, render.Port{Name: b.Ifname, Bridge: s.bridge, Isolated: !g.DevicesSeeEachOther})
	}
	blocked := ap["maclist"]
	if len(blocked) > 0 {
		line("macaddr_acl", 0)
		line("deny_mac_file", DenyFile(b.Ifname))
	}
	unit := ApUnit(b.Band)
	k.file(ApConf(b.Band), conf.String(), unit)
	k.file(PskFile(b.Ifname), psk.String(), unit)
	if vlan.Len() > 0 {
		k.file(VlanFile(b.Ifname), vlan.String(), unit)
	}
	if len(blocked) > 0 {
		k.file(DenyFile(b.Ifname), strings.Join(blocked, "\n")+"\n", unit)
	}
}

// readAP reads the renderer's sections of one access point; no stations when one isn't understood.
func (k *compiler) readAP(b render.BandAP) (options, []station) {
	section := "segap_ap_" + b.Band
	before := len(k.probs)
	var ap options
	var out []station
	names, keys := map[int]string{}, map[int]string{}
	var vids []int
	for _, s := range k.p.Wireless {
		switch {
		case s.Name == section:
			// key is the first network's password, which OpenWrt needs beside the list; device and the two files are where
			// a router has them.
			ap = k.options(s, "device", "mode", "ifname", "ssid", "hidden", "maxassoc", "isolate", "encryption", "key",
				"dynamic_vlan", "wpa_psk_file", "vlan_file", "macfilter", "maclist")
			k.want(s, ap, "mode", "ap")
			k.want(s, ap, "ifname", b.Ifname)
			k.want(s, ap, "encryption", "psk2")
			k.want(s, ap, "dynamic_vlan", "2")
			k.want(s, ap, "macfilter", "deny")
			k.want(s, ap, "hidden", "0", "1")
			k.want(s, ap, "isolate", "0", "1")
		case optionOf(s, "iface") != section:
		case s.Type == "wifi-vlan":
			o := k.options(s, "iface", "name", "vid")
			if vid := k.vid(s, o); vid > 0 {
				names[vid] = o.one("name")
				vids = append(vids, vid)
			}
		case s.Type == "wifi-station":
			o := k.options(s, "iface", "key", "vid")
			if vid := k.vid(s, o); vid > 0 {
				keys[vid] = o.one("key")
			}
		}
	}
	for _, vid := range vids {
		st := station{vid: vid, port: b.Ifname + "-" + names[vid], password: keys[vid]}
		for _, p := range k.p.Ports {
			if p.Name == st.port {
				st.bridge = p.Bridge
			}
		}
		if st.password == "" || st.bridge == "" || !ifnameRe.MatchString(st.port) || !ifnameRe.MatchString(st.bridge) {
			k.problem("", "The network with VLAN %d on %s has no password or no bridge", vid, b.Ifname)
		}
		out = append(out, st)
	}
	if ap == nil || len(k.probs) > before {
		return ap, nil
	}
	return ap, out
}

// vid is the section's VLAN id: a network's position in the config.
func (k *compiler) vid(s render.Section, o options) int {
	n, err := strconv.Atoi(o.one("vid"))
	if err != nil || n < 1 || n > len(k.c.Groups) {
		k.unknownValue(s, "vid", o.one("vid"))
		return 0
	}
	return n
}

// radioLines are the lines of the radio itself. 802.11n is always on: every radio that is left can do it.
func (k *compiler) radioLines(line func(string, any), band string, t tuning, r platform.Radio) {
	if band == "5g" {
		line("hw_mode", "a")
	} else {
		line("hw_mode", "g")
	}
	line("channel", t.channel)
	line("ieee80211n", 1)
	if t.width >= 40 {
		if second(band, t.channel, r.Bands[band]) > 0 {
			line("ht_capab", "[HT40+]")
		} else {
			line("ht_capab", "[HT40-]")
		}
	}
	if t.wide {
		line("ieee80211ac", 1)
		if t.width == 80 {
			line("vht_oper_chwidth", 1)
			line("vht_oper_centr_freq_seg0_idx", block80(t.channel))
		} else {
			line("vht_oper_chwidth", 0)
		}
	}
}

// maxClients is the config's limit. What the radio is said to take is only a warning: for most drivers that number is
// what users report.
func (k *compiler) maxClients(ap options, r platform.Radio) int {
	n, err := strconv.Atoi(ap.one("maxassoc"))
	if err != nil || n < 1 {
		k.problem("maxClients", "The most devices %q is not a number", ap.one("maxassoc"))
		return 0
	}
	if r.ClientLimit > 0 && r.ClientLimit < n {
		k.warn("This Wi-Fi radio (%s) takes about %d devices, fewer than the %d allowed", r.Netdev, r.ClientLimit, n)
	}
	return n
}

// noHairpin: mac80211 passes frames from one device of a VLAN to another by itself (package wifi stops it where they
// must not see each other). A bridge that sent them back as well would double every broadcast.
func (k *compiler) noHairpin(ifname string) {
	for i := range k.p.Ports {
		if strings.HasPrefix(k.p.Ports[i].Name, ifname+"-v") {
			k.p.Ports[i].Hairpin = false
		}
	}
}

// singlePort puts the access point itself in the place of the band's VLAN ports.
func (k *compiler) singlePort(band string, p render.Port) {
	var out []render.Port
	for _, x := range k.p.Ports {
		if !strings.HasPrefix(x.Name, render.APIfname(band)+"-v") {
			out = append(out, x)
		}
	}
	k.p.Ports = append(out, p)
}

func b01(v bool) string {
	if v {
		return "1"
	}
	return "0"
}

func oneLine(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 32 || r == 127 {
			return ' '
		}
		return r
	}, s)
}
