package host

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

func addrJSON(index int, dev, mac string, addrs ...string) string {
	var list []string
	for _, a := range addrs {
		fam := "inet"
		if strings.Contains(a, ":") {
			fam = "inet6"
		}
		list = append(list, `{"family":"`+fam+`","local":"`+a+`","prefixlen":24,"valid_life_time":4294967295}`)
	}
	return fmt.Sprintf(`{"ifindex":%d,"ifname":"%s","address":"%s","addr_info":[%s]}`, index, dev, mac, strings.Join(list, ","))
}

const (
	lo     = `{"ifindex":1,"ifname":"lo","address":"00:00:00:00:00:00","addr_info":[{"family":"inet","local":"127.0.0.1","valid_life_time":4294967295}]}`
	viaEth = `{"dst":"default","gateway":"192.0.2.1","dev":"eth0","protocol":"dhcp","metric":100,"flags":[]}`
	viaWl  = `{"dst":"default","gateway":"198.51.100.1","dev":"wlan0","protocol":"dhcp","metric":600,"flags":[]}`
	via6   = `{"dst":"default","gateway":"fe80::1","dev":"eth0","protocol":"ra","metric":100,"flags":[]}`
	via6wl = `{"dst":"default","gateway":"fe80::2","dev":"wlan0","protocol":"ra","metric":600,"flags":[]}`
)

// homeBox: a cable and the home Wi-Fi, both with a gateway, and three people on it.
func homeBox(t *testing.T) *box {
	b := newBox(t)
	b.addrs = []string{lo, addrJSON(2, "eth0", "02:00:00:00:00:02", "192.0.2.10", "2001:db8::10", "fe80::10"), addrJSON(3, "wlan0", "02:00:00:00:00:03", "198.51.100.10")}
	b.routes4 = []string{viaEth, viaWl}
	b.routes6 = []string{via6}
	b.ss = `LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=700,fd=3))
LISTEN 0 4096 *:9443 *:* users:(("segapd",pid=800,fd=9))
ESTAB 0 0 192.0.2.10:22 192.0.2.50:51514 users:(("sshd-session",pid=912,fd=7),("sshd-session",pid=900,fd=7))
ESTAB 0 0 [::ffff:198.51.100.10]:9443 [::ffff:198.51.100.51]:51515 users:(("segapd",pid=800,fd=12))
ESTAB 0 0 [fe80::10]%eth0:2222 [fe80::50]:51516 users:(("sshd-session",pid=913,fd=7))
ESTAB 0 0 198.51.100.10:40000 203.0.113.5:443 users:(("segapd",pid=800,fd=13))
ESTAB 0 0 127.0.0.1:22 127.0.0.1:51517 users:(("sshd-session",pid=914,fd=7))
ESTAB 0 0 192.0.2.10:80 192.0.2.50:51518 users:(("nginx",pid=915,fd=7))
`
	return b
}

func (b *box) route(list *[]string, r string, on bool) {
	var out []string
	for _, x := range *list {
		if x != r {
			out = append(out, x)
		}
	}
	if on {
		out = append(out, r)
	}
	*list = out
}

func TestReadRoutes(t *testing.T) {
	b := homeBox(t)
	b.routes4 = append(b.routes4, strings.Replace(viaEth, "100", "900", 1), `{"dst":"default","gateway":"198.18.1.2","dev":"sg1","flags":[]}`)
	b.addrs = append(b.addrs, addrJSON(40, "sg1", "02:00:00:00:00:40", "198.18.1.1"))
	b.country = "DE"
	r, err := ReadRoutes(b)
	if err != nil {
		t.Fatal(err)
	}
	eth := Link{Dev: "eth0", Index: 2, MAC: "02:00:00:00:00:02", Kind: "cable"}
	wl := Link{Dev: "wlan0", Index: 3, MAC: "02:00:00:00:00:03", Kind: "wifi"}
	want := Routes{
		Defaults: []Default{{eth, false, "192.0.2.1", true, true}, {wl, false, "198.51.100.1", true, true}, {eth, true, "fe80::1", true, true}},
		Locals:   []Local{{eth, "192.0.2.10", "SSH"}, {wl, "198.51.100.10", "the web page"}, {eth, "fe80::10", "SSH"}},
		Country:  "DE",
	}
	if !reflect.DeepEqual(r, want) {
		t.Errorf("got  %+v\nwant %+v", r, want)
	}
	if r.Empty() || !(Routes{Country: "DE"}).Empty() {
		t.Error("Empty")
	}
	if w := r.Without("wlan0"); len(w.Defaults) != 2 || len(w.Locals) != 2 || w.Country != "DE" {
		t.Errorf("without wlan0: %+v", w)
	}
}

