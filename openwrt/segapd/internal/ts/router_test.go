package ts

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// The router node (P5b): a router-level tailscaled from SegAP storage in the host namespace.

const routerKey = "tskey-auth-kRouter123CNTRL-0123456789abcdef"

func noStorageCfg() string { return "" }

// routerPass runs one router pass, then the background work it queued.
func (r *rig) routerPass() {
	r.m.RouterPass(noStorageCfg)
	r.jobs.drain()
}

// routerRunning brings the router node up and signed in with the enrollment's key; it returns its pid.
func (r *rig) routerRunning() int {
	r.t.Helper()
	r.m.RouterStart(routerKey, "GL-AR300M", r.clk.now().Add(time.Hour))
	r.routerPass() // the binary found, its capabilities in the background
	r.routerPass() // tailscaled
	pid := r.m.router.pid
	if pid == 0 {
		r.t.Fatalf("not started:\n%s", r.callsText())
	}
	r.local.set(RouterSocket, statusJSON("NeedsLogin", nil), `{}`)
	r.clk.advance(ProbeEvery)
	r.routerPass() // probe: NeedsLogin
	r.clk.advance(ProbeEvery)
	r.routerPass() // the key login
	if r.m.router.upPid == 0 {
		r.t.Fatalf("no login:\n%s", r.callsText())
	}
	r.local.set(RouterSocket, statusJSON("Running", map[string]any{"Self": map[string]any{"ID": "nRouter1", "HostName": "GL-AR300M",
		"DNSName": "gl-ar300m.tail1234.ts.net.", "TailscaleIPs": []string{"100.70.1.2", "fd7a:115c:a1e0::2"}}}),
		`{"Hostname":"GL-AR300M","CorpDNS":false}`)
	r.kill(r.m.router.upPid)
	r.clk.advance(ProbeEvery)
	r.routerPass() // the key file goes; probe: Running
	r.clk.advance(ProbeEvery)
	r.routerPass() // signed in: the key is forgotten
	return pid
}

func (r *rig) procAlive(pid int) bool {
	_, ok := r.f.Files[fmt.Sprintf("/proc/%d/cmdline", pid)]
	return ok
}

type logLines struct {
	mu    sync.Mutex
	lines []string
}

func (l *logLines) logf(format string, a ...any) {
	l.mu.Lock()
	l.lines = append(l.lines, fmt.Sprintf(format, a...))
	l.mu.Unlock()
}

