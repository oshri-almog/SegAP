package roothelper

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/remoteup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const (
	theRadio = "02:00:00:00:00:09" // a USB adapter's
	ownRadio = "02:00:00:00:00:03" // the board's own
	theUSB   = "1-1.3:1.0"
	board    = "AABBCCDDEEFF"
	radioOf  = "/etc/NetworkManager/conf.d/90-segap-radio.conf"
)

// board is a world with the helper's other part on a made-up device: a radio on USB, the board's own, a HaLow board, somebody
// else's serial adapter.
func (w *world) board() *system.Fake {
	f := system.NewFake()
	put := func(path, text string) { f.Files[path] = []byte(text + "\n") }
	put(sysPhy+"/phy0/macaddress", ownRadio)
	put(sysPhy+"/phy1/macaddress", theRadio)
	put(usbDevices+"/"+theUSB+"/ieee80211/phy1/macaddress", theRadio)
	put(usbDevices+"/1-1.4:1.0/ieee80211/phy2/macaddress", "02:00:00:00:00:04")
	put(usbDevices+"/1-1.5:1.0/net/eth1/address", "02:00:00:00:00:05")
	for dev, drv := range map[string]string{theUSB: "rtl8192cu", "1-1.4:1.0": "rtl8192cu", "1-1.5:1.0": "r8152"} {
		f.Links[usbDevices+"/"+dev+"/driver"] = "../../../bus/usb/drivers/" + drv
	}
	for dev, v := range map[string][2]string{"1-1.1": {"303a", "ttyACM0"}, "1-1.2": {"2341", "ttyACM1"}} {
		put(usbDevices+"/"+dev+"/idVendor", v[0])
		put(usbDevices+"/"+dev+"/idProduct", "4071")
		put(usbDevices+"/"+dev+"/serial", board)
		put(usbDevices+"/"+dev+"/"+dev+":1.0/tty/"+v[1]+"/dev", "")
	}
	f.OnQuery = func(argv []string) (string, bool) {
		switch strings.Join(argv[:2], " ") {
		case "systemctl is-active":
			return "active\ninactive\n", true
		case "systemctl is-system-running":
			return "running\n", true
		case "nmcli -g":
			return "10 (unmanaged)\n", true
		}
		return "", false
	}
	logf := func(format string, a ...any) { w.logs = append(w.logs, fmt.Sprintf(format, a...)) }
	w.h.device(&Device{sys: f, version: "0.9.5-1", now: w.clock, logf: logf, hidden: func(string) bool { return true },
		folder: func(string) error { return nil }, passwd: w.dir + "/passwd",
		chown: func(path string, uid int) error {
			f.Calls = append(f.Calls, fmt.Sprintf("chown %d %s", uid, path))
			return nil
		},
		port: func() *usbport.Port {
			p := usbport.New(f, logf)
			p.Lock = func(time.Duration) (func(), error) { return func() {}, nil }
			return p
		},
		release: func() remoteup.Options { return remoteup.Options{Current: "0.9.5-1"} }})
	return f
}