func TestReadRoutesWhatWorks(t *testing.T) {
	works := func(b *box) string {
		r, err := ReadRoutes(b)
		if err != nil {
			t.Fatal(err)
		}
		out := ""
		for _, d := range r.Defaults {
			out += fmt.Sprintf("%s %v ", d.Gateway, d.Works)
		}
		return strings.TrimSpace(out)
	}
	b := homeBox(t)
	b.routes6 = nil
	b.silent["192.0.2.1"] = true
	b.quiet["198.51.100.1"] = []string{"STALE", "DELAY", "PROBE", "REACHABLE"}
	if got := works(b); got != "192.0.2.1 false 198.51.100.1 true" {
		t.Error(got)
	}
	b.quiet["198.51.100.1"] = []string{"INCOMPLETE"}
	b.silent["192.0.2.1"] = false
	b.Files[sysNet+"/eth0/carrier"] = []byte("0\n")
	if got := works(b); got != "192.0.2.1 false 198.51.100.1 false" {
		t.Error(got)
	}
	// A tunnel without a gateway, two next hops, an IPv6 gateway of an IPv4 route.
	b = homeBox(t)
	b.Files[sysNet+"/wg0/type"] = []byte("65534\n")
	b.addrs = append(b.addrs, addrJSON(5, "wg0", "", "203.0.113.2"))
	b.routes4 = []string{`{"dst":"default","dev":"wg0","scope":"link","flags":[]}`,
		`{"dst":"default","nexthops":[{"gateway":"192.0.2.1","dev":"eth0","weight":1,"flags":[]},{"via":{"family":"inet6","host":"fe80::2"},"dev":"wlan0","weight":1,"flags":[]}]}`}
	b.routes6 = nil
	if got := works(b); got != "true 192.0.2.1 true fe80::2 true" {
		t.Error(got)
	}
}

// clock drives a guard as the daemon does: once a second.
type clock struct {
	b   *box
	g   *Guard
	now time.Time
}

func watch(t *testing.T, b *box, d time.Duration) *clock {
	t.Helper()
	c := &clock{b: b, now: time.Unix(1e6, 0)}
	c.g = &Guard{Sys: b, Now: func() time.Time { return c.now }}
	r, err := RoutesBefore(b)
	if err != nil {
		t.Fatal(err)
	}
	c.g.Open(r, d)
	return c
}

// run lets n seconds pass and returns the first verdict against the change, and when it came.
func (c *clock) run(n int) (string, int) {
	for i := 1; i <= n; i++ {
		c.now = c.now.Add(time.Second)
		up, _ := uptime(c.b)
		c.b.Files["/proc/uptime"] = []byte(fmt.Sprintf("%.2f 1.0\n", up+1))
		if ok, reason := c.g.Check(); !ok {
			return reason, i
		}
	}
	return "", 0
}