func TestRouterNodeCommandLineStateAndRules(t *testing.T) {
	r := newRig(t, true)
	logs := &logLines{}
	r.m.Logf = logs.logf
	pid := r.routerRunning()
	want := "sh -c 'export HOME=/var/run/segap/router TS_LOGS_DIR=/var/run/segap/router && exec /mnt/segap/segap/tailscale/tailscaled" +
		" --tun=tailscale0 --statedir=/mnt/segap/segap/ts/router --socket=/var/run/segap/router/tailscaled.sock --port=0" +
		" --no-logs-no-support >>/var/run/segap/router/tailscaled.log 2>&1' &"
	if sp := r.spawned("tailscaled --tun"); len(sp) != 1 || sp[0] != want {
		t.Fatalf("daemon:\n%v\nwant\n%s", sp, want)
	}
	if !r.has("mkdir -p /var/run/segap/router /mnt/segap/segap/ts/router") {
		t.Fatalf("state dir:\n%s", r.callsText())
	}
	for _, rule := range []string{
		"ip rule add pref 898 iif lo fwmark 0x80000/0xff0000 to 100.64.0.0/10 lookup main",
		"ip rule add pref 899 iif lo to 100.64.0.0/10 lookup 52",
	} {
		if !r.has(rule) {
			t.Errorf("missing %q", rule)
		}
	}
	login := r.spawned(" up --reset")
	wantUp := "sh -c 'exec /mnt/segap/segap/tailscale/tailscale --socket=/var/run/segap/router/tailscaled.sock up --reset --hostname=GL-AR300M" +
		" --accept-dns=false --accept-routes=false --netfilter-mode=off --auth-key=file:/var/run/segap/router/authkey --timeout=120s" +
		" >/var/run/segap/router/up.json 2>&1' &"
	if len(login) != 1 || login[0] != wantUp {
		t.Fatalf("login:\n%v\nwant\n%s", login, wantUp)
	}
	// The key: only in its 0600 file, while `tailscale up` runs; never logged, never kept.
	for _, c := range r.f.Calls {
		if strings.Contains(c, routerKey) && !strings.HasPrefix(c, "cat > /var/run/segap/router/authkey") {
			t.Errorf("the key is in %q", c)
		}
	}
	for _, l := range logs.lines {
		if strings.Contains(l, "tskey-") {
			t.Errorf("logged: %s", l)
		}
	}
	if _, ok := r.f.Files["/var/run/segap/router/authkey"]; ok || r.m.router.key != "" {
		t.Fatal("the key was kept")
	}
	// Status, readiness, the memory guard's count.
	st := r.m.RouterStatus()
	if st == nil || st.State != "Running" || st.IP != "100.70.1.2" || st.StartedBy != "segap" || st.NodeID != "nRouter1" ||
		st.DNSName != "gl-ar300m.tail1234.ts.net" || st.Version != "1.106.6" {
		t.Fatalf("%+v", st)
	}
	if ok, why := r.m.RouterReady(); !ok {
		t.Fatal(why)
	}
	info := r.m.Info(nil, false)
	if info.Nodes != 1 || info.RouterNode == nil || info.RouterNode.State != "Running" {
		t.Fatalf("%+v", info)
	}
	// The networks' cleanup and gc leave it alone.
	r.f.Files["/mnt/segap/segap/ts/router/tailscaled.state"] = []byte("{}")
	r.setConfig(cfgJSON("", group("g1", "Home", 10, "")))
	if ids := r.m.GC(r.cfg); len(ids) != 0 {
		t.Fatalf("gc took %v", ids)
	}
	r.f.Reset()
	if err := Cleanup(r.f, DefaultPaths(), nil); err != nil {
		t.Fatal(err)
	}
	if r.has(fmt.Sprintf("kill %d", pid)) || r.has("rm -rf /var/run/segap/router") {
		t.Fatalf("the networks' cleanup touched the router node:\n%s", r.callsText())
	}
	// SegAP's networks stopping leaves it running too.
	r.pass()
	r.m.Pass(nil, false, false)
	if !r.procAlive(pid) || r.has(fmt.Sprintf("kill %d", pid)) {
		t.Fatalf("stopped with the networks:\n%s", r.callsText())
	}
}

func TestRouterNodeSetsItsNameAndAcceptDNSOff(t *testing.T) {
	r := newRig(t, true)
	r.routerRunning()
	r.f.Reset()
	r.local.set(RouterSocket, statusJSON("Running", nil), `{"Hostname":"other","CorpDNS":true}`)
	r.clk.advance(ProbeEvery)
	r.routerPass()
	r.clk.advance(ProbeEvery)
	r.routerPass()
	if !r.has("/mnt/segap/segap/tailscale/tailscale --socket=/var/run/segap/router/tailscaled.sock set --hostname=GL-AR300M --accept-dns=false") {
		t.Fatalf("%s", r.callsText())
	}
}

func TestRouterNodeWithoutAKeyShowsItsLoginLink(t *testing.T) {
	r := newRig(t, true)
	r.m.RouterStart("", "ar300m", time.Time{})
	r.routerPass()
	r.routerPass()
	r.local.set(RouterSocket, statusJSON("NeedsLogin", map[string]any{"AuthURL": "https://login.tailscale.com/a/abc123"}), `{}`)
	r.clk.advance(ProbeEvery)
	r.routerPass()
	r.clk.advance(ProbeEvery)
	r.routerPass()
	up := r.spawned(" up --reset")
	if len(up) != 1 || strings.Contains(up[0], "auth-key") || !strings.Contains(up[0], "--timeout=600s") || !strings.Contains(up[0], "--json") {
		t.Fatalf("%v", up)
	}
	r.clk.advance(ProbeEvery)
	r.routerPass()
	if st := r.m.RouterStatus(); st.State != "NeedsLogin" || st.AuthURL != "https://login.tailscale.com/a/abc123" {
		t.Fatalf("%+v", st)
	}
	if ok, why := r.m.RouterReady(); ok || !strings.Contains(why, "NeedsLogin") {
		t.Fatal(ok, why)
	}
}