// Whatever a broken-into segapd sends: nothing but the listed things happens, and nothing at all for these.
func TestDeviceRefuses(t *testing.T) {
	for _, line := range []string{
		`unit {"unit":"ssh","do":"start"}`, `unit {"unit":"ssh.service","do":"stop"}`, `unit {"unit":"segap-hostapd@2g.service","do":"start"}`,
		`unit {"unit":"ap-2g","do":"enable"}`, `unit {"unit":"ap-2g","do":"restart"}`, `unit {"unit":"ap-2g --root=/tmp","do":"start"}`,
		`unit {"unit":"segapd","do":"stop"}`, `unit {"unit":"dns","do":"kill"}`, `unit {"unit":"","do":""}`, `unit {"unit":"dns"}`, `unit`,
		`unit {"unit":"dns","do":"stop","args":["x"]}`, `unit ["dns","stop"]`,
		`unmanage {"ifname":"eth0"}`, `unmanage {"ifname":"segap-2g,eth0"}`, `unmanage {"ifname":"segap-2g-v1"}`, `unmanage {}`,
		`radio {"mac":"02:00:00:00:00:99","hold":true}`, `radio {"mac":"02:00:00:00:00:09\n[main]\nplugins=x","hold":true}`,
		`radio {"mac":"02:00:00:00:00:0A","hold":true}`, `radio {"mac":"*","hold":true}`, `radio {"mac":"","hold":false}`, `radio {"hold":true}`,
		`boards {"serials":["x"]}`, `boards {"serials":["AABBCCDDEEFF\", RUN+=\"/bin/sh"]}`, `boards {"serials":["aabbccddeeff"]}`, `boards {}`, `boards {"serials":null}`,
		`boards {"serials":[` + strings.Repeat(`"AABBCCDDEEFF",`, maxBoards) + `"AABBCCDDEEFF"]}`,
		`release {}`, `networkd_on {"file":"x"}`, `networkd_off []`,
		`tty {"tty":"ttyGS0"}`, `tty {"tty":"ttyS0"}`, `tty {"tty":"ttyACM1"}`, `tty {"tty":"ttyACM7"}`, `tty {"tty":"../shadow"}`, `tty {"tty":"ttyACM0/../shadow"}`,
		`adapter {"interface":"` + theUSB + `","driver":"rtl8192cu","do":"unbind"}`, // not given to SegAP
		`adapter {"interface":"1-1.5:1.0","driver":"r8152","do":"unbind"}`, `adapter {"interface":"1-1","driver":"usb","do":"unbind"}`,
		`adapter {"interface":"` + theUSB + `","driver":"../../pci/drivers/x","do":"unbind"}`, `adapter {"interface":"` + theUSB + `","driver":"rtl8192cu","do":"bind"}`,
		`adapter {"interface":"` + theUSB + `","driver":"rtl8192cu","do":"remove"}`, `adapter {"interface":"..","driver":"x","do":"bind"}`,
		`messages {"run":"","lines":20}`, `messages {"run":"0123456789abcdef0123456789abcdef","lines":0}`, `messages {"run":"0123456789abcdef0123456789abcdef","lines":100000}`,
		`messages {"run":"0123456789abcdef0123456789abcdef + _UID=0","lines":20}`, `messages {"run":"0123456789abcdef0123456789abcdef\n","lines":20}`, `messages {"lines":20}`, `messages`,
		`sockets {"which":"-K"}`, `sockets {"which":""}`, `sockets`, `closed {"path":"/etc/shadow"}`,
		`usbport_set {"config":{"role":"lan","lan":{"ip":"8.8.8.8"}}}`, `usbport_set {"config":{"role":"x"}}`, `usbport_set {"config":{"run":"x"}}`, `usbport_set {}`,
		`usbport_set {"config":{"lan":{"canReach":["a b"]}}}`, `usbport_keep {"x":1}`, `usbport_revert {}`,
		`upgrade {"version":"0.9.4-1"}`, `upgrade {"version":"0.9.5-1"}`, `upgrade {"version":"https://example.org/x.deb"}`, `upgrade {"version":"/tmp/x.deb"}`,
		`upgrade {"version":"9.9.9-1","base":"https://example.org"}`, `upgrade {}`, `upgrade_status {"x":1}`,
		`run {"argv":["id"]}`, `write {"path":"/etc/x"}`, `reboot`,
	} {
		w := newWorld(t)
		f := w.board()
		action, params, _ := strings.Cut(line, " ")
		a := w.h.handle(segapd, mustLine(t, action, params))
		if a.Error == nil {
			t.Errorf("%s: %+v", line, a)
		}
		if len(f.Calls) != 0 {
			t.Errorf("%s: %q", line, f.Calls)
		}
	}
}

func mustLine(t *testing.T, action, params string) []byte {
	t.Helper()
	r := request{Action: action}
	if params != "" {
		r.Params = json.RawMessage(params)
	}
	line, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	return line
}

func (w *world) must(action string, params any) answer {
	w.t.Helper()
	var text []byte
	if params != nil {
		text, _ = json.Marshal(params)
	}
	a := w.h.handle(segapd, mustLine(w.t, action, string(text)))
	if a.Error != nil {
		w.t.Fatalf("%s %s: %+v", action, text, a.Error)
	}
	return a
}