func TestGuard(t *testing.T) {
	replug := func(b *box, in bool) {
		b.Files[sysNet+"/eth0/carrier"] = []byte(map[bool]string{true: "1\n", false: "0\n"}[in])
	}
	dropEth := func(b *box) {
		b.route(&b.routes4, viaEth, false)
		b.route(&b.routes6, via6, false)
		b.addrs[1] = addrJSON(2, "eth0", "02:00:00:00:00:02")
	}
	backEth := func(b *box) {
		b.route(&b.routes4, viaEth, true)
		b.route(&b.routes6, via6, true)
		b.addrs[1] = addrJSON(2, "eth0", "02:00:00:00:00:02", "192.0.2.10", "2001:db8::10", "fe80::10")
	}
	for name, tc := range map[string]struct {
		first  func(*box) // right after the change
		sec    int        // then after so many seconds
		then   func(*box)
		want   string // in the reason; "": the change is good
		lo, hi int    // seconds until the verdict, counted from the last change
	}{
		"all well": {first: func(b *box) {}},
		"another metric": {first: func(b *box) {
			b.routes4 = []string{strings.Replace(viaEth, `"metric":100`, `"metric":20100`, 1), viaWl}
		}},
		"no metric": {first: func(b *box) { b.routes4 = []string{strings.Replace(viaEth, `"metric":100,`, "", 1), viaWl} }},
		"a second uplink": {first: func(b *box) {
			b.addrs = append(b.addrs, addrJSON(6, "usb0", "02:00:00:00:00:06", "203.0.113.9"))
			b.routes4 = append([]string{`{"dst":"default","gateway":"203.0.113.1","dev":"usb0","flags":[]}`}, b.routes4...)
		}},
		"the second uplink goes again": {first: func(b *box) {
			b.addrs = append(b.addrs, addrJSON(6, "usb0", "02:00:00:00:00:06", "203.0.113.9"))
		}, sec: 10, then: func(b *box) { b.addrs = b.addrs[:3] }},
		"the cable's route is gone": {first: func(b *box) { b.route(&b.routes4, viaEth, false) }, want: "192.0.2.1 (eth0) is gone", lo: 3, hi: 6},
		"the Wi-Fi's route is gone": {first: func(b *box) { b.route(&b.routes4, viaWl, false) }, want: "198.51.100.1 (wlan0) is gone", lo: 3, hi: 6},
		"the IPv6 route is gone":    {first: func(b *box) { b.route(&b.routes6, via6, false) }, want: "fe80::1 (eth0) is gone", lo: 3, hi: 6},
		"gone at the end":           {first: func(b *box) {}, sec: 59, then: func(b *box) { b.route(&b.routes4, viaWl, false) }, want: "is gone", lo: 3, hi: 6},
		"a route set anew": {first: func(b *box) { b.route(&b.routes4, viaWl, false) }, sec: 2, then: func(b *box) {
			b.route(&b.routes4, viaWl, true)
		}},
		"another gateway": {first: func(b *box) {
			b.routes4 = []string{viaEth, strings.Replace(viaWl, "198.51.100.1", "198.51.100.254", 1)}
		}, want: "198.51.100.1 (wlan0) is gone", lo: 3, hi: 6},
		"the gateway is silent":            {first: func(b *box) { b.silent["198.51.100.1"] = true }, want: "has not answered for 2", lo: 20, hi: 26},
		"the IPv6 gateway is silent":       {first: func(b *box) { b.silent["fe80::1"] = true }, want: "fe80::1", lo: 20, hi: 26},
		"silent from the 55th second":      {first: func(b *box) {}, sec: 55, then: func(b *box) { b.silent["192.0.2.1"] = true }, want: "192.0.2.1", lo: 20, hi: 27},
		"silent for 15 seconds":            {first: func(b *box) { b.silent["192.0.2.1"] = true }, sec: 15, then: func(b *box) { b.silent["192.0.2.1"] = false }},
		"it ignores pings, but ARP not":    {first: func(b *box) { b.quiet["192.0.2.1"] = []string{"STALE", "DELAY", "DELAY", "PROBE", "REACHABLE"} }},
		"it ignores pings and then is off": {first: func(b *box) { b.quiet["192.0.2.1"] = []string{"REACHABLE", "STALE", "INCOMPLETE"} }, want: "has not answered", lo: 20, hi: 35},
		// The kernel takes the last sign of life for good for up to 45 seconds.
		"silent, and the kernel doesn't know yet": {first: func(b *box) {
			b.quiet["192.0.2.1"] = []string{"REACHABLE 3", "REACHABLE 8"}
			b.asked = map[string][]string{"192.0.2.1": {"FAILED"}}
		}, want: "has not answered", lo: 20, hi: 32},
		// A cable and Wi-Fi to the same router: the answers to the pings come in by the other one.
		"pings get lost, but it is there": {first: func(b *box) {
			b.quiet["192.0.2.1"] = []string{"REACHABLE 8"}
			b.asked = map[string][]string{"192.0.2.1": {"REACHABLE 1", "REACHABLE 8"}}
		}},
		"it stops answering pings, but is in use": {first: func(b *box) { b.quiet["192.0.2.1"] = []string{"REACHABLE 2"} }},
		"the address of an SSH session": {first: func(b *box) {
			b.addrs[2] = addrJSON(3, "wlan0", "02:00:00:00:00:03", "198.51.100.77")
		}, want: "the address 198.51.100.10 (wlan0) is gone, over which the web page was in use", lo: 3, hi: 6},
		"an address nobody uses": {first: func(b *box) {
			b.addrs[1] = addrJSON(2, "eth0", "02:00:00:00:00:02", "192.0.2.10", "fe80::10")
		}},
		"the cable is pulled":           {first: func(b *box) { replug(b, false); dropEth(b) }},
		"pulled, the route still there": {first: func(b *box) { replug(b, false); b.silent["192.0.2.1"] = true }},
		"pulled and in again":           {first: func(b *box) { replug(b, false); dropEth(b) }, sec: 10, then: func(b *box) { replug(b, true) }, want: "is gone", lo: 20, hi: 24},
		// A second radio can take the power of the hub that the cable's adapter is on, too.
		"the cable adapter vanishes": {first: func(b *box) { b.gone("eth0"); dropEth(b); b.addrs = []string{lo, b.addrs[2]} },
			want: "192.0.2.1 (eth0) is gone", lo: 20, hi: 24},
		"the cable is pulled, then its adapter": {first: func(b *box) { replug(b, false); dropEth(b) }, sec: 10, then: func(b *box) {
			b.gone("eth0")
			b.addrs = []string{lo, b.addrs[2]}
		}},
		"a network of SegAP takes the home network": {first: func(b *box) { b.wayTo = map[string]string{"192.0.2.1": "br-sg-g1"} },
			want: "same addresses", lo: 1, hi: 8},
		"it has the gateway's own address": {first: func(b *box) { b.wayTo = map[string]string{"198.51.100.1": "lo"} },
			want: "same addresses", lo: 1, hi: 8},
		"two uplinks in one network": {first: func(b *box) { b.wayTo = map[string]string{"198.51.100.1": "eth0"} }},
		"the cable is in, the port is off": {first: func(b *box) {
			delete(b.Files, sysNet+"/eth0/carrier")
			dropEth(b)
		}, want: "is gone", lo: 3, hi: 6},
		"the Wi-Fi adapter vanishes": {first: func(b *box) {
			b.gone("wlan0")
			b.route(&b.routes4, viaWl, false)
			b.addrs = b.addrs[:2]
		}, want: "wlan0", lo: 3, hi: 6},
		"the Wi-Fi lost its access point": {first: func(b *box) {
			b.Files[sysNet+"/wlan0/carrier"] = []byte("0\n")
			b.silent["198.51.100.1"] = true
		}, want: "has not answered", lo: 20, hi: 26},
	} {
		b := homeBox(t)
		c := watch(t, b, GuardWindow)
		tc.first(b)
		if tc.then != nil {
			if reason, _ := c.run(tc.sec); reason != "" {
				t.Errorf("%s: too early: %s", name, reason)
				continue
			}
			tc.then(b)
		}
		reason, at := c.run(100)
		if tc.want == "" {
			if reason != "" {
				t.Errorf("%s: %s", name, reason)
			}
			if c.g.Left() != 0 || b.Files[RoutesFile] != nil {
				t.Errorf("%s: the window never closed (%v)", name, c.g.Left())
			}
			continue
		}
		if !strings.Contains(reason, tc.want) || at < tc.lo || at > tc.hi {
			t.Errorf("%s: %q after %d s, want %q after %d to %d", name, reason, at, tc.want, tc.lo, tc.hi)
		}
		if ok, _ := c.g.Check(); ok || c.g.Left() == 0 {
			t.Errorf("%s: the verdict doesn't last", name)
		}
	}
	// It never answered a ping: then the kernel's word is all there is.
	b := homeBox(t)
	b.quiet["192.0.2.1"] = []string{"REACHABLE 40"}
	c := watch(t, b, GuardWindow)
	if reason, _ := c.run(100); reason != "" {
		t.Error(reason)
	}
	// Pulled and in again, with its address back after 8 seconds.
	b = homeBox(t)
	c = watch(t, b, GuardWindow)
	replug(b, false)
	dropEth(b)
	c.run(10)
	replug(b, true)
	c.run(8)
	backEth(b)
	if reason, _ := c.run(100); reason != "" {
		t.Error(reason)
	}
}