func TestRouterNodeKeyExpiresUnused(t *testing.T) {
	r := newRig(t, true)
	r.m.RouterStart(routerKey, "ar300m", r.clk.now().Add(time.Minute))
	r.routerPass()
	r.routerPass()
	r.clk.advance(2 * time.Minute)
	r.local.set(RouterSocket, statusJSON("NeedsLogin", nil), `{}`)
	r.routerPass()
	if r.m.router.key != "" || !strings.Contains(r.m.RouterStatus().Error, "expired") {
		t.Fatalf("%+v", r.m.RouterStatus())
	}
	for _, c := range r.f.Calls {
		if strings.Contains(c, routerKey) {
			t.Fatalf("an expired key was used: %s", c)
		}
	}
}

func TestRouterNodeRestartsWithBackoffAndIsTakenOver(t *testing.T) {
	r := newRig(t, true)
	pid := r.routerRunning()
	r.kill(pid)
	r.f.Files["/var/run/segap/router/pid"] = []byte("1\n") // gone with its process
	r.f.Queries["ip -4 rule show"] = "0:\tfrom all lookup local\n899:\tfrom all to 100.64.0.0/10 iif lo lookup 52\n"
	r.f.Files["/var/run/segap/router/tailscaled.log"] = []byte("2026/12/22 12:00:00 wgengine: no TUN\n")
	r.clk.advance(ProbeEvery)
	r.routerPass()
	st := r.m.RouterStatus()
	if st.State != "down" || !strings.Contains(st.Error, "wgengine: no TUN") || !r.has("ip rule del pref 899") {
		t.Fatalf("%+v\n%s", st, r.callsText())
	}
	r.clk.advance(BackoffFirst)
	r.routerPass()
	if r.m.router.pid == 0 || r.m.router.pid == pid {
		t.Fatalf("not restarted: %+v", r.m.router)
	}
	// A new segapd takes the running node over by its pid file (no second tailscaled).
	pid = r.m.router.pid
	r.f.Files["/var/run/segap/router/pid"] = []byte(fmt.Sprintf("%d\n", pid))
	m2 := New(r.f, DefaultPaths(), t.Logf)
	m2.Now, m2.Go, m2.Local, m2.Arch = r.clk.now, r.jobs.add, r.local, func() string { return "mipsle" }
	m2.SetSleep(func(time.Duration) {})
	m2.RouterWant(true)
	before := len(r.spawned("tailscaled --tun"))
	m2.RouterPass(noStorageCfg)
	r.jobs.drain()
	m2.RouterPass(noStorageCfg)
	r.jobs.drain()
	if m2.router.pid != pid || len(r.spawned("tailscaled --tun")) != before || r.has(fmt.Sprintf("kill %d", pid)) {
		t.Fatalf("not taken over: %d vs %d\n%s", m2.router.pid, pid, r.callsText())
	}
	// The drive unplugged: the node stops.
	r.f.Reset()
	r.f.Files["/proc/mounts"] = []byte("overlayfs:/overlay / overlay rw 0 0\n")
	r.clk.advance(binEvery)
	m2.RouterPass(noStorageCfg)
	if !r.has(fmt.Sprintf("kill %d", pid)) || !strings.Contains(m2.RouterStatus().Error, "SegAP storage") {
		t.Fatalf("%+v\n%s", m2.RouterStatus(), r.callsText())
	}
}

func TestRouterNodeStartsWhileSegAPLooksAtTheBinary(t *testing.T) {
	// SegAP's own `tailscaled --help` (Detect) still running, as for minutes on a GL-MT300N with the binary on a USB
	// drive: it isn't the router's own Tailscale, and the router node starts.
	r := newRig(t, true)
	r.f.Files["/proc/8161/cmdline"] = []byte("/mnt/segap/segap/tailscale/tailscaled\x00--help\x00")
	r.f.Files["/proc/8162/cmdline"] = []byte("/mnt/segap/segap/tailscale/tailscaled\x00--version\x00")
	if why, own := r.m.RouterPossible(); own {
		t.Fatal(why, own)
	}
	r.m.RouterStart(routerKey, "mt300n", r.clk.now().Add(time.Hour))
	r.routerPass()
	r.routerPass()
	if len(r.spawned("tailscaled --tun")) != 1 {
		t.Fatalf("started:\n%s", r.callsText())
	}
	if st := r.m.RouterStatus(); st.State == "own" || st.StartedBy != "segap" {
		t.Fatalf("%+v", st)
	}
}

