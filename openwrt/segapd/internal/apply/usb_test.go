package apply

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// The controller with the USB loop: links follow the boards, the firewall and pinned routes follow the links,
// link edits apply at once, stop gives everything back.

const boardSerial = "2A84859D0F1E"

type usbRig struct {
	f     *system.Fake
	c     *Controller
	clk   *clock
	now   time.Time
	jobs  []func()
	lines []string // console
	ping  bool
}

func (r *usbRig) drain() {
	for len(r.jobs) > 0 {
		j := r.jobs[0]
		r.jobs = r.jobs[1:]
		j()
	}
}

type consoleFunc func(tty, line string, wait time.Duration, done func(string) bool) (string, error)

func (f consoleFunc) Talk(tty, line string, wait time.Duration, done func(string) bool) (string, error) {
	return f(tty, line, wait, done)
}

func newUsbRig(t *testing.T) *usbRig {
	f, c, clk := newController(t)
	r := &usbRig{f: f, c: c, clk: clk, now: time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)}
	c.Usb.Now = func() time.Time { return r.now }
	c.Usb.Go = func(j func()) { r.jobs = append(r.jobs, j) }
	status, _ := os.ReadFile(filepath.Join("..", "..", "testdata", "usb", "console-status.txt"))
	conf, _ := os.ReadFile(filepath.Join("..", "..", "testdata", "usb", "console-config.txt"))
	c.Usb.Console = consoleFunc(func(tty, line string, _ time.Duration, _ func(string) bool) (string, error) {
		r.lines = append(r.lines, line)
		switch {
		case line == "status":
			return string(status), nil
		case line == "config":
			return string(conf), nil
		case strings.HasPrefix(line, "config set "):
			return "ERR unknown command (try: help)\nOK saved, rebooting\n", nil
		}
		return "", nil
	})
	f.OnQuery = func(argv []string) (string, bool) {
		if argv[0] == "ping" {
			return "", r.ping
		}
		return "", false
	}
	f.Files["/sbin/udhcpc"] = []byte("busybox")
	f.Queries["ip -4 -o addr show"] = "4: wan    inet 192.168.112.101/24 scope global wan\n"
	// GL's tethering on the board, as its hotplug script leaves it.
	f.UCI = system.NewUCIStore(f.UCI.Show("wireless"), f.UCI.Show("firewall"),
		"network.tethering=interface\nnetwork.tethering.proto='dhcp'\nnetwork.tethering.ifname='eth1'\n")
	r.plug("eth1", 7)
	return r
}

func (r *usbRig) plug(iface string, ifindex int) {
	base := usb.SysUSB + "/1-1"
	for p := range r.f.Files {
		if strings.HasPrefix(p, base+"/") {
			delete(r.f.Files, p)
		}
	}
	r.f.Files[base+"/idVendor"] = []byte("303a\n")
	r.f.Files[base+"/idProduct"] = []byte("4071\n")
	r.f.Files[base+"/serial"] = []byte(boardSerial + "\n")
	r.f.Files[base+"/bcdDevice"] = []byte("0181\n")
	r.f.Files[base+"/1-1:1.0/tty/ttyACM0/dev"] = []byte("166:0\n")
	r.f.Files[base+"/1-1:1.2/net/"+iface+"/ifindex"] = []byte(fmt.Sprint(ifindex))
	r.f.Files["/sys/class/net/"+iface+"/ifindex"] = []byte(fmt.Sprint(ifindex))
}

// tick runs two controller ticks (one USB pass) and the background work, 2 s later.
func (r *usbRig) tick() {
	r.now = r.now.Add(2 * time.Second)
	r.c.Tick()
	r.c.Tick()
	r.drain()
}

func usbConfig(links, extraGroups string) string {
	return cfgJSON(`"usbLinks":[`+links+`]`,
		groupSpec{"g1", "Home", "10", `,"canReach":["u1"]`},
		groupSpec{"g2", "Field", "20", `,"uplink":"usb:u1","uplinkStrict":true` + extraGroups})
}

const rc32U1 = `{"id":"u1","name":"Board","serial":"` + boardSerial + `","mode":"RC32_ROUTER","gateway":"10.48.1.1","prefix":24,` +
	`"peerIp":"10.48.1.2","internetSource":true,"remoteSubnets":["192.168.150.0/24"]}`

