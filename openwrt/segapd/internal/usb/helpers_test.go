package usb

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The test router: a fake system with a fake sysfs, a clock, a queue of background jobs (run when the test
// drains it), and a fake console.

const (
	serialA = "2A84859D0F1E" // board rc32-0f1e (fake: the real one's MAC is not in the repo)
	serialB = "2A84859D0F2F"
)

type clock struct{ t time.Time }

func (c *clock) now() time.Time          { return c.t }
func (c *clock) advance(d time.Duration) { c.t = c.t.Add(d) }
func newClock() *clock                   { return &clock{t: time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)} }
func fixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "testdata", "usb", name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

type jobs struct{ q []func() }

func (j *jobs) add(f func()) { j.q = append(j.q, f) }

// drain runs the queued background work (and what it queues).
func (j *jobs) drain() {
	for len(j.q) > 0 {
		f := j.q[0]
		j.q = j.q[1:]
		f()
	}
}

// fakeConsole answers commands from a table ("status" -> its output); "config set..." lines match by prefix.
type fakeConsole struct {
	answers map[string]string
	lines   []string
	ttys    []string
	err     error
}

func (c *fakeConsole) Talk(tty, line string, wait time.Duration, done func(string) bool) (string, error) {
	c.lines = append(c.lines, line)
	c.ttys = append(c.ttys, tty)
	if c.err != nil {
		return "", c.err
	}
	if out, ok := c.answers[line]; ok {
		return out, nil
	}
	for k, out := range c.answers {
		if strings.HasSuffix(k, "*") && strings.HasPrefix(line, strings.TrimSuffix(k, "*")) {
			return out, nil
		}
	}
	return "ERR unknown command (try: help)\n", nil
}

type rig struct {
	t   *testing.T
	f   *system.Fake
	m   *Manager
	clk *clock
	q   *jobs
	con *fakeConsole
}

func newRig(t *testing.T) *rig {
	f := system.NewFake()
	r := &rig{t: t, f: f, clk: newClock(), q: &jobs{}, con: &fakeConsole{answers: map[string]string{}}}
	r.m = New(f, DefaultPaths(), t.Logf)
	r.m.Now = r.clk.now
	r.m.Go = r.q.add
	r.m.Console = r.con
	// No board answers over HTTP unless a test puts a fake board's server there.
	r.m.HTTP = &HTTP{Port: 80, Connect: time.Second, Read: time.Second,
		Dial: func(string, string, time.Duration) (net.Conn, error) {
			return nil, errors.New("connect: no route to host")
		}}
	// udhcpc is there; GL's tethering points at the board (as after its hotplug script).
	f.Files["/sbin/udhcpc"] = []byte("busybox")
	f.UCI = system.NewUCIStore("network.tethering=interface\nnetwork.tethering.proto='dhcp'\nnetwork.tethering.metric='30'\nnetwork.tethering.ifname='eth1'\n" +
		"network.lan=interface\nnetwork.lan.device='br-lan'\n")
	// The router's own interfaces in sysfs (not USB ones).
	for name, target := range map[string]string{"lo": "../../devices/virtual/net/lo", "br-lan": "../../devices/virtual/net/br-lan",
		"wan": "../../devices/platform/1e100000.ethernet/net/wan", "wlan-sta0": "../../devices/platform/1e140000.pcie/net/wlan-sta0"} {
		f.Files["/sys/class/net/"+name+"/ifindex"] = []byte("1\n")
		f.Links["/sys/class/net/"+name] = target
	}
	f.Queries["ip -4 -o addr show"] = "1: lo    inet 127.0.0.1/8 scope host lo\n" +
		"3: br-lan    inet 192.168.81.1/24 brd 192.168.81.255 scope global br-lan\n" +
		"4: wan    inet 192.168.112.101/24 brd 192.168.112.255 scope global wan\n" +
		"9: wlan-sta0    inet 192.168.8.103/24 brd 192.168.8.255 scope global wlan-sta0\n"
	return r
}