func TestRouterNodeNeverRunsWithTheRoutersOwnTailscale(t *testing.T) {
	// GL's (or OpenWrt's) tailscaled runs: the router node is not started, and the connection goes through it.
	r := newRig(t, true)
	r.f.Files["/proc/412/cmdline"] = []byte("/usr/sbin/tailscaled\x00--port\x0041641\x00--state\x00/etc/tailscale/tailscaled.state")
	if why, own := r.m.RouterPossible(); !own || !strings.Contains(why, "own Tailscale runs") {
		t.Fatal(why, own)
	}
	r.m.RouterStart(routerKey, "mt1300", r.clk.now().Add(time.Hour))
	r.routerPass()
	r.routerPass()
	if len(r.spawned("tailscaled --tun")) != 0 {
		t.Fatalf("started:\n%s", r.callsText())
	}
	if st := r.m.RouterStatus(); st.State != "own" || st.StartedBy != "router" {
		t.Fatalf("%+v", st)
	}
	if ok, _ := r.m.RouterReady(); !ok {
		t.Fatal("not ready through the router's own Tailscale")
	}
	// GL's Tailscale switched on (its tailscaled not started yet), or a tailscale0 that isn't the node's.
	r2 := newRig(t, true)
	r2.f.Queries["uci -q get tailscale.settings.enabled"] = "1\n"
	if why, own := r2.m.RouterPossible(); !own || !strings.Contains(why, "switched on") {
		t.Fatal(why, own)
	}
	r3 := newRig(t, true)
	r3.f.Dirs["/sys/class/net"] = append(r3.f.Dirs["/sys/class/net"], "tailscale0")
	if why, own := r3.m.RouterPossible(); !own || !strings.Contains(why, "tailscale0") {
		t.Fatal(why, own)
	}
	// The router's own Tailscale appears while the node runs: the node stops (and its rules go).
	r4 := newRig(t, true)
	pid := r4.routerRunning()
	r4.f.Queries["ip -4 rule show"] = "0:\tfrom all lookup local\n898:\tfrom all to 100.64.0.0/10 fwmark 0x80000/0xff0000 iif lo lookup main\n" +
		"899:\tfrom all to 100.64.0.0/10 iif lo lookup 52\n5270:\tfrom all lookup 52\n"
	r4.f.Files["/proc/413/cmdline"] = []byte("/usr/sbin/tailscaled\x00--port\x0041641")
	r4.clk.advance(ProbeEvery)
	r4.routerPass()
	if !r4.has(fmt.Sprintf("kill %d", pid)) || !r4.has("ip rule del pref 898") || !r4.has("ip rule del pref 899") || r4.has("ip rule del pref 5270") {
		t.Fatalf("%s", r4.callsText())
	}
	if st := r4.m.RouterStatus(); st.State != "own" {
		t.Fatalf("%+v", st)
	}
}

func TestRouterNodeNeedsStorage(t *testing.T) {
	r := newRig(t, true)
	r.f.Files["/proc/mounts"] = []byte("overlayfs:/overlay / overlay rw 0 0\n")
	if why, own := r.m.RouterPossible(); own || !strings.Contains(why, "SegAP storage") {
		t.Fatal(why, own)
	}
}

