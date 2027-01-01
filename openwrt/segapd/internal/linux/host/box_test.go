package host

import (
	"errors"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func TestMain(m *testing.M) {
	sleep = func(time.Duration) {}
	os.Exit(m.Run())
}

// box is the fake system with the parts of a kernel, NetworkManager, udev and iptables that this package relies on. It
// can fail its n-th call, before or after the call had its effect (a command that was killed after its work).
type box struct {
	*system.Fake
	t      *testing.T
	calls  int
	failAt int    // 1: the first call from arm on; 0: none
	after  bool   // the failing call has its effect
	broke  string // the call that failed

	country  string
	refuse   bool // the kernel ignores a country
	iwDev    string
	power    map[string]string   // interface -> power save
	stubborn map[string]bool     // NetworkManager keeps this interface although its files say otherwise
	told     map[string]string   // nmcli device set
	noNM     bool                // it doesn't run
	noDBus   bool                // nor does D-Bus
	udevSays map[string]bool     // interface: NM_UNMANAGED as of its last event
	ipt      map[string]*filter  // by variant
	nft      string              // JSON of other nft tables ("{...}, " each)
	silent   map[string]bool     // gateways that answer neither pings nor ARP
	quiet    map[string][]string // gateways that ignore pings: the neighbour's states
	asked    map[string][]string // and what they are after the kernel was told to ask
	noPing   bool                // the program isn't installed
	wayTo    map[string]string   // address -> the interface its packets leave by, if not eth0
	ss, ssu  string
	addrs    []string // JSON objects
	routes4  []string
	routes6  []string
	active   string // systemctl is-active
	prefs    string // tailscale debug prefs
	state    string // systemctl is-system-running
	hostapds string // systemctl list-units hostapd@*
}

type filter struct {
	policy map[string]string
	order  []string
	rules  map[string][]string
}

func newFilter(in, fwd string) *filter {
	return &filter{policy: map[string]string{"INPUT": in, "FORWARD": fwd, "OUTPUT": "ACCEPT"}, rules: map[string][]string{}}
}

func newBox(t *testing.T) *box {
	b := &box{Fake: system.NewFake(), t: t, country: "00", power: map[string]string{}, stubborn: map[string]bool{},
		told: map[string]string{}, udevSays: map[string]bool{}, ipt: map[string]*filter{}, silent: map[string]bool{},
		quiet: map[string][]string{}, active: "inactive\ninactive\ninactive\n", state: "running"}
	b.Files["/proc/uptime"] = []byte("100.00 50.00\n")
	b.Files[forwardPath] = []byte("0\n")
	b.Files[confDir+"/all/accept_redirects"] = []byte("1\n")
	b.Files[confDir+"/all/rp_filter"] = []byte("0\n")
	b.Files[confDir+"/default/forwarding"] = []byte("0\n")
	b.iface("lo", 1, "")
	b.iface("eth0", 2, "02:00:00:00:00:02")
	b.iface("wlan0", 3, "02:00:00:00:00:03")
	b.Files[sysNet+"/eth0/device/uevent"] = nil
	b.Files[sysNet+"/eth0/carrier"] = []byte("1\n")
	b.Files[sysNet+"/wlan0/phy80211/macaddress"] = []byte("02:00:00:00:00:03\n")
	return b
}

func (b *box) iface(name string, index int, mac string) {
	b.Files[sysNet+"/"+name+"/ifindex"] = []byte(fmt.Sprintln(index))
	b.Files[sysNet+"/"+name+"/address"] = []byte(mac + "\n")
	b.Files[confDir+"/"+name+"/forwarding"] = append([]byte{}, b.Files[confDir+"/default/forwarding"]...)
	b.Files[confDir+"/"+name+"/rp_filter"] = []byte("0\n")
}

func (b *box) gone(name string) {
	for p := range b.Files {
		if strings.HasPrefix(p, sysNet+"/"+name+"/") || strings.HasPrefix(p, confDir+"/"+name+"/") {
			delete(b.Files, p)
		}
	}
}

func (b *box) arm(n int, after bool) { b.calls, b.failAt, b.after = 0, n, after }

var errInjected = errors.New("injected failure: exit status 99")

// step counts a call; skip: it fails without an effect, err: what it returns.
func (b *box) step(what string) (skip bool, err error) {
	if strings.Contains(what, "/sys/bus/usb/") {
		return false, nil // usb.ScanUSB hides these: a board it can't read isn't there
	}
	b.calls++
	if b.failAt != 0 && b.calls == b.failAt {
		b.broke = what
		return !b.after, errInjected
	}
	return false, nil
}

func (b *box) val(path string) string { return strings.TrimSpace(string(b.Files[path])) }

func (b *box) ReadFile(path string) ([]byte, error) {
	if _, err := b.step("read " + path); err != nil {
		return nil, err
	}
	return b.Fake.ReadFile(path)
}

func (b *box) ListDir(path string) ([]string, error) {
	if _, err := b.step("list " + path); err != nil {
		return nil, err
	}
	return b.Fake.ListDir(path)
}

func (b *box) Remove(path string) error {
	skip, err := b.step("remove " + path)
	if !skip {
		_ = b.Fake.Remove(path)
	}
	return err
}

func (b *box) WriteFile(path string, data []byte) error {
	skip, err := b.step("write " + path)
	if skip {
		return err
	}
	if strings.HasPrefix(path, "/proc/") {
		if _, ok := b.Files[path]; !ok {
			_, err := b.Fake.ReadFile(path)
			return err
		}
	}
	changed := b.val(path) != strings.TrimSpace(string(data))
	_ = b.Fake.WriteFile(path, data)
	if path == forwardPath && changed { // net/ipv4/devinet.c: inet_forward_change
		on := strings.TrimSpace(string(data))
		b.Files[confDir+"/all/accept_redirects"] = []byte(map[string]string{"0": "1", "1": "0"}[on])
		for p := range b.Files {
			if strings.HasPrefix(p, confDir+"/") && strings.HasSuffix(p, "/forwarding") {
				b.Files[p] = []byte(on)
			}
		}
	}
	return err
}

func (b *box) Exec(argv ...string) error {
	line := strings.Join(argv, " ")
	skip, err := b.step("exec " + line)
	if skip {
		return err
	}
	if e := b.effect(argv); e != nil {
		return e
	}
	return err
}

func (b *box) effect(argv []string) error {
	line := strings.Join(argv, " ")
	switch {
	case strings.HasPrefix(line, "iw reg set "):
		if !b.refuse {
			b.country = argv[3]
		}
	case argv[0] == "iw" && argv[3] == "set":
		b.power[argv[2]] = argv[5]
	case line == "nmcli general reload conf" && b.noDBus:
		return errors.New("nmcli: exit status 1: Error: failed to reload: Could not connect: No such file or directory")
	case line == "nmcli general reload conf" && b.noNM:
		return errors.New("nmcli: exit status 1: Error: failed to reload: NetworkManager is not running")
	case argv[0] == "nmcli" && b.noNM:
		return errors.New("nmcli: exit status 8: Error: NetworkManager is not running.")
	case line == "nmcli general reload conf":
	case strings.HasPrefix(line, "nmcli device set "):
		b.told[argv[3]] = argv[5]
	case line == "networkctl reload":
		return errors.New("networkctl: exit status 1: systemd-networkd is not running, not reloading") // that is netbox
	case argv[0] == "ip" && argv[2] == "neigh" && argv[3] == "change" && strings.HasSuffix(line, " nud probe"):
		b.quiet[argv[4]] = append([]string{"PROBE"}, b.asked[argv[4]]...)
	case line == "udevadm control --reload", strings.HasPrefix(line, "chmod a+rx "):
	case strings.HasPrefix(line, "udevadm trigger --action=change --settle "):
		for _, p := range argv[4:] {
			if dev, ok := strings.CutPrefix(p, sysNet+"/"); ok {
				b.udevSays[dev] = strings.Contains(string(b.Files[BoardFile]), "02000000000A")
			}
		}
	default:
		b.t.Errorf("unknown command: %s", line)
	}
	return nil
}

// managed is NetworkManager's view of an interface.
func (b *box) managed(dev string) bool {
	if v := b.told[dev]; v != "" {
		return v == "yes"
	}
	if b.stubborn[dev] {
		return true
	}
	mac := b.val(sysNet + "/" + dev + "/phy80211/macaddress")
	return !(mac != "" && strings.Contains(string(b.Files[RadioFile]), "mac:"+mac)) && !b.udevSays[dev]
}

func (b *box) ExecInput(stdin string, argv ...string) error {
	skip, err := b.step("exec " + strings.Join(argv, " "))
	if skip {
		return err
	}
	v := strings.TrimSuffix(strings.TrimPrefix(argv[0], "iptables-"), "-restore")
	f := b.ipt[v]
	if f == nil || !contains(argv, "--noflush") {
		b.t.Fatalf("%v: no such table, or everything would be flushed", argv)
	}
	if e := f.restore(stdin); e != nil {
		b.t.Errorf("%v\n%s", e, stdin)
		return e
	}
	return err
}

// restore is iptables-restore --noflush: all or nothing.
func (f *filter) restore(text string) error {
	n := &filter{policy: f.policy, order: append([]string{}, f.order...), rules: map[string][]string{}}
	for k, v := range f.rules {
		n.rules[k] = append([]string{}, v...)
	}
	lines := strings.Split(strings.TrimSpace(text), "\n")
	if lines[0] != "*filter" || lines[len(lines)-1] != "COMMIT" {
		return errors.New("not a filter table")
	}
	for _, l := range lines[1 : len(lines)-1] {
		w := strings.Fields(l)
		if c, ok := strings.CutPrefix(w[0], ":"); ok {
			if !contains(n.order, c) {
				n.order = append(n.order, c)
			}
			delete(n.rules, c)
			continue
		}
		c := w[1]
		if n.policy[c] == "" && !contains(n.order, c) {
			return fmt.Errorf("no chain %s", c)
		}
		switch w[0] {
		case "-A":
			n.rules[c] = append(n.rules[c], strings.Join(w[2:], " "))
		case "-I":
			at := 0
			fmt.Sscan(w[2], &at)
			r := append([]string{}, n.rules[c][:at-1]...)
			n.rules[c] = append(append(r, strings.Join(w[3:], " ")), n.rules[c][at-1:]...)
		case "-D":
			found := false
			for i, r := range n.rules[c] {
				if r == strings.Join(w[2:], " ") {
					n.rules[c] = append(append([]string{}, n.rules[c][:i]...), n.rules[c][i+1:]...)
					found = true
					break
				}
			}
			if !found {
				return fmt.Errorf("no rule: %s", l)
			}
		case "-F":
			delete(n.rules, c)
		case "-X":
			for _, rs := range n.rules {
				for _, r := range rs {
					if target(r) == c {
						return fmt.Errorf("%s is in use", c)
					}
				}
			}
			for i, x := range n.order {
				if x == c {
					n.order = append(append([]string{}, n.order[:i]...), n.order[i+1:]...)
					break
				}
			}
		default:
			return fmt.Errorf("unknown: %s", l)
		}
	}
	*f = *n
	return nil
}

func (f *filter) String() string {
	var b strings.Builder
	for _, c := range []string{"INPUT", "FORWARD", "OUTPUT"} {
		fmt.Fprintf(&b, "-P %s %s\n", c, f.policy[c])
	}
	for _, c := range f.order {
		fmt.Fprintf(&b, "-N %s\n", c)
	}
	var chains []string
	for c := range f.rules {
		chains = append(chains, c)
	}
	sort.Strings(chains)
	for _, c := range chains {
		for _, r := range f.rules[c] {
			fmt.Fprintf(&b, "-A %s %s\n", c, r)
		}
	}
	return b.String()
}

func (b *box) Query(argv ...string) (string, error) {
	if _, err := b.step("query " + strings.Join(argv, " ")); err != nil {
		return "", err
	}
	line := strings.Join(argv, " ")
	list := func(l []string) (string, error) { return "[" + strings.Join(l, ",") + "]", nil }
	switch {
	case line == "iw reg get":
		return "global\ncountry " + b.country + ": DFS-UNSET\n\t(2402 - 2472 @ 40), (6, 20), (N/A)\n\nphy#1 (self-managed)\ncountry US: DFS-FCC\n", nil
	case line == "iw dev":
		return b.iwDev, nil
	case argv[0] == "iw" && argv[3] == "get":
		if b.power[argv[2]] == "" {
			return "", errors.New("exit status 161: command failed: Operation not supported (-95)")
		}
		return "Power save: " + b.power[argv[2]] + "\n", nil
	case strings.HasPrefix(line, "nmcli -g GENERAL.STATE device show "):
		if b.noDBus {
			return "", errors.New("exit status 1: Error: Could not create NMClient object: Could not connect: No such file or directory.")
		}
		if b.noNM {
			return "", errors.New("exit status 8: Error: NetworkManager is not running.")
		}
		if b.managed(argv[len(argv)-1]) {
			return "100 (verbunden)\n", nil
		}
		return "10 (nicht verwaltet)\n", nil
	case line == "nft -j -t list ruleset":
		return b.nftJSON(), nil
	case line == "iptables-nft -S":
		return b.ipt["nft"].String(), nil
	case line == "iptables-legacy -w 5 -S":
		return b.ipt["legacy"].String(), nil
	case line == "systemctl is-active NetworkManager.service systemd-networkd.service":
		if b.noNM || b.noDBus {
			return "inactive\ninactive\n", errors.New("exit status 3")
		}
		return "active\ninactive\n", errors.New("exit status 3")
	case strings.HasPrefix(line, "systemctl list-units ") && strings.HasSuffix(line, " hostapd@*.service"):
		return b.hostapds, nil
	case strings.HasPrefix(line, "systemctl list-units "):
		return "", nil
	case strings.HasPrefix(line, "stat -c %a "):
		return "755\n", nil
	case strings.HasPrefix(line, "systemctl is-active "):
		return b.active, errors.New("exit status 3")
	case line == "systemctl is-system-running":
		return b.state + "\n", nil
	case line == "tailscale debug prefs":
		if b.prefs == "" {
			return "", errors.New("exit status 1")
		}
		return b.prefs, nil
	case line == "ss -H -ulnp sport = :67":
		return b.ssu, nil
	case line == "ss -H -tanp":
		return b.ss, nil
	case line == "ip -j addr show":
		return list(b.addrs)
	case line == "ip -j -4 route show table main default":
		return list(b.routes4)
	case line == "ip -j -6 route show table main default":
		return list(b.routes6)
	case strings.HasPrefix(line, "ip -j -4 route get "):
		dev := b.wayTo[argv[5]]
		if dev == "" {
			dev = "eth0"
		}
		return `[{"dst":"` + argv[5] + `","dev":"` + dev + `","flags":[],"uid":0,"cache":[]}]`, nil
	case argv[0] == "ping" && b.noPing:
		return "", errors.New(`ping: exec: "ping": executable file not found in $PATH: `)
	case argv[0] == "ping":
		gw := argv[len(argv)-1]
		if b.silent[gw] || b.quiet[gw] != nil {
			return "", errors.New("ping: exit status 1: ")
		}
		return "1 received", nil
	case strings.HasPrefix(line, "ip -j -s -4 neigh show to ") || strings.HasPrefix(line, "ip -j -s -6 neigh show to "):
		st := b.quiet[argv[7]]
		if len(st) == 0 {
			return `[{"dst":"` + argv[7] + `","used":7,"confirmed":60,"updated":1,"probes":6,"state":["FAILED"]}]`, nil
		}
		if len(st) > 1 {
			b.quiet[argv[7]] = st[1:]
		}
		state, ago, _ := strings.Cut(st[0], " ") // "REACHABLE 30": the last sign of life was 30 seconds ago
		if ago == "" {
			ago = "0"
		}
		return `[{"dst":"` + argv[7] + `","used":0,"confirmed":` + ago + `,"updated":1,"probes":1,"state":["` + state + `"]}]`, nil
	}
	b.t.Errorf("unknown question: %s", line)
	return "", errors.New("unknown")
}

// nftJSON: the nft variant's table shows up in nft too.
func (b *box) nftJSON() string {
	out := `{"nftables": [` + b.nft + `{"metainfo": {"version": "1.1.3"}}`
	if f := b.ipt["nft"]; f != nil {
		for _, c := range []string{"INPUT", "FORWARD"} {
			out += `, {"chain": {"family": "ip", "table": "filter", "name": "` + c + `", "handle": 1, "type": "filter", "hook": "` + strings.ToLower(c) +
				`", "prio": 0, "policy": "` + strings.ToLower(f.policy[c]) + `"}}`
		}
	}
	return out + "]}"
}

// snapshot is everything on the device that must be the same again: files (without SegAP's own in /run), and what the
// commands change.
func (b *box) all() map[string]string {
	out := map[string]string{"country": b.country, "power": fmt.Sprint(b.power)}
	for p, d := range b.Files {
		if !strings.HasPrefix(p, "/run/segap/") && !strings.HasPrefix(p, "/run/segap-root/") {
			out[p] = strings.TrimSpace(string(d))
		}
	}
	for v, f := range b.ipt {
		out["iptables "+v] = f.String()
	}
	for _, dev := range []string{"eth0", "wlan0", "wlan1", "eth1"} {
		out["managed "+dev] = fmt.Sprint(b.managed(dev))
	}
	return out
}

func same(t *testing.T, what string, got, want map[string]string) {
	t.Helper()
	if reflect.DeepEqual(got, want) {
		return
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s: %s = %q, want %q", what, k, got[k], v)
		}
	}
	for k, v := range got {
		if _, ok := want[k]; !ok {
			t.Errorf("%s: %s = %q is new", what, k, v)
		}
	}
}