func TestDeviceUnits(t *testing.T) {
	w := newWorld(t)
	f := w.board()
	for _, u := range []platform.RootUnit{{Unit: "ap-2g", Do: "start"}, {Unit: "ap-5g", Do: "stop"}, {Unit: "ap-5g", Do: "kill"}, {Unit: "ap-2g", Do: "reset"},
		{Unit: "dhcp", Do: "restart"}, {Unit: "dns", Do: "stop"}, {Unit: "segapd", Do: "start"}} {
		w.must(platform.ActUnit, u)
	}
	w.must(platform.ActUnmanage, platform.RootUnmanage{Ifname: "segap-5g"})
	want := []string{"systemctl start --no-block segap-hostapd@2g.service", "systemctl stop --no-block segap-hostapd@5g.service",
		"systemctl kill -s KILL segap-hostapd@5g.service", "systemctl reset-failed segap-hostapd@2g.service",
		"systemctl restart segap-dnsmasq@dhcp.service", "systemctl stop segap-dnsmasq@dns.service", "systemctl start segap.service",
		"nmcli device set segap-5g managed no"}
	if !slices.Equal(f.Calls, want) {
		t.Errorf("%q", f.Calls)
	}
	if len(w.logs) != len(want) || w.logs[4] != want[4] {
		t.Errorf("the log: %q", w.logs)
	}
	f.Fail["systemctl stop segap-dnsmasq@dns"] = errors.New("exit status 5: Unit segap-dnsmasq@dns.service not loaded.")
	if a, code := w.ask(segapd, platform.ActUnit, platform.RootUnit{Unit: "dns", Do: "stop"}); code != CodeFailed || !strings.Contains(a.Error.Message, "not loaded") {
		t.Errorf("segapd goes by the text: %+v", a.Error)
	}
}

func TestDeviceRadioAndItsDriver(t *testing.T) {
	w := newWorld(t)
	f := w.board()
	w.must(platform.ActRadio, platform.RootRadio{MAC: theRadio, Hold: true})
	if text := string(f.Files[radioOf]); !strings.Contains(text, "mac:"+theRadio+"\nmanaged=0") {
		t.Fatalf("%q", text)
	}
	take := platform.RootAdapter{Interface: theUSB, Driver: "rtl8192cu", Do: "unbind"}
	put := take
	put.Do = "bind"
	if _, code := w.ask(segapd, platform.ActAdapter, platform.RootAdapter{Interface: "1-1.4:1.0", Driver: "rtl8192cu", Do: "unbind"}); code != CodeForbidden {
		t.Errorf("another adapter with the same driver: %q", code)
	}
	for i := range adapterMost {
		w.must(platform.ActAdapter, take)
		if got := string(f.Files[usbDrivers+"/rtl8192cu/unbind"]); got != theUSB {
			t.Fatalf("%q", got)
		}
		delete(f.Links, usbDevices+"/"+theUSB+"/driver")
		if _, code := w.ask(segapd, platform.ActAdapter, platform.RootAdapter{Interface: theUSB, Driver: "usbhid", Do: "bind"}); code != CodeForbidden {
			t.Errorf("another driver: %q", code)
		}
		w.must(platform.ActAdapter, put)
		f.Links[usbDevices+"/"+theUSB+"/driver"] = "../rtl8192cu"
		if i == 0 {
			if _, code := w.ask(segapd, platform.ActAdapter, put); code != CodeForbidden {
				t.Errorf("it has its driver: %q", code)
			}
		}
	}
	if a, code := w.ask(segapd, platform.ActAdapter, take); code != CodeWait || a.Error.WaitS != int(adapterWindow/time.Second) {
		t.Errorf("without an end: %+v", a.Error)
	}
	w.pass(adapterWindow)
	w.must(platform.ActAdapter, take)
	w.must(platform.ActRelease, nil)
	if _, there := f.Files[radioOf]; there {
		t.Error("the radio isn't given back")
	}
}

func TestDeviceConflict(t *testing.T) {
	w := newWorld(t)
	f := w.board()
	// The board's own Wi-Fi has the radio, on a board that systemd-networkd runs.
	f.OnQuery = func(argv []string) (string, bool) {
		if argv[0] == "systemctl" {
			return "inactive\nactive\n", true
		}
		return "", false
	}
	a, code := w.ask(segapd, platform.ActNetworkdOn, nil)
	if code == "" {
		t.Fatalf("%+v", a)
	}
}

func TestDeviceBoardsConsole(t *testing.T) {
	w := newWorld(t)
	f := w.board()
	w.must(platform.ActTty, platform.RootTty{Tty: "ttyACM0"})
	if !slices.Equal(f.Calls, []string{"chown 990 /dev/ttyACM0"}) {
		t.Errorf("%q", f.Calls)
	}
}

