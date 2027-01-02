package priv

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
)

// kernel gives the fake device processes: what is started in the background lives until it is killed.
func kernel(p *System, f shut) {
	pids := 4000
	inode, inodes := map[string]int{}, 0 // of what has a second name
	stat := func(pid int, line string) {
		f.Files[fmt.Sprintf("/proc/%d/cmdline", pid)] = []byte(line)
		f.Files[fmt.Sprintf("/proc/%d/stat", pid)] = []byte(fmt.Sprintf("%d (a b) c) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 %d 20 21\n", pid, 100000+pid))
	}
	f.OnSpawn = func(argv []string) int {
		pids++
		line := strings.Join(argv, "\x00") + "\x00"
		if argv[0] == "unshare" {
			line = nsHolder
		}
		stat(pids, line)
		return pids
	}
	f.OnExec = func(argv []string) error {
		switch argv[0] {
		case "kill":
			delete(f.Files, "/proc/"+argv[len(argv)-1]+"/cmdline")
			delete(f.Files, "/proc/"+argv[len(argv)-1]+"/stat")
		case "ln", "mv": // from, to
			from, to := argv[len(argv)-2], argv[len(argv)-1]
			if f.Files[from] == nil {
				return fmt.Errorf("%s: %s: No such file or directory", argv[0], from)
			}
			if inode[from] == 0 {
				inodes++
				inode[from] = inodes
			}
			if argv[0] == "mv" && f.Files[to] != nil && inode[from] == inode[to] {
				return fmt.Errorf("mv: '%s' and '%s' are the same file", from, to) // as Debian's
			}
			f.Files[to], inode[to] = f.Files[from], inode[from]
			if argv[0] == "mv" {
				delete(f.Files, from)
				delete(inode, from)
			}
		}
		return nil
	}
	f.OnQuery = func(argv []string) (string, bool) {
		if argv[0] == "stat" && argv[2] == "%d:%i" {
			out := ""
			for _, name := range argv[3:] {
				out += fmt.Sprintf("1:%d\n", inode[name])
			}
			return out, true
		}
		if argv[0] == "stat" && f.Files[argv[len(argv)-1]] != nil {
			return string(f.Files[argv[len(argv)-1]]) + "\n", true // the made-up files say what they are
		}
		if i := slices.Index(argv, platform.TsNode); i > 0 && argv[0] == "nice" {
			f.Calls = append(f.Calls, strings.Join(argv, " "))
			pids++
			stat(pids, strings.Join(argv[i:], "\x00"))
			return strconv.Itoa(pids) + "\n", true
		}
		return "", false
	}
}

