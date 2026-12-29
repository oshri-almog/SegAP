package usbport

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"slices"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// identity is what the board is on USB, for good: phones and routers know their link to it by the serial.
type identity struct {
	Serial string `json:"serial"` // 12 hex digits, upper case like a HaLowRouter's
}

// mac is the serial as an address, the start of everything made from it.
func (id identity) mac() net.HardwareAddr {
	b, _ := hex.DecodeString(id.Serial)
	return b
}

func (id identity) valid() bool { return len(id.Serial) == 12 && len(id.mac()) == 6 }

// identity reads the board's, or makes it on first use. It is stored, so that another network adapter never changes it.
func (p *Port) identity() (identity, error) {
	var id identity
	if readJSON(p.Sys, IDFile, &id) && id.valid() {
		return id, nil
	}
	// (Not facts.DeviceMAC, which takes an adapter on USB if there is nothing else: that can move to another board.)
	if mac := p.boardMAC(); mac != "" {
		id.Serial = strings.ToUpper(strings.ReplaceAll(mac, ":", ""))
	} else {
		// A board without an address of its own (some Wi-Fi chips have none): from the system's id, never the id itself.
		m := readTrim(p.Sys, "/etc/machine-id")
		if m == "" {
			return id, errors.New("the board has neither a network address of its own nor /etc/machine-id")
		}
		h := sha256.Sum256([]byte("segap usbport " + m))
		h[0] = h[0]&0xfc | 2
		id.Serial = strings.ToUpper(hex.EncodeToString(h[:6]))
	}
	return id, writeJSON(p.Sys, IDFile, id)
}

// boardMAC is the permanent MAC of a network interface that is part of the board: Ethernet before Wi-Fi, never one on
// USB or one made up by software.
func (p *Port) boardMAC() string {
	var wired, wifi []string
	names, _ := p.Sys.ListDir(sysNet)
	for _, n := range names {
		dir := sysNet + "/" + n
		link, err := p.Sys.Readlink(dir)
		mac, ok := config.NormalizeMAC(readTrim(p.Sys, dir+"/address"))
		if err != nil || !ok || strings.Contains(link, "/virtual/") || strings.Contains(link, "/usb") || strings.Contains(link, "/gadget") ||
			readTrim(p.Sys, dir+"/type") != "1" || readTrim(p.Sys, dir+"/addr_assign_type") != "0" ||
			mac == "00:00:00:00:00:00" || strings.ContainsRune("2367abef", rune(mac[1])) {
			continue
		}
		if strings.Contains(readTrim(p.Sys, dir+"/uevent"), "DEVTYPE=wlan") {
			wifi = append(wifi, mac)
		} else {
			wired = append(wired, mac)
		}
	}
	for _, list := range [][]string{wired, wifi} {
		if len(list) > 0 {
			return slices.Min(list)
		}
	}
	return ""
}

// macs are the two ends' addresses. Linux and Android name the host's interface by its address: ethN when it is a
// universal one, usbN when it is a local one. Android's own Ethernet service takes ethN by itself, which is right for
// lan and for wan with DHCP; usbN it leaves to SegAP. Neither is the address of a real adapter of the board: the host may
// be in the same network as the board's cable.
func (id identity) macs(c Config) (board, host string) {
	b, h := slices.Clone(id.mac()), slices.Clone(id.mac())
	b[0] = b[0]&0xfc | 2
	b[0] ^= 4 // another one than an adapter's address that was made local
	h[0] &= 0xfc
	h[3] ^= 0x80
	if c.Role == Off || c.Role == Wan && !c.Wan.DHCP {
		h[0] |= 2
	}
	return b.String(), h.String()
}
