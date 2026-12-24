package system

import "testing"

func macRouter() *Fake {
	f := NewFake()
	f.UCI = NewUCIStore("network.lan=interface\nnetwork.lan.device='br-lan'\nnetwork.lan.proto='static'\n")
	for dev, v := range map[string][3]string{
		"br-lan":     {"0E:5E:A1:12:7C:33", "1", "../../devices/virtual/net/br-lan"},
		"br-sg-g1":   {"02:5e:aa:bb:cc:dd", "1", "../../devices/virtual/net/br-sg-g1"},
		"eth0":       {"0e:5e:a1:12:7c:32", "1", "../../devices/platform/1e100000.ethernet/net/eth0"},
		"usb0":       {"0e:5e:a1:00:dd:60", "1", "../../devices/platform/1e1c0000.xhci/usb1/1-1/1-1:1.0/net/usb0"},
		"wlan0":      {"0e:5e:a1:12:7c:34", "1", "../../devices/platform/1e140000.pcie/net/wlan0"},
		"sg1":        {"aa:aa:aa:aa:aa:aa", "1", "../../devices/virtual/net/sg1"},
		"lo":         {"00:00:00:00:00:00", "772", "../../devices/virtual/net/lo"},
		"tailscale0": {"", "65534", "../../devices/virtual/net/tailscale0"},
	} {
		f.Dirs["/sys/class/net"] = append(f.Dirs["/sys/class/net"], dev)
		if v[0] != "" {
			f.Files["/sys/class/net/"+dev+"/address"] = []byte(v[0] + "\n")
		}
		f.Files["/sys/class/net/"+dev+"/type"] = []byte(v[1] + "\n")
		f.Links["/sys/class/net/"+dev] = v[2]
	}
	f.Files["/sys/class/net/wlan0/phy80211"] = []byte("x")
	return f
}

func TestLanMACIsTheLansElseTheFirstPhysicalEthernet(t *testing.T) {
	f := macRouter()
	if m := LanMAC(f); m != "0e:5e:a1:12:7c:33" {
		t.Fatalf("br-lan: %q", m)
	}
	// network.lan names another device.
	f.UCI = NewUCIStore("network.lan=interface\nnetwork.lan.device='eth0'\n")
	if m := LanMAC(f); m != "0e:5e:a1:12:7c:32" {
		t.Fatalf("lan device: %q", m)
	}
	// No LAN bridge: the first physical ethernet (not the board on USB, not the Wi-Fi, not SegAP's).
	f = macRouter()
	f.UCI = NewUCIStore("")
	delete(f.Files, "/sys/class/net/br-lan/address")
	if m := LanMAC(f); m != "0e:5e:a1:12:7c:32" {
		t.Fatalf("fallback: %q", m)
	}
	delete(f.Files, "/sys/class/net/eth0/address")
	if m := LanMAC(f); m != "" {
		t.Fatalf("nothing physical left: %q", m)
	}
	// SegAP's own interfaces never count, even named as the LAN.
	f = macRouter()
	f.UCI = NewUCIStore("network.lan=interface\nnetwork.lan.device='br-sg-g1'\n")
	if m := LanMAC(f); m != "0e:5e:a1:12:7c:33" {
		t.Fatalf("a SegAP bridge as the LAN: %q", m)
	}
	for d, own := range map[string]bool{"br-sg-g1": true, "segap-2g-v1": true, "sg12": true, "sg12p": true, "tailscale0": true, "sgx": false, "eth0": false, "sg": false} {
		if segapNetdev(d) != own {
			t.Errorf("%s: %v", d, !own)
		}
	}
}