func TestUsbLinkEndToEnd(t *testing.T) {
	r := newUsbRig(t)
	applyCfg(t, r.c, usbConfig(rc32U1, ""), 0)
	// Applied before the USB loop saw the board: no link zone yet, the strict network has no internet.
	if uciValue(r.f, "firewall", "segap_u_u1", "device") != "" || !r.f.HasCall("ip route replace unreachable default table 61102") {
		t.Fatalf("%s", calls(r.f))
	}
	r.f.Reset()
	r.tick()
	// The loop takes the board over: tethering off, DHCP client, a zone for its interface (fw4 reload).
	for _, w := range []string{"ifdown tethering", "/sbin/udhcpc -i eth1", "fw4 reload", "nft -f /tmp/segap/segap.nft"} {
		if !r.f.HasCall(w) {
			t.Fatalf("missing %q in\n%s", w, calls(r.f))
		}
	}
	if uciValue(r.f, "firewall", "segap_u_u1", "device") != "eth1" || uciValue(r.f, "firewall", "segap_u_u1", "masq") != "1" ||
		uciValue(r.f, "firewall", "segap_f_g1_to_u1", "dest") != "su_u1" || uciValue(r.f, "firewall", "segap_f_g2_usb", "dest") != "su_u1" {
		t.Fatalf("%s", r.f.UCI.Show("firewall"))
	}
	r.f.Files["/tmp/segap/udhcpc.u1.pid"] = []byte("1000")
	r.f.Files["/proc/1000/cmdline"] = []byte("/sbin/udhcpc\x00-i\x00eth1\x00")

	// The lease (from udhcpc's script): routing, then SegAP's nft table with the link's chains (no fw4 reload).
	r.f.Reset()
	r.c.UsbDhcpEvent(usb.DhcpEvent{Event: "bound", Interface: "eth1", IP: "192.168.172.100", Mask: "24", Router: "192.168.172.1"})
	r.drain()
	for _, w := range []string{"ip addr replace 192.168.172.100/24 dev eth1", "ip rule add pref 950 oif eth1 lookup 61000",
		"ip route replace 192.168.150.0/24 via 192.168.172.1 dev eth1 proto 83", "nft -f /tmp/segap/segap.nft"} {
		if !r.f.HasCall(w) {
			t.Fatalf("missing %q in\n%s", w, calls(r.f))
		}
	}
	if r.f.HasCall("fw4 reload") || r.f.HasCall("wifi reload") || !strings.Contains(string(r.f.Files["/tmp/segap/segap.nft"]), "chain usb_in_u1") {
		t.Fatalf("%s", calls(r.f))
	}
	// The board reaches the internet: the pinned network's table goes through it.
	r.ping = true
	r.now = r.now.Add(10 * time.Second)
	r.f.Reset()
	r.tick()
	r.tick()
	if !r.f.HasCall("ip route replace default via 192.168.172.1 dev eth1 table 61102") || r.f.HasCall("fw4 reload") {
		t.Fatalf("%s", calls(r.f))
	}
	st := r.c.Status()
	if st.Usb == nil || len(st.Usb.Links) != 1 || st.Usb.Links[0].State != "up" || st.Usb.Links[0].Inet == nil || !*st.Usb.Links[0].Inet {
		t.Fatalf("%+v", st.Usb)
	}
	// The board loses its internet (two failed probes): the strict network has none.
	r.ping = false
	r.f.Reset()
	for i := 0; i < 6; i++ {
		r.now = r.now.Add(4 * time.Second)
		r.tick()
	}
	if !r.f.HasCall("ip route replace unreachable default table 61102") {
		t.Fatalf("%s", calls(r.f))
	}

	// Stop: the links go, GL's tethering comes back, nothing of SegAP's is left in the firewall.
	r.f.Reset()
	if err := r.c.Stop(true); err != nil {
		t.Fatal(err)
	}
	for _, w := range []string{"kill 1000", "ip addr del 192.168.172.100/24 dev eth1", "ip rule del pref 950 oif eth1 lookup 61000", "ubus call network reload",
		"ubus call network.interface up '{\"interface\":\"tethering\"}'"} {
		if !r.f.HasCall(w) {
			t.Fatalf("missing %q in\n%s", w, calls(r.f))
		}
	}
	if ownCount(r.f, "firewall") != 0 || uciValue(r.f, "network", "tethering", "disabled") != "" {
		t.Fatalf("%s\n%s", r.f.UCI.Show("firewall"), r.f.UCI.Show("network"))
	}
	if st := r.c.UsbStatus(); st.Running || st.Links[0].State != "stopped" || len(st.Boards) != 1 {
		t.Fatalf("%+v", st)
	}
}