// everyFailure runs f on a fresh box, failing its n-th call for every n, before and after the call's effect. When f
// returns an error the box must be as it was; when it does not, f must have done its work (done). Then back puts
// everything back.
func everyFailure(t *testing.T, make func(*testing.T) *box, f func(*box) error, done func(*box) string, back func(*box) error) {
	t.Helper()
	failed := 0
	for _, after := range []bool{false, true} {
		for n := 1; ; n++ {
			b := make(t)
			before := b.all()
			b.arm(n, after)
			err := f(b)
			reached := b.calls >= n
			b.arm(0, false)
			what := fmt.Sprintf("call %d fails (its effect: %v)", n, after)
			what += ": " + b.broke
			if err != nil {
				failed++
				same(t, what, b.all(), before)
			} else if s := done(b); s != "" {
				t.Errorf("%s: no error, but %s", what, s)
			}
			// It is tried again after a failure.
			if err != nil {
				if err := f(b); err != nil {
					t.Errorf("%s: the second try: %v", what, err)
				} else if s := done(b); s != "" {
					t.Errorf("%s: after the second try %s", what, s)
				}
			}
			for i := 0; i < 2; i++ {
				if err := back(b); err != nil {
					t.Errorf("%s: put back (%d): %v", what, i, err)
				}
				same(t, what+", put back", b.all(), before)
			}
			if t.Failed() {
				t.FailNow()
			}
			if !reached {
				break
			}
		}
	}
	if failed == 0 {
		t.Error("no failure was injected")
	}
}