func TestRouterNodeMemoryGuard(t *testing.T) {
	r := newRig(t, true)
	r.f.Files["/proc/meminfo"] = []byte("MemTotal: 125000 kB\nMemAvailable: 40000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n")
	r.m.RouterStart(routerKey, "ar300m", r.clk.now().Add(time.Hour))
	r.routerPass()
	r.routerPass()
	if len(r.spawned("tailscaled --tun")) != 0 {
		t.Fatal("started without memory")
	}
	if st := r.m.RouterStatus(); st.State != "refused" || !strings.Contains(st.Error, "not enough memory") {
		t.Fatalf("%+v", st)
	}
	// A swap file on the storage (the AR300M): counted, it starts.
	r.f.Files["/proc/meminfo"] = []byte("MemTotal: 125000 kB\nMemAvailable: 40000 kB\nSwapTotal: 262140 kB\nSwapFree: 262140 kB\n")
	r.clk.advance(RAMRetry)
	r.routerPass()
	if len(r.spawned("tailscaled --tun")) != 1 || !r.m.RouterStatus().OnSwap {
		t.Fatalf("%+v", r.m.RouterStatus())
	}
}

func TestRouterNodeInstallsTailscaleToTheStorage(t *testing.T) {
	r := newRig(t, false)
	r.f.Files["/usr/bin/curl"] = []byte("ELF")
	r.m.RouterStart(routerKey, "ar300m", r.clk.now().Add(time.Hour))
	r.m.RouterPass(noStorageCfg)
	if st := r.m.RouterStatus(); st.State != "notInstalled" {
		t.Fatalf("%+v", st)
	}
	if len(r.jobs.q) != 1 {
		t.Fatalf("%d jobs", len(r.jobs.q))
	}
	// The queued job starts ts_install (its own download job is not run here).
	r.jobs.q[0]()
	if inst := r.m.Info(nil, false).Install; inst == nil || inst.State != "running" || inst.Version != PinnedVersion {
		t.Fatalf("%+v", inst)
	}
	if st := r.m.RouterStatus(); st.State != "installing" {
		t.Fatalf("%+v", st)
	}
}

func TestRouterNodeRemoval(t *testing.T) {
	r := newRig(t, true)
	pid := r.routerRunning()
	r.f.Files["/mnt/segap/segap/ts/router/tailscaled.state"] = []byte("{}")
	r.f.Queries["ip -4 rule show"] = "0:\tfrom all lookup local\n898:\tfrom all to 100.64.0.0/10 fwmark 0x80000/0xff0000 iif lo lookup main\n" +
		"899:\tfrom all to 100.64.0.0/10 iif lo lookup 52\n"
	r.f.Reset()
	if !r.m.RouterRemove() || !r.m.RouterRemoving() {
		t.Fatal("nothing to remove")
	}
	r.clk.advance(ProbeEvery)
	r.routerPass() // logout (in the background), then done
	r.routerPass() // stop, state deleted
	for _, want := range []string{
		"/mnt/segap/segap/tailscale/tailscale --socket=/var/run/segap/router/tailscaled.sock logout",
		fmt.Sprintf("kill %d", pid), "ip rule del pref 898", "ip rule del pref 899",
		"rm -rf /var/run/segap/router", "rm -rf /mnt/segap/segap/ts/router",
	} {
		if !r.has(want) {
			t.Errorf("missing %q:\n%s", want, r.callsText())
		}
	}
	if r.m.RouterRemoving() || r.m.RouterStatus() != nil {
		t.Fatalf("%+v", r.m.RouterStatus())
	}
	// Nothing left: nothing to remove.
	delete(r.f.Files, "/mnt/segap/segap/ts/router/tailscaled.state")
	if r.m.RouterRemove() {
		t.Fatal("removed again")
	}
}

func TestRouterNodeANewEnrollmentStartsAfresh(t *testing.T) {
	r := newRig(t, true)
	pid := r.routerRunning()
	r.f.Files["/mnt/segap/segap/ts/router/tailscaled.state"] = []byte("{}")
	r.f.Reset()
	r.m.RouterStart("tskey-auth-kNew456CNTRL-abcdef0123456789", "ar300m", r.clk.now().Add(time.Hour))
	r.clk.advance(ProbeEvery)
	r.routerPass() // the old login signs out
	r.routerPass() // stopped, state gone
	if !r.has("/mnt/segap/segap/tailscale/tailscale --socket=/var/run/segap/router/tailscaled.sock logout") ||
		!r.has(fmt.Sprintf("kill %d", pid)) || !r.has("rm -rf /mnt/segap/segap/ts/router") {
		t.Fatalf("%s", r.callsText())
	}
	delete(r.f.Files, "/mnt/segap/segap/ts/router/tailscaled.state")
	r.kill(pid)
	r.routerPass() // a fresh tailscaled
	if r.m.router.pid == 0 || r.m.router.pid == pid || r.m.router.key == "" {
		t.Fatalf("%+v", r.m.router)
	}
}