// everyCommand of a node, as a router runs it, works without root: nothing is left that needs /run/netns or SYS_ADMIN.
func TestANodesNamespaceWithoutRoot(t *testing.T) {
	p, h, f := rig()
	kernel(p, f)
	n := render.NewTsNode(&config.Group{ID: "g1", Name: "Home", Gateway: "10.9.1.1", Prefix: 24, ExitNodeIP: "100.101.102.103", Internet: true}, 3,
		&render.TsInfo{RunDir: "/run/segap/ts", Storage: "/var/lib", Daemon: "/usr/sbin/tailscaled", Runner: platform.TsNode, NoLogs: true})
	if p.netnsNames() != nil {
		t.Errorf("%q", p.netnsNames())
	}
	for _, s := range append(n.NetSteps(), n.EtcSteps()...) {
		var err error
		if s.File != "" {
			err = p.WriteFile(s.File, []byte(s.Data))
		} else {
			err = p.Exec(s.Argv...)
		}
		if err != nil {
			t.Fatalf("%+v: %v", s, err)
		}
	}
	pid, err := p.SpawnLow(n.DaemonArgv()...)
	if err != nil || pid != 4002 {
		t.Fatalf("%d %v", pid, err)
	}
	const in = "nsenter --target 4001 --user --net --preserve-credentials -- "
	want := []string{"unshare --user --map-root-user --net sleep infinity &", "ip link add sg3 type veth peer name sg3p netns 4001",
		"ip link set dev sg3 up", in + "ip link set dev lo up", in + "ip route add default via 198.18.3.1", in + "sysctl -w net.ipv4.ip_forward=1",
		in + "nft -f /run/segap/ts/g1/netns.nft", "ip route replace default via 198.18.3.2 dev sg3 table 60003",
		"nice -n 10 " + in + platform.TsNode + " /run/segap/ts/g1 /var/lib/segap/ts/g1 /usr/sbin/tailscaled --tun=tailscale0 --statedir=/var/lib/segap/ts/g1 " +
			"--socket=/run/segap/ts/g1/own/tailscaled.sock --port=0 --no-logs-no-support"}
	for _, w := range want {
		if !slices.Contains(f.Calls, w) {
			t.Errorf("no %q in\n%s", w, strings.Join(f.Calls, "\n"))
		}
	}
	for _, c := range f.Calls {
		if strings.Contains(c, "netns exec") || strings.Contains(c, "ip -n ") || strings.Contains(c, "netns add") || strings.Contains(c, "/etc/passwd") {
			t.Errorf("this needs root: %s", c)
		}
	}
	if len(h.asked) > 0 {
		t.Errorf("the root helper is asked: %q", h.asked)
	}
	if out, err := p.Query("ip", "netns", "list"); err != nil || out != "sgts-g1\n" {
		t.Errorf("%q %v", out, err)
	}
	if names, _ := p.ListDir("/var/run/netns"); !slices.Equal(names, []string{"sgts-g1"}) {
		t.Errorf("%q", names)
	}
	if err := p.Exec("ip", "netns", "add", "sgts-g1"); err == nil {
		t.Error("it is there already")
	}
	if err := p.Exec("ip", "netns", "del", "sgts-g1"); err != nil {
		t.Error(err)
	}
	for _, argv := range [][]string{{"ip", "netns", "del", "sgts-g1"}, {"ip", "-n", "sgts-g1", "link"}, {"ip", "netns", "exec", "sgts-g1", "true"},
		{"ip", "link", "add", "sg3", "type", "veth", "peer", "name", "sg3p", "netns", "sgts-g1"}} {
		if err := p.Exec(argv...); err == nil || !strings.Contains(err.Error(), "No such file") { // what render's DownSteps take for "gone"
			t.Errorf("%q: %v", argv, err)
		}
	}
}

func TestNamespacesThatArentSegAPs(t *testing.T) {
	p, _, f := rig()
	kernel(p, f)
	for _, name := range []string{"x", "sgts-", "sgts-../x", "sgts-G1", "sgts-g1 x", "-all"} {
		if err := p.Exec("ip", "netns", "add", name); err == nil {
			t.Errorf("%q is made", name)
		}
		f.Files[nsDir+"/"+name] = []byte("4711 1\n")
		f.Files["/proc/4711/stat"] = []byte("4711 (x) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 1 20\n")
		if err := p.Exec("ip", "netns", "exec", name, "true"); err == nil {
			t.Errorf("%q is gone into", name)
		}
	}
	// The process number is another program's by now.
	if err := p.Exec("ip", "netns", "add", "sgts-g1"); err != nil {
		t.Fatal(err)
	}
	f.Files["/proc/4001/stat"] = []byte("4001 (x) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 999 20\n")
	f.Calls = nil
	if err := p.Exec("ip", "netns", "del", "sgts-g1"); err == nil || len(f.Calls) > 0 {
		t.Errorf("%v %q", err, f.Calls)
	}
}