// Only hostapd's and dnsmasq's: the journal has other programs' secrets.
func TestDeviceMessages(t *testing.T) {
	w := newWorld(t)
	f := w.board()
	const run = "0123456789abcdef0123456789abcdef"
	f.Queries["journalctl -o cat --no-pager -n 80 _SYSTEMD_INVOCATION_ID="+run+" _SYSTEMD_UNIT=segap-hostapd@2g.service _SYSTEMD_UNIT=segap-hostapd@5g.service"+
		" _SYSTEMD_UNIT=segap-dnsmasq@dhcp.service _SYSTEMD_UNIT=segap-dnsmasq@dns.service"] = "AP-ENABLED\n"
	if got := w.must(platform.ActMessages, platform.RootMessages{Run: run, Lines: 80}).Result; got != "AP-ENABLED\n" {
		t.Errorf("%q", got)
	}
}

// The helper gives lines that SegAP needs, never a file.
func TestDeviceClosedFiles(t *testing.T) {
	w := newWorld(t)
	f := w.board()
	for path, text := range map[string]string{
		"/etc/ssh/sshd_config":                         "Port 2222\n#Port 1\nPasswordAuthentication no\nBanner secret-1\nListenAddress [::]:2223\nMatch User secret-2\nPort 5\n",
		"/etc/ssh/sshd_config.d/50-x.conf":             "port=2224\n",
		"/etc/ssh/sshd_config.d/note.txt":              "Port 7\n",
		"/run/systemd/network/10-netplan-eth0.network": "[Match]\nName=eth0\n[Network]\nDHCP=yes\n[WireGuard]\nPrivateKey=secret-3\n",
		"/etc/systemd/network/20-x.network.d/a.conf":   "[Link]\nUnmanaged=yes\nMACAddress=02:00:00:00:00:01\n",
		"/etc/sysctl.d/99-x.conf":                      "net.ipv4.ip_forward = 1\nkernel.x=secret-4\n",
		"/proc/net/ip_tables_names":                    "filter\nnat\n",
		"/run/nm-dnsmasq-eth0.pid":                     "812\n",
		"/etc/shadow":                                  "root:secret-5\n",
	} {
		f.Files[path] = []byte(text)
	}
	got := w.must(platform.ActClosed, nil).Result.(map[string]string)
	want := map[string]string{
		"/etc/ssh/sshd_config":                         "Port 2222\nListenAddress [::]:2223\nMatch all\nPort 5\n",
		"/etc/ssh/sshd_config.d/50-x.conf":             "port 2224\n",
		"/run/systemd/network/10-netplan-eth0.network": "[Match]\nName=eth0\n",
		"/etc/systemd/network/20-x.network.d/a.conf":   "[Link]\nUnmanaged=yes\n",
		"/etc/sysctl.d/99-x.conf":                      "net.ipv4.ip_forward = 1\n",
		"/proc/net/ip_tables_names":                    "filter\nnat\n",
		"/run/nm-dnsmasq-eth0.pid":                     "812\n",
	}
	for path, text := range want {
		if got[path] != text {
			t.Errorf("%s: %q", path, got[path])
		}
	}
	if len(got) != len(want) || strings.Contains(fmt.Sprint(got), "secret") {
		t.Errorf("%q", got)
	}
}

// A segapd that asks without a pause gets nothing done, and fills no journal.
func TestDeviceLimits(t *testing.T) {
	w := newWorld(t)
	f := w.board()
	stop := platform.RootUnit{Unit: "ap-2g", Do: "stop"}
	done := 0
	for range 500 {
		if _, code := w.ask(segapd, platform.ActUnit, stop); code == "" {
			done++
		} else if code != CodeWait {
			t.Fatal(code)
		}
	}
	if done != 60 || len(f.Calls) != 60 || len(w.logs) != 61 {
		t.Errorf("%d done, %d calls, %d lines", done, len(f.Calls), len(w.logs))
	}
	w.must(platform.ActUnmanage, platform.RootUnmanage{Ifname: "segap-2g"}) // counted by itself
	w.pass(time.Minute)
	w.must(platform.ActUnit, stop)

	f.Fail["systemctl"] = errors.New("no")
	w.logs = nil
	for range 20 {
		_, _ = w.ask(segapd, platform.ActUnit, stop)
	}
	if len(w.logs) != 1 {
		t.Errorf("one failure, again and again: %q", w.logs)
	}
}

// Every action has a limit, and its name is in the table the design shows.
func TestDeviceActionsHaveLimits(t *testing.T) {
	w := newWorld(t)
	w.board()
	for name := range w.h.actions {
		if !strings.HasPrefix(name, "password_") && limits[name].n == 0 {
			t.Errorf("%s has no limit", name)
		}
	}
	if len(limits) != len(w.h.actions)-3 {
		t.Errorf("%d limits, %d actions", len(limits), len(w.h.actions))
	}
}