// The cable adapter comes back under another name, and its old name goes to a new adapter.
func TestGuardNamesSwap(t *testing.T) {
	b := homeBox(t)
	c := watch(t, b, GuardWindow)
	b.gone("eth0")
	for i, n := range []string{"eth0", "eth1"} {
		b.iface(n, 20+i, "")
		b.Files[sysNet+"/"+n+"/device/uevent"] = nil
		b.Files[sysNet+"/"+n+"/carrier"] = []byte("1\n")
	}
	b.addrs[1] = addrJSON(21, "eth1", "02:00:00:00:00:02", "192.0.2.10", "fe80::10")
	b.addrs = append(b.addrs, addrJSON(20, "eth0", "02:00:00:00:00:20"))
	b.routes4[0] = strings.Replace(viaEth, "eth0", "eth1", 1)
	b.routes6[0] = strings.Replace(via6, "eth0", "eth1", 1)
	if reason, _ := c.run(80); reason != "" {
		t.Error(reason)
	}
	// Then its route goes for good.
	c = watch(t, b, GuardWindow)
	b.routes4 = []string{viaWl}
	if reason, _ := c.run(80); !strings.Contains(reason, "eth1") {
		t.Errorf("%q", reason)
	}
}

func TestGuardWindow(t *testing.T) {
	b := homeBox(t)
	c := watch(t, b, GuardWindowCountry)
	if c.g.Left() != 150*time.Second {
		t.Error(c.g.Left())
	}
	c.run(149)
	if c.g.Left() != time.Second {
		t.Error("closed early", c.g.Left())
	}
	c.run(3)
	if c.g.Left() != 0 {
		t.Error("still open", c.g.Left())
	}
	// Commands that fail are no proof of anything, and don't end the window either.
	c = watch(t, b, GuardWindow)
	b.addrs = []string{"{"}
	if reason, _ := c.run(90); reason != "" || c.g.Left() == 0 {
		t.Error(reason, c.g.Left())
	}
	c.g.Close()
	if ok, _ := c.g.Check(); !ok || c.g.Left() != 0 || b.Files[RoutesFile] != nil {
		t.Error("Close")
	}
	// The daemon was busy for a minute, then the first ping is lost.
	b = homeBox(t)
	c = watch(t, b, GuardWindow)
	c.run(1)
	c.now = c.now.Add(50 * time.Second)
	b.silent["192.0.2.1"] = true
	if reason, _ := c.run(5); reason != "" {
		t.Error("judged by one ping:", reason)
	}
}

