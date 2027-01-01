package facts

import (
	"reflect"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// mq-* was recorded on a MangoPi MQ-Quad (Armbian on Debian 13, systemd-networkd with netplan's files, no NetworkManager)
// with a cable adapter, a HaLow board, a USB Wi-Fi adapter, Tailscale and a computer on the board's own USB port, and made
// anonymous.
const (
	mqBoard = "enx00005e005303"
	mqCable = "enx00005e005301"
	mqWifi  = "wlx00005e005304"

	qBoard   = "timeout 10 networkctl --no-pager --json=short status " + mqBoard
	qUnits   = "systemctl list-units --state=active,activating,reloading --no-legend --plain --full --no-pager wpa_supplicant@*.service wpa_supplicant-nl80211@*.service netplan-wpa-*.service"
	mqHand   = "/etc/systemd/network/05-segap-test-halow.network" // made by the board's owner for the HaLow board
	mqCatch  = "/run/systemd/network/10-netplan-all-eth-interfaces.network"
	wantsDir = "/etc/systemd/system/multi-user.target.wants/"
)

// putFiles splits a recording of files ("=== <path>", then the text).
func putFiles(f *system.Fake, text string) {
	for _, part := range strings.Split("\n"+text, "\n=== ")[1:] {
		p, body, _ := strings.Cut(part, "\n")
		f.Files[p] = []byte(body + "\n")
	}
}

func mangopi(t testing.TB) *system.Fake {
	f := system.NewFake()
	f.Queries[qAddr] = recorded(t, "mq-addr.json")
	f.Queries[qRoute] = recorded(t, "mq-route.json")
	f.Queries["iw dev"] = recorded(t, "mq-iwdev.txt")
	f.Queries["iw phy"] = "Wiphy phy0\n\twiphy index: 0\n\tSupported interface modes:\n\t\t * managed\n\t\t * AP\nWiphy phy1\n\twiphy index: 1\n\tSupported interface modes:\n\t\t * managed\n\t\t * AP\n"
	f.Queries[qBoard] = recorded(t, "mq-status-board.json")
	f.Queries["udevadm info -q property -p /sys/class/net/"+mqBoard] = recorded(t, "mq-udev-board.txt")
	f.Queries[qUnits] = ""
	putFiles(f, recorded(t, "mq-networkd-files.txt"))
	for _, i := range []string{"1", "2", "3", "4", "5", "6", "8"} {
		f.Files["/run/systemd/netif/links/"+i] = []byte("# This is private data. Do not parse.\n")
	}
	for phy, bus := range map[string]string{"phy0": "usb", "phy1": "sdio"} {
		f.Links["/sys/class/ieee80211/"+phy+"/device/subsystem"] = "../../../../bus/" + bus
		f.Files["/sys/class/ieee80211/"+phy+"/macaddress"] = []byte(map[string]string{"usb": adapterMAC, "sdio": builtInMAC}[bus] + "\n")
	}
	for _, d := range []string{"wlan0", mqWifi} {
		f.Files["/sys/class/net/"+d+"/uevent"] = []byte("DEVTYPE=wlan\n")
	}
	usbDev(f, "2-1.4.4.2", map[string]string{"idVendor": "303a\n", "idProduct": "4071\n"})
	return f
}

func noNM(f *system.Fake) *failing {
	return &failing{Fake: f, errs: map[string]string{nmcliRun: notInstalled}}
}

func TestLinksWithNetworkd(t *testing.T) {
	f := mangopi(t)
	if k := kinds(t, f); !reflect.DeepEqual(k, map[string]Kind{"lo": KindLoopback, "end0": KindEthernet, mqBoard: KindEthernet, mqCable: KindEthernet,
		"wlan0": KindWifi, mqWifi: KindWifi, "tailscale0": KindTailscale, "usbotg0": KindUsbPort}) {
		t.Fatalf("%v", k)
	}
	up, err := Uplinks(f)
	if err != nil || names(up) != mqCable+" "+mqBoard || up[0].Metric != 100 || up[1].Metric != 1000 || up[0].Gateway != "192.168.50.1" {
		t.Fatalf("%+v %v", up, err)
	}
	links, _ := Links(f)
	for _, l := range links {
		if l.Board != (l.Name == mqBoard) {
			t.Fatalf("board: %+v", l)
		}
	}
	// A network must not overlap the USB port's.
	if n, _ := Subnets(f); strings.Join(n, " ") != "10.55.0.0/28 100.64.0.5/32 192.168.50.0/24 192.168.60.0/24" {
		t.Fatal(n)
	}
	if m := DeviceMAC(f); m != builtInMAC { // end0's is made up from the chip's serial, and the cable adapter can go
		t.Fatal(m)
	}
}

func TestUplinksWithTheSameMetric(t *testing.T) {
	f := mangopi(t)
	const a, b = `{"dst":"default","gateway":"192.168.60.1","dev":"` + mqBoard + `","protocol":"dhcp","metric":100}`,
		`{"dst":"default","gateway":"192.168.50.1","dev":"` + mqCable + `","protocol":"dhcp","metric":100}`
	for _, c := range [][2]string{{a, b}, {b, a}} { // measured: the kernel keeps both and uses the older one, its first
		f.Queries[qRoute] = "[" + c[0] + "," + c[1] + "]"
		up, _ := Uplinks(f)
		if len(up) != 2 || !strings.Contains(c[0], up[0].Name) {
			t.Fatalf("%+v", up)
		}
	}
}

func TestTheUsbPortIsAnUplinkOnlyAsWan(t *testing.T) {
	f := mangopi(t)
	for proto, want := range map[string]string{"dhcp": "", "kernel": "", "boot": "", "static": "usbotg0"} {
		f.Queries[qRoute] = `[{"dst":"default","gateway":"10.55.0.2","dev":"usbotg0","protocol":"` + proto + `","metric":2000}]`
		up, err := Uplinks(f)
		if err != nil || names(up) != want {
			t.Errorf("%s: %+v %v", proto, up, err)
		}
	}
}

func TestNetFiles(t *testing.T) {
	f := mangopi(t)
	board := NetDev{Names: []string{mqBoard}, MAC: boardMAC, Type: "ether", Props: map[string]string{"ID_VENDOR_ID": "303a", "ID_MODEL_ID": "4071",
		"ID_SERIAL_SHORT": "02000000000A", "ID_PATH": "platform-5200000.usb-usb-0:1.4.4.2:1.2", "ID_NET_DRIVER": "cdc_ncm"}}
	cable := NetDev{Names: []string{mqCable}, MAC: cableMAC, Type: "ether", Props: map[string]string{"ID_VENDOR_ID": "0bda", "ID_NET_DRIVER": "r8152"}}
	gets := func(d NetDev) string {
		files, err := NetFiles(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, n := range files {
			if n.Fits(d) {
				return n.Path
			}
		}
		return ""
	}
	// As networkctl said on the board, end0 by its alternative name too.
	if a, b := gets(board), gets(cable); a != mqHand || b != mqCatch {
		t.Fatalf("%s %s", a, b)
	}
	for _, n := range []string{"wlan0", "br-sg-g1", "segap-2g", "sg1", "tailscale0"} {
		if p := gets(NetDev{Names: []string{n}, Type: "ether"}); p != "" {
			t.Errorf("%s: %s", n, p)
		}
	}
	if p := gets(NetDev{Names: []string{"segap-2g"}, Type: "wlan", Wlan: "ap"}); p != "" { // systemd has files for ad-hoc and stations
		t.Error(p)
	}
	const file = "/etc/systemd/network/01-x.network"
	for _, c := range []struct {
		match                  string
		board, cable, specific bool
	}{
		{"Name=e*", true, true, false},
		{"Name=!e*", false, false, false},
		{"Name=" + mqBoard, true, false, true},
		{"Name=eth0 enx*3", true, false, false},
		{"Name=eth0\nName=enx*3", true, false, false},
		{"Name=eth0\nName=\nName=*", true, true, false},
		{"Name=enx[!0]*", false, false, false},
		{"Name=e*\nType=wlan", false, false, false},
		{"Type=ether wlan", true, true, false},
		{"Kind=!bridge veth", true, true, false},
		{"MACAddress=00-00-5E-00-53-03", true, false, true},
		{"PermanentMACAddress=" + cableMAC + " " + boardMAC, true, true, true},
		{"Path=platform-5200000.usb-*", true, false, true},
		{"Driver=r8152", false, true, true},
		{"Property=ID_VENDOR_ID=303a ID_MODEL_ID=4071", true, false, true},
		{"Property=ID_VENDOR_ID=303a ID_MODEL_ID=4072", false, false, true},
		{"Property=ID_VENDOR_ID=303a\nProperty=!ID_SERIAL_SHORT=02000000000[Aa]", false, false, true},
		{"Property=!ID_SERIAL_SHORT=02000000000[Aa]", false, true, true},
		{"Property=\"ID_VENDOR_ID=303a\"", true, false, true},
		{"Host=other\nName=e*", true, true, false}, // not told apart: it may fit
		{"# Name=e*", false, false, false},
		{"Name=eth0 \\\n# a remark\n  enx*3", true, false, false},
	} {
		f.Files[file] = []byte("[Match]\n" + c.match + "\n[Network]\nDHCP=yes\nName=x\n")
		files, _ := NetFiles(f)
		if a, b, s := gets(board) == file, gets(cable) == file, files[0].Specific(); files[0].Path != file || a != c.board || b != c.cable || s != c.specific {
			t.Errorf("%q: board %v, cable %v, specific %v", c.match, a, b, s)
		}
	}
	delete(f.Files, file)

	// An empty file in /etc hides the one of the same name; a drop-in adds to it.
	f.Files["/etc/systemd/network/10-netplan-all-eth-interfaces.network"] = nil
	if p := gets(cable); p != "" {
		t.Error(p)
	}
	delete(f.Files, "/etc/systemd/network/10-netplan-all-eth-interfaces.network")
	f.Files["/etc/systemd/network/10-netplan-all-eth-interfaces.network.d/x.conf"] = []byte("[Link]\nUnmanaged=yes\n")
	files, _ := NetFiles(f)
	for _, n := range files {
		if n.Unmanaged != (n.Path == mqCatch) {
			t.Errorf("%+v", n)
		}
	}
	// What can't be told counts as fitting.
	if x := (NetFile{match: []IniLine{{Section: "Match", Key: "Driver", Value: "brcmfmac"}}}); !x.Fits(NetDev{Names: []string{"segap-2g"}, Type: "wlan"}) {
		t.Error("an unknown driver")
	}
	for _, bad := range broken(recorded(t, "mq-networkd-files.txt")) {
		f.Files[file] = []byte(bad)
		_ = gets(board)
		_, _ = NetworkdConf(f)
	}
}

func TestNetworkdConf(t *testing.T) {
	f := mangopi(t)
	f.Files["/usr/lib/systemd/networkd.conf"] = []byte("[Network]\nA=hidden by the one in /etc\n")
	f.Files["/etc/systemd/networkd.conf"] = []byte("[Network]\nA=1\n#A=2\n")
	f.Files["/usr/lib/systemd/networkd.conf.d/90-x.conf"] = []byte("[Network]\nA=3\n")
	f.Files["/etc/systemd/networkd.conf.d/50-x.conf"] = []byte("[Network]\nA = 4\n")
	lines, err := NetworkdConf(f)
	var got []string
	for _, l := range lines {
		if l.Section == "Network" {
			got = append(got, l.Key+l.Value)
		}
	}
	if err != nil || strings.Join(got, " ") != "A1 A4 A3" {
		t.Fatalf("%v %v", got, err)
	}
}

func TestStrayBoardOfNetworkd(t *testing.T) {
	status := func(f *system.Fake, file string) {
		f.Queries[qBoard] = strings.Replace(f.Queries[qBoard], mqHand, file, 1)
	}
	for _, c := range []struct {
		name string
		edit func(*system.Fake)
		want bool
	}{
		{"a file the owner made for it", func(f *system.Fake) {}, false},
		{"netplan's file for every network card", func(f *system.Fake) { status(f, mqCatch) }, true},
		{"SegAP's file for unused boards", func(f *system.Fake) { status(f, BoardsLastFile) }, true},
		{"the same, but it is the only way out", func(f *system.Fake) {
			status(f, BoardsLastFile)
			drop(f, qRoute, `"gateway":"192.168.50.1"`)
			edit(t, f, qAddr, `"ifname":"`+mqCable+`","flags":["BROADCAST","MULTICAST","UP","LOWER_UP"]`, `"ifname":"`+mqCable+`","flags":["NO-CARRIER","BROADCAST","MULTICAST","UP"]`)
		}, false},
		{"networkd doesn't answer", func(f *system.Fake) { delete(f.Queries, qBoard) }, false},
		{"no file", func(f *system.Fake) { status(f, "") }, false},
		{"a file that is gone", func(f *system.Fake) { status(f, "/etc/systemd/network/x.network") }, false},
		{"networkd never ran", func(f *system.Fake) {
			status(f, mqCatch)
			for p := range f.Files {
				if strings.HasPrefix(p, "/run/systemd/netif/") {
					delete(f.Files, p)
				}
			}
		}, false},
	} {
		f := mangopi(t)
		c.edit(f)
		links, err := Links(f)
		if err != nil {
			t.Fatal(err)
		}
		if got := networkdStray(f, links, mqBoard); got != c.want {
			t.Errorf("%s: %v", c.name, got)
		}
		// So it isn't the device's own connection.
		if got := ForeignBoard(noNM(f), mqBoard); got == c.want {
			t.Errorf("%s: foreign: %v", c.name, got)
		}
	}
	// A board without a default route isn't anybody's.
	f := mangopi(t)
	drop(f, qRoute, `"dev":"`+mqBoard+`"`)
	if ForeignBoard(noNM(f), mqBoard) {
		t.Error("foreign without a route")
	}
}

func TestRadiosWithNetworkd(t *testing.T) {
	use := func(f *system.Fake) string {
		r := radios(t, noNM(f))
		return r[0].Netdev + "=" + r[0].InUse + " " + r[1].Netdev + "=" + r[1].InUse
	}
	const running = " loaded active running WPA supplicant daemon (interface-specific version)\n"
	for _, c := range []struct {
		name string
		edit func(*system.Fake)
		want string
	}{
		{"nobody uses them", func(f *system.Fake) {}, "wlan0= " + mqWifi + "="},
		{"the D-Bus service alone uses none", func(f *system.Fake) { f.Files[wantsDir+"wpa_supplicant.service"] = nil }, "wlan0= " + mqWifi + "="},
		{"a supplicant runs", func(f *system.Fake) { f.Queries[qUnits] = "wpa_supplicant@" + mqWifi + ".service" + running },
			"wlan0= " + mqWifi + "=wpa_supplicant@" + mqWifi + ".service"},
		{"it starts at boot", func(f *system.Fake) { f.Files[wantsDir+"wpa_supplicant@wlan0.service"] = nil }, "wlan0=wpa_supplicant@wlan0.service " + mqWifi + "="},
		{"netplan's", func(f *system.Fake) {
			f.Files["/run/systemd/system/systemd-networkd.service.wants/netplan-wpa-wlan0.service"] = nil
		},
			"wlan0=netplan-wpa-wlan0.service " + mqWifi + "="},
		{"for another one", func(f *system.Fake) { f.Queries[qUnits] = "wpa_supplicant-nl80211@wlan7.service" + running }, "wlan0= " + mqWifi + "="},
		{"systemd doesn't answer", func(f *system.Fake) { delete(f.Queries, qUnits) }, "wlan0=" + unknownUnits + " " + mqWifi + "="},
		{"connected", func(f *system.Fake) {
			f.Files[wantsDir+"wpa_supplicant@wlan0.service"] = nil
			edit(t, f, "iw dev", "\t\taddr "+builtInMAC+"\n", "\t\taddr "+builtInMAC+"\n\t\tssid HomeNet\n")
		}, "wlan0=HomeNet " + mqWifi + "="},
	} {
		f := mangopi(t)
		c.edit(f)
		if got := use(f); got != c.want {
			t.Errorf("%s: %s", c.name, got)
		}
	}
	// With NetworkManager nothing is asked.
	f := zero2w(t)
	r := []platform.Radio{{Netdev: "wlan1"}}
	s := &failing{Fake: f}
	if markUnits(s, r); len(s.runs) != 0 || r[0].InUse != "" {
		t.Error(s.runs)
	}
	if v := unescapeUnit(`wl\x2dusb\x2`); v != `wl-usb\x2` {
		t.Error(v)
	}
}
