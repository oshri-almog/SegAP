package usbport

import (
	"net"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func hw(s string) net.HardwareAddr {
	m, err := net.ParseMAC(s)
	if err != nil {
		panic(err)
	}
	return m
}

// The HaLowRouter's own test values (config.cpp).
func TestLanThird(t *testing.T) {
	for mac, want := range map[string]int{testMAC: 198, "aa:bb:cc:dd:ee:ff": 228, "02:00:00:00:00:3d": 179} {
		if got := lanThird(hw(mac)); got != want {
			t.Errorf("%s: %d, want %d", mac, got, want)
		}
	}
}

func TestAutomaticAddressKeepsAway(t *testing.T) {
	b := newBoard(t)
	b.addrs = `[{"ifname":"eth0","addr_info":[{"local":"192.168.198.20","prefixlen":24}]},` +
		`{"ifname":"usbotg0","addr_info":[{"local":"192.168.200.1","prefixlen":24}]}]`
	b.routes = `[{"dst":"192.168.201.0/24","dev":"wg0"},{"dst":"0.0.0.0/1","dev":"tun0"}]`
	b.Files["/etc/segap/config.json"] = []byte(`{"ssid":"A","groups":[{"id":"g1","name":"One","password":"12345678","gateway":"192.168.199.1","prefix":24}]}`)
	used, err := b.p.used()
	b.must(err)
	if ip, err := autoLan(hw(testMAC), "", used); err != nil || ip != "192.168.200.1" {
		t.Errorf("%s %v, used: %v", ip, err, used)
	}
	// The one it has stays, also when the board's own is free again.
	if ip, _ := autoLan(hw(testMAC), "192.168.220.1", nil); ip != "192.168.220.1" {
		t.Error(ip)
	}
	if ip, _ := autoLan(hw(testMAC), "10.55.0.1", nil); ip != "192.168.198.1" {
		t.Error(ip)
	}
	if _, err := autoLan(hw(testMAC), "", []network{{0xc0a80000, 16, "x"}}); err == nil {
		t.Error("everything is taken")
	}
}

func TestAFixedAddressInUseIsRefused(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	_, err := b.p.Set(with(Lan, func(c *Config) { c.Lan.IP = "192.0.2.1" }), ByUser)
	if err == nil {
		t.Error("a public address")
	}
	b.addrs = `[{"ifname":"eth0","addr_info":[{"local":"192.168.5.20","prefixlen":24}]}]`
	_, err = b.p.Set(with(Lan, func(c *Config) { c.Lan.IP = "192.168.5.1" }), ByUser)
	if err == nil || !strings.Contains(err.Error(), "eth0") {
		t.Error(err)
	}
}

func TestIdentity(t *testing.T) {
	b := newBoard(t)
	delete(b.Files, IDFile)
	id, err := b.p.identity()
	b.must(err)
	if !id.valid() || strings.Contains(strings.ToLower(id.Serial), "0123456789ab") {
		t.Errorf("%+v", id)
	}
	again, _ := b.p.identity()
	if again != id {
		t.Error("it changed")
	}

	// A real address: Ethernet of the board, not the adapter on USB, not a random one.
	delete(b.Files, IDFile)
	for name, v := range map[string][3]string{
		"eth0":  {"../../devices/platform/soc/ethernet/net/eth0", "00:00:5e:00:53:07", "0"},
		"eth1":  {"../../devices/platform/soc/usb1/1-1/net/eth1", "00:00:5e:00:53:01", "0"},
		"wlan0": {"../../devices/platform/soc/mmc/net/wlan0", "02:00:5e:00:53:02", "0"},
		"end0":  {"../../devices/platform/soc/other/net/end0", "00:00:5e:00:53:03", "1"},
	} {
		dir := sysNet + "/" + name
		b.Links[dir] = v[0]
		b.Files[dir+"/address"], b.Files[dir+"/addr_assign_type"], b.Files[dir+"/type"] = []byte(v[1]), []byte(v[2]), []byte("1\n")
	}
	if id, _ = b.p.identity(); id.Serial != "00005E005307" {
		t.Errorf("%+v", id)
	}
}

func TestMacs(t *testing.T) {
	for _, serial := range []string{"00005E005307", "020000000001"} {
		id := identity{serial}
		own := id.mac().String()
		boardMAC, uni := id.macs(with(Lan))
		_, dhcp := id.macs(with(Wan))
		_, off := id.macs(with(Off))
		_, fixed := id.macs(with(Wan, func(c *Config) { c.Wan.DHCP = false }))
		if uni != dhcp || off != fixed || uni == off {
			t.Errorf("%s %s %s %s", uni, dhcp, off, fixed)
		}
		if hw(uni)[0]&3 != 0 || hw(off)[0]&3 != 2 || hw(boardMAC)[0]&3 != 2 {
			t.Errorf("ethN is a universal address, usbN a local one, neither a group: %s %s %s", uni, off, boardMAC)
		}
		for _, m := range []string{uni, off, boardMAC} {
			if m == own || m == strings.Replace(own, "00:", "02:", 1) {
				t.Errorf("%s is the address of a real adapter", m)
			}
		}
		if boardMAC == uni || boardMAC == off {
			t.Error("both ends have the same address")
		}
	}
}

func TestLanNet(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	if _, ok := LanNet(b); ok {
		t.Error("off serves nothing")
	}
	b.Files[File] = []byte(`{"role":"lan"}`)
	b.must(b.p.bringStored())
	if n, ok := LanNet(system.System(b)); !ok || n != "192.168.198.0/24" {
		t.Error(n, ok)
	}
}