// board puts a board on USB: dev 1-1, product 4071 with netdev (or 1001 with its console only).
func (r *rig) board(dev, serial, product, iface string, ifindex int) {
	base := SysUSB + "/" + dev
	r.f.Files[base+"/idVendor"] = []byte("303a\n")
	r.f.Files[base+"/idProduct"] = []byte(product + "\n")
	r.f.Files[base+"/serial"] = []byte(serial + "\n")
	r.f.Files[base+"/bcdDevice"] = []byte("0181\n")
	r.f.Files[base+"/"+dev+":1.0/tty/ttyACM0/dev"] = []byte("166:0\n")
	if iface != "" {
		nb := base + "/" + dev + ":1.2/net/" + iface
		r.f.Files[nb+"/ifindex"] = []byte(fmt.Sprintf("%d\n", ifindex))
		r.f.Files[nb+"/address"] = []byte("02:00:5e:10:20:30\n")
		r.f.Files["/sys/class/net/"+iface+"/ifindex"] = []byte(fmt.Sprintf("%d\n", ifindex))
		r.f.Links["/sys/class/net/"+iface] = "../../devices/platform/1e1c0000.xhci/usb1/" + dev + "/" + dev + ":1.2/net/" + iface
		r.f.Files["/proc/sys/net/ipv4/conf/"+iface+"/rp_filter"] = []byte("1\n")
		r.f.Files["/proc/sys/net/ipv6/conf/"+iface+"/disable_ipv6"] = []byte("0\n")
	}
}

// unplug takes the device away (and its netdev).
func (r *rig) unplug(dev string) {
	prefix := SysUSB + "/" + dev + "/"
	for p := range r.f.Files {
		if strings.HasPrefix(p, prefix) {
			if i := strings.Index(p, "/net/"); i >= 0 {
				name := strings.SplitN(p[i+5:], "/", 2)[0]
				delete(r.f.Files, "/sys/class/net/"+name+"/ifindex")
				delete(r.f.Links, "/sys/class/net/"+name)
			}
			delete(r.f.Files, p)
		}
	}
}

// phone is another USB device with a network interface (usb tethering of a phone).
func (r *rig) phone(dev, iface string) {
	base := SysUSB + "/" + dev
	r.f.Files[base+"/idVendor"] = []byte("04e8\n")
	r.f.Files[base+"/idProduct"] = []byte("6863\n")
	r.f.Files[base+"/"+dev+":1.0/net/"+iface+"/ifindex"] = []byte("20\n")
	r.f.Files["/sys/class/net/"+iface+"/ifindex"] = []byte("20\n")
	r.f.Links["/sys/class/net/"+iface] = "../../devices/platform/1e1c0000.xhci/usb1/" + dev + "/" + dev + ":1.0/net/" + iface
}

func (r *rig) cfg(js string) *config.Config {
	r.t.Helper()
	c, err := config.Parse([]byte(js))
	if err != nil {
		r.t.Fatal(err)
	}
	return c
}

// pass runs a pass and its background work.
func (r *rig) pass(c *config.Config) Result {
	res := r.m.Pass(c, true)
	r.q.drain()
	return res
}

func (r *rig) link(id string) LinkStatus {
	for _, l := range r.m.Status(nil).Links {
		if l.ID == id {
			return l
		}
	}
	r.t.Fatalf("no link %s", id)
	return LinkStatus{}
}

func (r *rig) calls() string { return strings.Join(r.f.Calls, "\n") }

func (r *rig) has(prefix string) bool { return r.f.HasCall(prefix) }

// cfgWith is a config with Home 192.168.10.0/24 and the given usbLinks JSON.
func cfgWith(links string, groupExtra string) string {
	return `{"ssid":"SegAP","channel":6,"bssid":"02:00:00:00:00:01","groups":[` +
		`{"id":"g1","name":"Home","password":"password-g1","gateway":"192.168.10.1","prefix":24,"dhcpStart":"192.168.10.100",` +
		`"dhcpEnd":"192.168.10.200","dns1":"1.1.1.1","dns2":"8.8.8.8"` + groupExtra + `}],"usbLinks":[` + links + `]}`
}

func rc32Link(id, serial string, extra string) string {
	return `{"id":"` + id + `","name":"Board ` + id + `","serial":"` + serial + `","mode":"RC32_ROUTER","gateway":"10.48.1.1","prefix":24,` +
		`"peerIp":"10.48.1.2","remoteSubnets":["192.168.150.0/24"]` + extra + `}`
}

func phoneLink(id, serial string, extra string) string {
	return `{"id":"` + id + `","name":"Board ` + id + `","serial":"` + serial + `","mode":"PHONE_ROUTER","gateway":"10.48.1.1","prefix":24,` +
		`"peerIp":"10.48.1.2","internet":true,"remoteSubnets":["192.168.150.0/24"]` + extra + `}`
}
