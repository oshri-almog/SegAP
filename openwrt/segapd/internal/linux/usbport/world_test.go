package usbport

import (
	"errors"
	"fmt"
	"io/fs"
	"path"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// board is a board for tests: a fake system with a clock, the kernel's rules for USB gadgets in configfs, and the
// answers of ip, nft and systemctl.
type board struct {
	*system.Fake
	t     *testing.T
	p     *Port
	w     *watcher
	clock float64

	dirs  map[string]bool   // of configfs
	links map[string]string // of configfs
	order []string          // the functions as they were linked
	plugs int               // how often the device came on the cable

	dhcp  string // the settings that dnsmasq runs with
	pc    *pc    // the computer on the cable, nil for none
	looks int    // how often the port's state was read

	guard    string // the port's table as it is loaded
	nftFails bool   // it takes no table
	onward   bool   // sgfw has the port's zone
	addrs    string // ip -j addr show
	routes   string
	answers  map[string]bool // the hosts on the cable that answer
	known    map[string]bool // what the neighbour table says without asking
	ttyOpen  bool
	watching bool
}

const testMAC = "02:00:00:00:00:01"

func newBoard(t *testing.T) *board {
	b := &board{Fake: system.NewFake(), t: t, clock: 100, dirs: map[string]bool{gadgetRoot: true}, links: map[string]string{},
		answers: map[string]bool{}, known: map[string]bool{},
		addrs:  `[{"ifname":"lo","addr_info":[{"local":"127.0.0.1","prefixlen":8}]},{"ifname":"eth0","addr_info":[{"local":"192.0.2.10","prefixlen":24}]}]`,
		routes: `[{"dst":"default","gateway":"192.0.2.1","dev":"eth0"},{"dst":"192.0.2.0/24","dev":"eth0"}]`}
	b.Dirs[udcDir] = []string{"musb-hdrc.4.auto"}
	for f, v := range map[string]string{
		"/usr/sbin/dnsmasq": "", "/usr/sbin/udhcpc": "", "/etc/machine-id": "0123456789abcdef\n",
		"/proc/sys/kernel/hostname": "board\n", "/proc/device-tree/model": "Test Board\x00",
		"/proc/sys/kernel/random/boot_id": "boot-1\n", "/proc/sys/net/ipv4/ip_forward": "0\n",
		"/etc/resolv.conf": "nameserver 192.0.2.1\n",
		IDFile:             `{"serial":"020000000001"}`,
	} {
		b.Files[f] = []byte(v)
	}
	b.OnQuery, b.OnExec = b.query, b.exec
	b.p = New(b, func(f string, a ...any) { t.Logf("%.0f "+f, append([]any{b.clock}, a...)...) })
	b.p.Version = "1.2.3"
	b.p.Sleep = func(d time.Duration) { b.clock += d.Seconds() }
	b.p.Lock = func(time.Duration) (func(), error) { return func() {}, nil }
	b.p.FreeTTY = func(string) string { b.ttyOpen = false; return "" }
	b.p.Poke = func(ip string) { b.known[ip] = b.answers[ip] }
	b.w = &watcher{p: b.p}
	return b
}

// run lets the watcher work for some seconds.
func (b *board) run(seconds int) {
	for end := b.clock + float64(seconds); b.clock < end; b.clock++ {
		b.w.tick()
		if b.pc != nil {
			b.pc.look(b)
		}
	}
}

// pc is a Windows PC with internet and a home network of its own, as the test on a real board showed it: it asks the
// port's DHCP server when the device comes and then at half of the lease, not when the server changes its mind. What it
// doesn't hear of any more then: a DNS server goes, a gateway and a route stay until the next re-plug.
type pc struct {
	plugs   int
	renew   float64
	gateway string
	metric  int // what it adds to the gateway's metric
	dns     string
	ways    []string
}

func (c *pc) look(b *board) {
	if b.plugs == c.plugs && b.clock < c.renew || b.dhcp == "" {
		return
	}
	if b.plugs != c.plugs {
		*c = pc{plugs: b.plugs}
	}
	c.dns = ""
	for _, l := range strings.Split(b.dhcp, "\n") {
		if v, ok := strings.CutPrefix(l, "dhcp-option=3,"); ok {
			c.gateway = v
		} else if v, ok := strings.CutPrefix(l, "dhcp-option=6,"); ok {
			c.dns = v
		} else if v, ok := strings.CutPrefix(l, "dhcp-option=vendor:MSFT,3,"); ok {
			fmt.Sscanf(v, "%di", &c.metric)
		} else if v, ok := strings.CutPrefix(l, "dhcp-option=121,"); ok {
			for i, f := range strings.Split(v, ",") {
				if i%2 == 0 && !has(c.ways, f) {
					c.ways = append(c.ways, f)
				}
			}
		} else if strings.HasPrefix(l, "dhcp-range=") {
			minutes := 0
			fmt.Sscanf(l[strings.LastIndexByte(l, ',')+1:], "%dm", &minutes)
			c.renew = b.clock + float64(minutes)*30
		}
	}
}

// reboot loses everything that is not on the card.
func (b *board) reboot() {
	for f := range b.Files {
		if strings.HasPrefix(f, "/run/") || strings.HasPrefix(f, sysNet) || inConfigfs(f) {
			delete(b.Files, f)
		}
	}
	b.dirs, b.links, b.order = map[string]bool{gadgetRoot: true}, map[string]string{}, nil
	b.guard, b.watching, b.clock = "", false, 5
	b.Files["/proc/sys/kernel/random/boot_id"] = []byte("boot-2\n")
	b.w = &watcher{p: b.p}
	b.must(b.p.Up())
}

func (b *board) must(err error) {
	b.t.Helper()
	if err != nil {
		b.t.Fatal(err)
	}
}

func (b *board) role(want, addr string) {
	b.t.Helper()
	if l := b.p.Get().State; l.Role != want || l.Address != addr {
		b.t.Fatalf("the port is %s at %q, want %s at %q (%s)", l.Role, l.Address, want, addr, l.Notice)
	}
}

func (b *board) stored(want string) {
	b.t.Helper()
	if c, err := Load(b); err != nil || c.Role != want {
		b.t.Fatalf("stored: %s %v, want %s", c.Role, err, want)
	}
}

func (b *board) lease(name, ip string) {
	b.Files[leaseFile] = []byte("1700000000 02:00:00:00:00:99 " + ip + " " + name + " *\n")
	b.answers[ip] = true
}

func with(role string, change ...func(*Config)) Config {
	c := Default()
	c.Role = role
	for _, f := range change {
		f(&c)
	}
	return c
}

// ---------------------------------------------------------------- system.System

func inConfigfs(p string) bool { return strings.HasPrefix(p, gadgetRoot+"/") }

func (b *board) MkdirAll(p string) error {
	if !inConfigfs(p) {
		return nil
	}
	if b.dirs[p] {
		return nil
	}
	b.Calls = append(b.Calls, "mkdir "+p)
	for d := p; d != gadgetRoot; d = path.Dir(d) {
		b.dirs[d] = true
	}
	switch p {
	case gadget:
		b.dirs[gadget+"/os_desc"] = true
		b.Files[gadget+"/UDC"] = nil
	case acmFunc:
		b.Files[acmFunc+"/protocol"] = []byte("1\n")
	case ncmFunc:
		b.dirs[ncmFunc+"/os_desc/interface.ncm"] = true
	}
	return nil
}

func (b *board) linked(fn string) bool {
	for _, to := range b.links {
		if to == fn {
			return true
		}
	}
	return false
}

func (b *board) WriteFile(p string, data []byte) error {
	if inConfigfs(p) {
		if !b.dirs[path.Dir(p)] {
			return &fs.PathError{Op: "open", Path: p, Err: fs.ErrNotExist}
		}
		if path.Dir(p) == ncmFunc && b.linked(ncmFunc) || p == acmFunc+"/protocol" && b.linked(acmFunc) {
			return &fs.PathError{Op: "write", Path: p, Err: syscall.EBUSY}
		}
		if p == gadget+"/UDC" {
			if v := strings.TrimSpace(string(data)); v != "" {
				if len(b.order) != 2 {
					b.t.Errorf("on the cable with the functions %v", b.order)
				}
				if b.guard == "" {
					b.t.Error("on the cable without a firewall")
				}
				b.plugs++
				b.Files[sysNet+"/"+Dev+"/carrier_up_count"] = []byte("0\n")
				b.Files[sysNet+"/"+Dev+"/statistics/rx_packets"] = []byte("0\n")
				b.Files["/proc/sys/net/ipv4/conf/"+Dev+"/forwarding"] = b.Files["/proc/sys/net/ipv4/ip_forward"]
			}
		}
	}
	return b.Fake.WriteFile(p, data)
}

func (b *board) Readlink(p string) (string, error) {
	if to, ok := b.links[p]; ok {
		return to, nil
	}
	return b.Fake.Readlink(p)
}

func (b *board) Remove(p string) error {
	if !inConfigfs(p) {
		return b.Fake.Remove(p)
	}
	if _, ok := b.links[p]; ok {
		b.Calls = append(b.Calls, "unlink "+p)
		delete(b.links, p)
		for i, f := range b.order {
			if f == path.Base(p) {
				b.order = append(b.order[:i:i], b.order[i+1:]...)
			}
		}
		return nil
	}
	if !b.dirs[p] {
		return nil
	}
	if b.linked(p) {
		return &fs.PathError{Op: "rmdir", Path: p, Err: syscall.EBUSY}
	}
	if p == acmFunc && b.ttyOpen {
		b.t.Fatal("the kernel hangs: the console is removed while a program has it open")
	}
	b.Calls = append(b.Calls, "rmdir "+p)
	if p == ncmFunc {
		if readTrim(b, gadget+"/UDC") != "" {
			b.t.Error("the network part is removed while the device is on the cable")
		}
		for f := range b.Files {
			if strings.HasPrefix(f, sysNet+"/"+Dev+"/") || strings.Contains(f, "/conf/"+Dev+"/") {
				delete(b.Files, f)
			}
		}
	}
	for d := range b.dirs {
		if d == p || strings.HasPrefix(d, p+"/") {
			delete(b.dirs, d)
		}
	}
	for f := range b.Files {
		if strings.HasPrefix(f, p+"/") {
			delete(b.Files, f)
		}
	}
	return nil
}

func (b *board) ReadFile(p string) ([]byte, error) {
	if p == "/proc/uptime" {
		return []byte(fmt.Sprintf("%.2f 1.00\n", b.clock)), nil
	}
	if p == stateFile {
		b.looks++
	}
	if p == udcDir+"/musb-hdrc.4.auto/function" && readTrim(b.Fake, gadget+"/UDC") != "" {
		return []byte("segap\n"), nil
	}
	return b.Fake.ReadFile(p)
}

func (b *board) ListDir(p string) ([]string, error) {
	names, _ := b.Fake.ListDir(p)
	seen := map[string]bool{}
	for _, n := range names {
		seen[n] = true
	}
	for d := range b.dirs {
		if path.Dir(d) == p {
			seen[path.Base(d)] = true
		}
	}
	var out []string
	for n := range seen {
		out = append(out, n)
	}
	sort.Strings(out)
	return out, nil
}

func (b *board) query(argv []string) (string, bool) {
	line := strings.Join(argv, " ")
	switch {
	case line == "ip -j -4 addr show":
		return b.addrs, true
	case line == "ip -j -4 route show table main":
		return b.routes, true
	case line == "nft list chain inet sgusb cable":
		return "", b.guard != ""
	case line == "nft list chain inet sgfw fw_otg":
		return "", b.onward
	case argv[0] == "ping":
		return "", b.answers[argv[len(argv)-1]]
	case strings.HasPrefix(line, "ip neigh show "):
		if b.known[argv[3]] {
			return argv[3] + " lladdr 02:00:00:00:00:99 REACHABLE\n", true
		}
		return argv[3] + " FAILED\n", true
	}
	return "", false
}

func (b *board) exec(argv []string) error {
	line := strings.Join(argv, " ")
	if strings.HasPrefix(line, "systemctl stop ") && strings.Contains(line, unitDHCP) {
		b.dhcp = ""
	}
	switch {
	case strings.HasPrefix(line, "ln -s "):
		b.links[argv[3]] = argv[2]
		if path.Dir(argv[3]) == gadgetConf {
			b.order = append(b.order, path.Base(argv[3]))
		}
	case line == "systemctl restart "+unitDHCP:
		b.dhcp = string(b.Files[dnsmasqConf])
	case strings.HasPrefix(line, "nft -f ") && b.nftFails:
		return errors.New("nft: exit status 1: Error: Could not process rule: Cannot allocate memory")
	case strings.HasPrefix(line, "nft -f "):
		b.guard = string(b.Files[argv[2]])
	case line == "systemctl start "+unitWatch, line == "systemctl start --no-block "+unitWatch:
		b.watching = true
	case strings.HasPrefix(line, "systemctl stop ") && strings.Contains(line, unitWatch):
		b.watching = false
	}
	return nil
}