func TestWhyThereIsNoNamespace(t *testing.T) {
	p, _, f := rig()
	f.OnSpawn = func([]string) int { return 4001 } // it ends at once
	f.Fail["unshare --user --map-root-user --net true"] = errors.New("unshare: unshare failed: Operation not permitted")
	err := p.Exec("ip", "netns", "add", "sgts-g1")
	if err == nil || !strings.Contains(err.Error(), "unshare failed: Operation not permitted") || f.Files[nsDir+"/sgts-g1"] != nil {
		t.Errorf("%v", err)
	}
	f.Files["/proc/sys/kernel/unprivileged_userns_clone"] = []byte("0\n")
	if err := p.Exec("ip", "netns", "add", "sgts-g1"); err == nil || !strings.Contains(err.Error(), "kernel.unprivileged_userns_clone = 0") {
		t.Errorf("%v", err)
	}
	for file, v := range map[string]string{"kernel/unprivileged_userns_clone": "1\n", "user/max_user_namespaces": "3000\n", "kernel/apparmor_restrict_unprivileged_userns": "0\n"} {
		f.Files["/proc/sys/"+file] = []byte(v)
	}
	if why := platform.NoUserNamespaces(p); why != "" {
		t.Error(why)
	}
	for file, v := range map[string]string{"kernel/unprivileged_userns_clone": "0", "user/max_user_namespaces": "0", "kernel/apparmor_restrict_unprivileged_userns": "1"} {
		old := f.Files["/proc/sys/"+file]
		f.Files["/proc/sys/"+file] = []byte(v + "\n")
		if why := platform.NoUserNamespaces(p); !strings.Contains(why, strings.ReplaceAll(file, "/", ".")+" = "+v) {
			t.Errorf("%s: %q", file, why)
		}
		f.Files["/proc/sys/"+file] = old
	}
}

// answers is a node's Tailscale: signed in, its exit node in use. It notes which socket it was asked at.
type answers struct {
	mu    sync.Mutex
	asked []string
	state string
	quiet bool // it is busy and answers nothing
}

func (a *answers) Get(sock, path string) ([]byte, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !slices.Contains(a.asked, sock) {
		a.asked = append(a.asked, sock)
	}
	if a.quiet {
		return nil, errors.New("i/o timeout")
	}
	if strings.HasSuffix(path, "/prefs") {
		return []byte(`{"Hostname":"segap-Home","ExitNodeIP":"100.101.102.103"}`), nil
	}
	return []byte(`{"BackendState":"` + a.state + `","Self":{"ID":"n1","HostName":"segap-Home","TailscaleIPs":["100.90.1.1"]},
		"Peer":{"x":{"ID":"nX","Online":true,"ExitNode":true,"ExitNodeOption":true,"TailscaleIPs":["100.101.102.103"]}},
		"ExitNodeStatus":{"ID":"nX","Online":true,"TailscaleIPs":["100.101.102.103/32"]}}`), nil
}

func (a *answers) hush(quiet bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.quiet = quiet
}

func (a *answers) sockets() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return slices.Clone(a.asked)
}