func TestRouterShutdownKeepsTheLogin(t *testing.T) {
	r := newRig(t, true)
	pid := r.routerRunning()
	r.f.Files["/mnt/segap/segap/ts/router/tailscaled.state"] = []byte("{}")
	r.f.Reset()
	r.m.RouterShutdown()
	if !r.has(fmt.Sprintf("kill %d", pid)) || r.has("rm -rf /mnt/segap/segap/ts/router") {
		t.Fatalf("%s", r.callsText())
	}
	if RouterHostname(" GL AR300M (office) ") != "GL-AR300M-office" || RouterHostname("") != "segap-router" {
		t.Fatal(RouterHostname(" GL AR300M (office) "))
	}
}

func TestRouterNodeIsStartingWhileItsBinaryIsChecked(t *testing.T) {
	// Right after an enrollment: the binary's capabilities are being found out (a background job): "starting",
	// never "error" without an error message.
	r := newRig(t, true)
	r.m.RouterStart(routerKey, "ar300m", r.clk.now().Add(time.Hour))
	r.m.RouterPass(noStorageCfg) // the job that runs the binary is queued, not run yet
	st := r.m.RouterStatus()
	if st == nil || st.State != "starting" || st.Error != "" {
		t.Fatalf("%+v", st)
	}
	r.jobs.drain()
	r.routerPass()
	if st := r.m.RouterStatus(); st.State != "starting" || st.Error != "" || r.m.router.pid == 0 {
		t.Fatalf("%+v", st)
	}
	// "error" comes only with its message.
	r.m.mu.Lock()
	r.m.router.pid, r.m.router.err = 0, "can't start tailscaled: exec format error"
	r.m.mu.Unlock()
	if st := r.m.RouterStatus(); st.State != "error" || st.Error == "" {
		t.Fatalf("%+v", st)
	}
}

func TestRouterNodeStartsOnceTheBinaryIsSeenToRunAfterAll(t *testing.T) {
	// `tailscaled --help` timed out on a busy GL-MT300N (no help text): "doesn't run". It is looked at again 5 minutes
	// later, answers, and the router node starts.
	r := newRig(t, true)
	help := "sh -c /mnt/segap/segap/tailscale/tailscaled --help 2>&1; true"
	good := r.f.Queries[help]
	r.f.Queries[help] = ""
	r.m.RouterStart(routerKey, "mt300n", r.clk.now().Add(time.Hour))
	r.routerPass()
	r.routerPass()
	if st := r.m.RouterStatus(); !strings.Contains(st.Error, "doesn't run") || len(r.spawned("tailscaled --tun")) != 0 {
		t.Fatalf("%+v\n%s", st, r.callsText())
	}
	r.f.Queries[help] = good
	r.clk.advance(time.Minute)
	r.routerPass()
	if len(r.spawned("tailscaled --tun")) != 0 {
		t.Fatal("looked at again too soon")
	}
	r.clk.advance(redetectAfter)
	r.routerPass()
	r.routerPass()
	if st := r.m.RouterStatus(); st.Error != "" || len(r.spawned("tailscaled --tun")) != 1 {
		t.Fatalf("%+v\n%s", st, r.callsText())
	}
}

func TestRouterNodeStartsOnARouterWith64MBOfRAMAndSwap(t *testing.T) {
	// The GL-MT300N: 10 MB available in RAM and 505 MB of free swap on its USB drive. A network's node is refused
	// there (60 MB must remain), the router node starts (it is the way to the management server): on swap.
	r := newRig(t, true)
	r.f.Files["/proc/meminfo"] = []byte("MemTotal: 56356 kB\nMemAvailable: 10196 kB\nSwapTotal: 524284 kB\nSwapFree: 517836 kB\n")
	if info := r.m.Info(nil, false); info.CanStartNode || info.MemEffectiveMB != 73 {
		t.Fatalf("%+v", info)
	}
	r.m.RouterStart(routerKey, "mt300n", r.clk.now().Add(time.Hour))
	r.routerPass()
	r.routerPass()
	if st := r.m.RouterStatus(); len(r.spawned("tailscaled --tun")) != 1 || !st.OnSwap || st.State == "refused" {
		t.Fatalf("%+v\n%s", st, r.callsText())
	}
}