func savedConfig(t *testing.T, f *system.Fake) *config.Config {
	t.Helper()
	c, err := config.Parse(f.Files["/etc/segap/config.json"])
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestUsbLinkSaveAndDelete(t *testing.T) {
	r := newUsbRig(t)
	applyCfg(t, r.c, cfgJSON("", groupSpec{"g1", "Home", "10", ""}), 0)
	r.tick()
	// Add a link (as LuCI's editor sends it), reachable from Home.
	link := json.RawMessage(`{"id":"u1","name":"Board","serial":"2a:84:85:9d:0f:1e","mode":"RC32_ROUTER","gateway":"10.48.1.1","prefix":24,` +
		`"peerIp":"10.48.1.2","remoteSubnets":["192.168.150.0/24"],"futureKey":1}`)
	res, err := r.c.UsbLinkSave(LinkSaveParams{Link: link, ReachFrom: []string{"g1"}})
	if err != nil || !res.OK {
		t.Fatalf("%v %+v", err, res)
	}
	c := savedConfig(t, r.f)
	l := c.UsbLink("u1")
	if l == nil || l.Serial != boardSerial || strings.Join(c.Group("g1").CanReach, ",") != "u1" || !strings.Contains(string(l.JSON()), `"futureKey": 1`) {
		t.Fatalf("%s", r.f.Files["/etc/segap/config.json"])
	}
	// It runs at once (no apply/confirm): the loop started its DHCP client and the firewall has its zone.
	if !r.f.HasCall("/sbin/udhcpc -i eth1") || uciValue(r.f, "firewall", "segap_u_u1", "device") != "eth1" || r.c.PendingToken() != "" {
		t.Fatalf("%s", calls(r.f))
	}
	// Problems come back as such, nothing is saved.
	bad := json.RawMessage(`{"id":"u2","name":"Other","serial":"nothex","mode":"RC32_ROUTER","remoteSubnets":["10.0.0.0/8"]}`)
	res, err = r.c.UsbLinkSave(LinkSaveParams{Link: bad})
	if err != nil || res.OK || len(res.Problems) < 2 || savedConfig(t, r.f).UsbLink("u2") != nil {
		t.Fatalf("%v %+v", err, res)
	}
	// The direction of a plugged-in board changes only through usb_direction (the board is told first).
	turned := json.RawMessage(strings.Replace(string(link), "RC32_ROUTER", "PHONE_ROUTER", 1))
	if _, err := r.c.UsbLinkSave(LinkSaveParams{Link: turned}); err == nil || !strings.Contains(err.Error(), "Switch direction") {
		t.Fatalf("%v", err)
	}
	// Delete: the link and every access to it go.
	res, err = r.c.UsbLinkDelete("u1")
	if err != nil || !res.OK {
		t.Fatalf("%v %+v", err, res)
	}
	c = savedConfig(t, r.f)
	if len(c.UsbLinks) != 0 || len(c.Group("g1").CanReach) != 0 || uciValue(r.f, "firewall", "segap_u_u1", "device") != "" {
		t.Fatalf("links %d, g1 reach %v, zone %q", len(c.UsbLinks), c.Group("g1").CanReach, uciValue(r.f, "firewall", "segap_u_u1", "device"))
	}
	r.tick()
	if !r.f.HasCall("kill") && !r.f.HasCall("ip link set dev eth1 down") {
		t.Fatalf("%s", calls(r.f))
	}
	// While an apply waits for its confirmation, links don't change.
	applyCfg(t, r.c, cfgJSON("", groupSpec{"g1", "Home", "10", ""}), 60)
	if _, err := r.c.UsbLinkSave(LinkSaveParams{Link: link}); err == nil || !strings.Contains(err.Error(), "waiting for confirmation") {
		t.Fatalf("%v", err)
	}
}

func TestUsbDirectionSavesTheLinkAfterTheBoard(t *testing.T) {
	r := newUsbRig(t)
	applyCfg(t, r.c, usbConfig(rc32U1, ""), 0)
	r.tick()
	if err := r.c.UsbDirection("u1", "SIDEWAYS"); err == nil {
		t.Fatal("bad mode")
	}
	// Field is pinned to this board's internet, which a router-is-the-router board has none of: refused before
	// the board is told anything.
	if err := r.c.UsbDirection("u1", config.ModePhoneRouter); err == nil || !strings.Contains(err.Error(), "not an internet source") || len(r.lines) != 0 {
		t.Fatalf("%v %v", err, r.lines)
	}
	// Without the pinned network, the switch goes through: the board first, the link after its OK.
	applyCfg(t, r.c, cfgJSON(`"usbLinks":[`+rc32U1+`]`, groupSpec{"g1", "Home", "10", ""}), 0)
	r.lines = nil
	// With no room to save the link, the board isn't told either.
	r.f.Fail["write /etc/segap/config.json"] = errors.New("no space left on device")
	if err := r.c.UsbDirection("u1", config.ModePhoneRouter); err == nil || !strings.Contains(err.Error(), "no space left") {
		t.Fatal(err)
	}
	r.drain()
	if len(r.lines) != 0 {
		t.Fatalf("told the board: %v", r.lines)
	}
	delete(r.f.Fail, "write /etc/segap/config.json")
	if err := r.c.UsbDirection("u1", config.ModePhoneRouter); err != nil {
		t.Fatal(err)
	}
	if savedConfig(t, r.f).UsbLink("u1").Mode != config.ModeRC32Router {
		t.Fatal("saved before the board confirmed")
	}
	r.drain()
	if strings.Join(r.lines, "|") != `status|config|config set {"usb":{"mode":"wan"},"wan":{"ifs":{"usb":{"dhcp":false,"dns1":"1.1.1.1","dns2":"8.8.8.8","gw":"10.48.1.1","ip":"10.48.1.2","mask":"255.255.255.0"}}}}` {
		t.Fatalf("%v", r.lines)
	}
	if savedConfig(t, r.f).UsbLink("u1").Mode != config.ModePhoneRouter {
		t.Fatalf("not saved: %+v", r.c.UsbStatus().Links[0])
	}
	// The board comes back as usb0 in uplink mode: the router's address on it.
	r.plug("usb0", 12)
	r.f.Reset()
	r.tick()
	if !r.f.HasCall("ip addr replace 10.48.1.1/24 dev usb0") || uciValue(r.f, "firewall", "segap_u_u1", "device") != "usb0" {
		t.Fatalf("%s", calls(r.f))
	}
}

func TestUsbStatusWithoutLinks(t *testing.T) {
	r := newUsbRig(t)
	r.c.Init()
	r.tick()
	st := r.c.Status()
	if st.Usb == nil || st.Usb.Running || len(st.Usb.Boards) != 1 || st.Usb.Boards[0].Serial != boardSerial || st.Usb.Boards[0].LinkID != "" {
		t.Fatalf("%+v", st.Usb)
	}
	// SegAP stopped: GL's tethering is GL's.
	if r.f.HasCall("ifdown") || r.f.HasCall("uci -t /tmp/segap/.uci batch") {
		t.Fatalf("%s", calls(r.f))
	}
}

// GL's tethering is handed back last (after the Wi-Fi and firewall reloads: nothing of SegAP's touches the network
// after its "up", which restarts GL's Tailscale), once, and after a remote stop's answer.
func TestStopHandsTetheringBackLastAndOnce(t *testing.T) {
	r := newUsbRig(t)
	applyCfg(t, r.c, two(""), 0) // the board is detected only: no link
	r.tick()
	if r.f.Files["/etc/segap/state/tethering-off"] == nil {
		t.Fatalf("no takeover:\n%s", calls(r.f))
	}
	up := "ubus call network.interface up '{\"interface\":\"tethering\"}'"
	r.f.Reset()
	if err := r.c.Stop(true); err != nil {
		t.Fatal(err)
	}
	all := strings.Join(r.f.Calls, "\n")
	last := func(prefix string) int { return strings.LastIndex(all, "\n"+prefix) }
	if strings.Count(all, up) != 1 || strings.Count(all, "ubus call network reload") != 1 || strings.Contains(all, "ifup") {
		t.Fatalf("not once:\n%s", all)
	}
	for _, before := range []string{"wifi reload", "fw4 reload", "/etc/init.d/dnsmasq restart", "ubus call network reload"} {
		if i := last(before); i < 0 && before != "/etc/init.d/dnsmasq restart" || i > strings.Index(all, up) {
			t.Fatalf("%q after the hand-back:\n%s", before, all)
		}
	}
	// A remote stop: the answer first (no hand-back inside it), then the USB pass hands back once.
	r2 := newUsbRig(t)
	applyCfg(t, r2.c, two(""), 0)
	r2.tick()
	r2.f.Reset()
	if state, err := r2.c.RemoteStop(); err != nil || state != "STOPPED" {
		t.Fatal(state, err)
	}
	if r2.f.HasCall(up) || r2.f.HasCall("ubus call network reload") {
		t.Fatalf("handed back inside the stop:\n%s", calls(r2.f))
	}
	r2.tick()
	r2.tick()
	if n := strings.Count(strings.Join(r2.f.Calls, "\n"), up); n != 1 {
		t.Fatalf("%d hand-backs:\n%s", n, calls(r2.f))
	}
}