// The nodes' manager on a board: it starts a node, a new segapd takes it over, a namespace that was killed is made again, and a
// stop leaves nothing.
func TestTheNodesManagerWithoutRoot(t *testing.T) {
	p, _, f := rig()
	kernel(p, f)
	f.Files["/proc/meminfo"] = []byte("MemAvailable:  400000 kB\n")
	f.Files["/proc/mounts"] = []byte("/dev/mmcblk0p2 / ext4 rw 0 0\n")
	f.Files["/usr/bin/tailscale"], f.Files["/usr/sbin/tailscaled"] = []byte("x"), []byte("x")
	f.Queries["/usr/bin/tailscale version"] = "1.106.6\n"
	f.Queries["sh -c /usr/sbin/tailscaled --help 2>&1; true"] = "-statedir string -no-logs-no-support"
	paths := ts.Paths{RunDir: "/run/segap/ts", FlashDir: "/var/lib/segap/ts", RouterDir: "/run/segap/router", Storage: "/var/lib", NftOnly: true,
		Runner: platform.TsNode, CantRun: platform.NoUserNamespaces,
		Binaries: &ts.Binaries{CLI: []string{"/usr/bin/tailscale"}, Daemon: []string{"/usr/sbin/tailscaled"}}}
	c, err := config.Parse([]byte(`{"ssid":"S","groups":[{"id":"g1","name":"Home","password":"password-1","gateway":"10.9.1.1","prefix":24,
		"dhcpStart":"10.9.1.100","dhcpEnd":"10.9.1.200","dns1":"1.1.1.1","dns2":"","exitNodeIp":"100.101.102.103"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	var jobs []func() // what it does in the background: one after the other, as the made-up device can't do two things at once
	work := func() {
		for len(jobs) > 0 {
			f := jobs[0]
			jobs = jobs[1:]
			f()
		}
	}
	manager := func() *ts.Manager {
		jobs = nil // those of a segapd that has ended
		m := ts.New(p, paths, t.Logf)
		m.Now, m.Go = p.now, func(f func()) { jobs = append(jobs, f) }
		m.SetSleep(p.sleep)
		return m
	}
	starts := func() (holders, nodes int) {
		for _, c := range f.Calls {
			if strings.HasPrefix(c, "unshare ") {
				holders++
			}
			if strings.HasPrefix(c, "nice ") {
				nodes++
			}
		}
		return
	}
	pass := func(m *ts.Manager, times int) {
		for range times {
			m.Pass(c, true, false)
			work()
			p.sleep(time.Second)
		}
	}
	const own, sock = "/run/segap/ts/g1/own/tailscaled.sock", "/run/segap/ts/g1.sock"
	a := &answers{state: "Running"}
	m := manager()
	m.Local = a
	pass(m, 3)
	if h, n := starts(); h != 1 || n != 1 {
		t.Fatalf("%d %d\n%s", h, n, strings.Join(f.Calls, "\n"))
	}
	// Its Tailscale has put a link there, to another node's socket: nobody is asked, and nothing is sent there.
	f.Files[own] = []byte("symbolic link")
	pass(m, 12)
	if st := m.Nodes(c)["g1"]; len(a.sockets()) > 0 || f.Files[sock] != nil || st.Exit.Active || f.HasCall("/usr/bin/tailscale --socket") {
		t.Errorf("a link is followed: %q %+v", a.sockets(), st)
	}
	f.Files[own] = []byte("socket")
	pass(m, 12)
	if st := m.Nodes(c)["g1"]; !slices.Equal(a.sockets(), []string{sock}) || string(f.Files[sock]) != "socket" || !st.Exit.Active {
		t.Errorf("%q %+v %+v", a.sockets(), st, st.Exit)
	}
	// It doesn't answer for a while, short or long, and goes on. It is the same Tailscale with the same socket: after one answer all is as
	// before. A link that it puts there meanwhile changes nothing.
	for _, q := range []struct {
		quiet int
		stays bool
		link  string
	}{{6, true, ""}, {12, true, "symbolic link"}, {40, false, ""}} {
		a.hush(true)
		if q.link != "" {
			f.Files[own] = []byte(q.link)
		}
		pass(m, q.quiet)
		if st := m.Nodes(c)["g1"]; st.Exit.Active != q.stays {
			t.Errorf("silent for %d s: %+v %+v", q.quiet, st, st.Exit)
		}
		a.hush(false)
		pass(m, 7)
		if st := m.Nodes(c)["g1"]; st.State != "Running" || !st.Exit.Active || string(f.Files[sock]) != "socket" || f.Files["/run/segap/ts/g1/socket"] != nil {
			t.Errorf("after %d s of silence it isn't back: %+v %+v", q.quiet, st, st.Exit)
		}
		f.Files[own] = []byte("socket")
	}
	if h, n := starts(); h != 1 || n != 1 {
		t.Errorf("it was started again: %d %d", h, n)
	}
	// segapd was started again. The first plan, and each one while it takes the node over, has the exit node in use: the network never
	// goes out by the normal internet for that.
	m = manager()
	m.Local = a
	for i := range 20 {
		if ti := m.Facts(c, true); len(ti.Nodes) != 1 || !ti.Nodes[0].ExitActive {
			t.Fatalf("after %d s: %+v", i, ti)
		}
		if res := m.Pass(c, true, false); len(res.Fallback) > 0 {
			t.Errorf("after %d s: %+v", i, res)
		}
		work()
		p.sleep(time.Second)
	}
	if h, n := starts(); h != 1 || n != 1 {
		t.Errorf("not taken over: %d %d", h, n)
	}
	a.mu.Lock()
	a.state = "NeedsLogin" // signed out meanwhile
	a.mu.Unlock()
	m = manager()
	m.Local = a
	if ti := m.Facts(c, true); ti.Nodes[0].ExitActive {
		t.Errorf("it can't be used: %+v", ti)
	}

	// Only the process that holds the namespace ends. Tailscale goes on in there, and so does the link.
	pass(m, 3)
	if h, n := starts(); h != 1 || n != 1 {
		t.Errorf("not taken over: %d %d", h, n)
	}
	holder := strings.Fields(string(f.Files[nsDir+"/sgts-g1"]))[0]
	_ = f.Exec("kill", holder)
	pass(m, 3)
	if h, n := starts(); h != 2 || n != 2 || f.Files["/proc/4002/stat"] != nil {
		t.Errorf("a namespace that nobody can go into any more stays: %d %d", h, n)
	}
	_ = f.Exec("kill", strings.Fields(string(f.Files[nsDir+"/sgts-g1"]))[0])
	_ = f.Exec("ip", "link", "del", "sg1") // the kernel's work
	m = manager()
	pass(m, 3)
	if h, n := starts(); h != 3 || n != 3 {
		t.Errorf("not made again: %d %d\n%s", h, n, strings.Join(f.Calls, "\n"))
	}
	if err := ts.Cleanup(p, paths, t.Logf); err != nil {
		t.Error(err)
	}
	for file := range f.Files {
		if strings.HasPrefix(file, "/proc/40") || strings.HasPrefix(file, nsDir) {
			t.Errorf("%s is left", file)
		}
	}
	if slices.Contains(f.Dirs["/sys/class/net"], "sg1") {
		t.Error("the link is left")
	}

	// Where the device forbids it, nothing is tried again and again, and the status says why. Somebody switches it off while segapd runs
	// and the exit node isn't in use: the plan is made again, as the network has no internet from now on.
	m = manager()
	m.Local = &answers{state: "NeedsLogin"}
	pass(m, 12)
	if m.Pass(c, true, false).Changed {
		t.Error("nothing has changed")
	}
	f.Files["/proc/sys/user/max_user_namespaces"] = []byte("0\n")
	if !m.Pass(c, true, false).Changed {
		t.Error("the plan stays as it was")
	}
	f.Calls = nil
	m = manager()
	pass(m, 5)
	st := m.Nodes(c)["g1"]
	if h, n := starts(); h+n != 0 || st.State != "error" || !strings.Contains(st.Error, "user.max_user_namespaces = 0") || !st.Exit.Blocked || st.Exit.Active {
		t.Errorf("%d %d %+v %+v", h, n, st, st.Exit)
	}
}

// A node's Tailscale can write in the folder of its login: a link or a pipe there leads segapd nowhere.
func TestWhatANodeLeavesInItsFolder(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("no such files here")
	}
	p, _, f := rig()
	file := platform.StateDir + "/ts/g1/slot"
	f.Files[file+".tmp"] = []byte("a link")
	if err := p.WriteFile(file, []byte("3\n")); err != nil || f.Files[file+".tmp"] != nil {
		t.Error("it is written through", err)
	}
	read := ""
	p.plain = func(path string) ([]byte, error) { read = path; return []byte("3\n"), nil }
	if data, _ := p.ReadFile(file); string(data) != "3\n" || read != file {
		t.Errorf("%q %q", data, read)
	}
	if _, _ = p.ReadFile("/etc/segap/config.json"); read != file {
		t.Error("segapd's own files are read as ever")
	}
	dir := t.TempDir()
	if err := os.Symlink("/etc/passwd", filepath.Join(dir, "x")); err != nil {
		t.Fatal(err)
	}
	if _, err := New(f).plain(filepath.Join(dir, "x")); err == nil {
		t.Error("a link is followed")
	}
}