func TestRoutesSurviveARestart(t *testing.T) {
	b := homeBox(t)
	before, err := RoutesBefore(b)
	if err != nil {
		t.Fatal(err)
	}
	// segapd ends in the middle of the change, which has cut the cable's connection. The next one must not take that
	// for the normal state.
	b.route(&b.routes4, viaEth, false)
	again, err := RoutesBefore(b)
	if err != nil || !reflect.DeepEqual(again, before) {
		t.Errorf("%+v, %v", again, err)
	}
	if !strings.HasPrefix(RoutesFile, platform.RunDir+"/") {
		t.Error(RoutesFile)
	}
	g := &Guard{Sys: b}
	if g.Resume() {
		t.Error("no window was open")
	}
	c := &clock{b: b, now: time.Unix(1e6, 0)}
	open := func() *Guard { return &Guard{Sys: b, Now: func() time.Time { return c.now }} }
	c.g = open()
	c.g.Open(again, GuardWindow)
	c.run(1)
	c.g = open()
	if !c.g.Resume() || c.g.Left() < 58*time.Second || c.g.Left() > 60*time.Second {
		t.Fatal("not resumed", c.g.Left())
	}
	if reason, _ := c.run(10); !strings.Contains(reason, "192.0.2.1 (eth0) is gone") {
		t.Error(reason)
	}
	// Too old to mean anything.
	b.Files["/proc/uptime"] = []byte("9999.0 1.0\n")
	if _, ok, err := LoadRoutes(b); ok || err != nil {
		t.Error("old routes", err)
	}
	if r, err := RoutesBefore(b); err != nil || len(r.Defaults) != 2 {
		t.Errorf("%+v %v", r, err)
	}
	if err := ForgetRoutes(b); err != nil {
		t.Error(err)
	}
	if _, ok, _ := LoadRoutes(b); ok {
		t.Error("not forgotten")
	}
}

// Reading fails as a whole, and changes nothing.
func TestReadRoutesFailsAnywhere(t *testing.T) {
	for n := 1; ; n++ {
		b := homeBox(t)
		before := b.all()
		want, _ := ReadRoutes(b)
		b.arm(n, false)
		got, err := ReadRoutes(b)
		if b.calls < n {
			break
		}
		harmless := strings.Contains(b.broke, "ping ") || strings.Contains(b.broke, "iw reg") || strings.Contains(b.broke, "/carrier") || strings.Contains(b.broke, "/type")
		if err == nil && !harmless {
			t.Errorf("%s: no error: %+v", b.broke, got)
		}
		if err == nil && len(got.Defaults) != len(want.Defaults) {
			t.Errorf("%s: a route is missing", b.broke)
		}
		same(t, b.broke, b.all(), before)
	}
}