func TestRouterNodeResumesAtBootWithTheKeptKeyAndName(t *testing.T) {
	// segapd restarted before the router node's first login (a slow GL-MT300N): mgmt.json kept the key and the name.
	r := newRig(t, true)
	r.m.RouterResume(routerKey, "GL-MT300N", r.clk.now().Add(time.Hour))
	r.routerPass()
	r.routerPass()
	if r.m.router.pid == 0 || r.m.router.removing {
		t.Fatalf("not started, or signing out:\n%s", r.callsText())
	}
	r.local.set(RouterSocket, statusJSON("NeedsLogin", nil), `{}`)
	r.clk.advance(ProbeEvery)
	r.routerPass()
	r.clk.advance(ProbeEvery)
	r.routerPass()
	if r.m.router.upPid == 0 || !strings.Contains(r.callsText(), "--hostname=GL-MT300N") || !r.m.router.keyFile {
		t.Fatalf("no key login as GL-MT300N:\n%s", r.callsText())
	}
}

func TestRouterNodeResumedWithoutANameKeepsItsOwn(t *testing.T) {
	// mgmt.json from before 0.7.1 has no routerHostname: the signed-in node keeps its tailnet name (no `set
	// --hostname=` with an empty name, which would make it the router's OS host name).
	r := newRig(t, true)
	r.routerRunning()
	m2 := New(r.f, DefaultPaths(), t.Logf)
	m2.Now, m2.Go, m2.Local = r.clk.now, r.jobs.add, r.local
	m2.Arch = func() string { return "mipsle" }
	m2.SetSleep(func(time.Duration) {})
	r.m = m2
	r.m.RouterResume("", "", time.Time{})
	r.local.set(RouterSocket, statusJSON("Running", map[string]any{"Self": map[string]any{"ID": "nRouter1", "HostName": "gl-ar300m",
		"DNSName": "gl-ar300m.tail1234.ts.net.", "TailscaleIPs": []string{"100.70.1.2"}}}), `{"Hostname":"gl-ar300m","CorpDNS":false}`)
	for i := 0; i < 4; i++ {
		r.clk.advance(ProbeEvery)
		r.routerPass()
	}
	if strings.Contains(r.callsText(), "set --hostname=") && !strings.Contains(r.callsText(), "set --hostname=GL-AR300M") {
		t.Fatalf("the name was reset:\n%s", r.callsText())
	}
	if r.m.router.removing {
		t.Fatal("signed out")
	}
}

func TestRouterNodeUsesNftablesOnARouterWithoutIptables(t *testing.T) {
	// Plain OpenWrt 24.10 (a GL-MT300N): nft and no iptables. tailscaled 1.80 (OpenWrt's package) chose iptables
	// and stopped; it is told to use nftables, as OpenWrt's own init script does.
	r := newRig(t, true)
	r.f.Files["/usr/sbin/nft"] = []byte("ELF")
	r.m.RouterStart(routerKey, "mt300n", r.clk.now().Add(time.Hour))
	r.routerPass()
	r.routerPass()
	if sp := r.spawned("tailscaled --tun"); len(sp) != 1 || !strings.Contains(sp[0], "TS_DEBUG_FIREWALL_MODE=nftables") {
		t.Fatalf("%v", sp)
	}
	// GL firmware (iptables-nft): left as it was.
	r2 := newRig(t, true)
	r2.f.Files["/usr/sbin/nft"] = []byte("ELF")
	r2.f.Files["/usr/sbin/iptables"] = []byte("ELF")
	r2.m.RouterStart(routerKey, "mt1300", r2.clk.now().Add(time.Hour))
	r2.routerPass()
	r2.routerPass()
	if sp := r2.spawned("tailscaled --tun"); len(sp) != 1 || strings.Contains(sp[0], "TS_DEBUG_FIREWALL_MODE") {
		t.Fatalf("%v", sp)
	}
}
