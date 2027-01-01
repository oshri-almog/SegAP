package ts

import (
	"fmt"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The router node (P5B-SPEC.md): a router-level tailscaled for the management connection of a router that has no
// Tailscale of its own (it enrolled through the server's public address and got a one-off key). Unlike the networks'
// nodes it runs in the host network namespace, like the router's own Tailscale would: tun tailscale0, table 52 and
// tailscaled's rules (5210-5270), so the networks' "access to the tailnet" (rule 90n -> table 52) works through it.
// The binary is the networks' one on SegAP storage, the state is <storage>/segap/ts/router, the run files are
// /var/run/segap/router (outside the networks' run dir, which their cleanup removes), and it runs whether SegAP's
// networks run or not. It never touches the router's DNS (--accept-dns=false) or firewall (--netfilter-mode=off).
// If the router has a Tailscale of its own (a tailscaled SegAP didn't start, GL's switched on, a tailscale0 that
// isn't the node's), the node is never started, and it stops when one appears.
// Where Paths.Binaries says where a Tailscale package puts its programs, the node runs from an installed package whose
// own daemon doesn't run, as the networks' nodes do there.

// Router node names and numbers.
const (
	RouterID     = "router" // its state dir <storage>/segap/ts/router, and its "group" in the telemetry
	RouterRunDir = "/var/run/segap/router"
	RouterSocket = RouterRunDir + "/tailscaled.sock"
	// The router's own traffic to the tailnet looks up table 52 before any rule of the router's (GL's multi-WAN
	// rules from 1001 would send it out the WAN), tailscaled's own packets (fwmark 0x80000) excepted.
	RouterMarkPref = 898
	RouterRulePref = 899
)

// routerRules are the rules the router node adds while it runs.
var routerRules = [][]string{
	{"pref", strconv.Itoa(RouterMarkPref), "iif", "lo", "fwmark", "0x80000/0xff0000", "to", render.TsTailnet, "lookup", "main"},
	{"pref", strconv.Itoa(RouterRulePref), "iif", "lo", "to", render.TsTailnet, "lookup", render.TsMainTable},
}

// routerNode is the router node's run-time state (under Manager.mu).
type routerNode struct {
	want     bool
	removing bool
	since    time.Time
	// key is the enrollment's one-off auth key, in RAM only until the node signed in or it expired.
	key      string
	keyUntil time.Time
	hostname string

	pid, fails   int
	daemon       string
	started      time.Time
	nextTry      time.Time
	refused, err string
	onSwap       bool
	rules        bool

	upPid        int
	upAt         time.Time
	keyFile      bool
	keyFileUntil time.Time

	gen      int
	probing  bool
	probeAt  time.Time
	st       *Status
	prefs    *Prefs
	stAt     time.Time
	probeErr string
	logged   string
	nodeID   string

	op, opErr string
	setAt     time.Time

	own          string // the router's own Tailscale runs: the node is not started (why)
	ownSeen      string // the last look's result
	ownAt        time.Time
	installAt    time.Time
	checking     bool // the binary's capabilities are being found out
	memKB        int
	memAt, logAt time.Time
}

// RouterNodeStatus is the router node in the status, ts_info, mgmt_status and the telemetry.
type RouterNodeStatus struct {
	// State is tailscaled's BackendState, or: starting, down (restarting), refused (memory), installing,
	// notInstalled, error, removing, own (the router's own Tailscale runs: the node isn't started).
	State    string  `json:"state"`
	Hostname string  `json:"hostname,omitempty"`
	DNSName  string  `json:"dnsName,omitempty"`
	IP       string  `json:"ip,omitempty"`
	AuthURL  string  `json:"authUrl,omitempty"`
	Version  string  `json:"version,omitempty"`
	MemMB    float64 `json:"memMB,omitempty"`
	NodeID   string  `json:"nodeId,omitempty"`
	Error    string  `json:"error,omitempty"`
	OnSwap   bool    `json:"onSwap,omitempty"`
	// StartedBy: "segap" (the router node), or "router" (the router's own Tailscale runs instead: Own says which).
	StartedBy string `json:"startedBy"`
	Own       string `json:"own,omitempty"`
}

var hostnameBad = regexp.MustCompile(`[^A-Za-z0-9-]+`)

// RouterHostname is a tailnet host name from name (the server's suggestion, else the router's name).
func RouterHostname(name string) string {
	h := strings.Trim(hostnameBad.ReplaceAllString(strings.TrimSpace(name), "-"), "-")
	if len(h) > 63 {
		h = strings.TrimRight(h[:63], "-")
	}
	if h == "" {
		return "segap-router"
	}
	return h
}

// ---------------------------------------------------------------- what the management agent calls

// RouterWant switches the router node on (at boot, from mgmt.json's routerNode) or off (its login stays).
func (m *Manager) RouterWant(on bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.router.want = on
}

// RouterResume switches the router node on at boot with what mgmt.json kept: its host name ("": the node's own
// stays) and the enrollment's key while it hasn't signed in yet ("" none), valid until keyUntil. Unlike RouterStart
// it never signs a node out.
func (m *Manager) RouterResume(key, hostname string, keyUntil time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := &m.router
	r.want = true
	if strings.TrimSpace(hostname) != "" {
		r.hostname = RouterHostname(hostname)
	}
	if k := strings.TrimSpace(key); k != "" && authKeyRe.MatchString(k) && !m.routerHasStateLocked() {
		r.key, r.keyUntil = k, keyUntil
		m.Logf("tailscale router: resuming as %s with the enrollment's key (not signed in yet)", r.hostname)
	}
}

// RouterStart switches the router node on with the enrollment's key (key "": it waits for a login with its link)
// and host name, the key valid until keyUntil. A router node signed in already (another enrollment) is signed out
// and its state removed first.
func (m *Manager) RouterStart(key, hostname string, keyUntil time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := &m.router
	r.want, r.key, r.keyUntil, r.hostname = true, strings.TrimSpace(key), keyUntil, RouterHostname(hostname)
	r.err, r.upAt, r.fails, r.nextTry, r.refused = "", time.Time{}, 0, time.Time{}, ""
	how := "with the enrollment's key"
	switch {
	case r.key == "":
		how = "waiting for a login"
	case !authKeyRe.MatchString(r.key):
		r.key, r.err, how = "", "the server's Tailscale key is not a Tailscale auth key", "waiting for a login"
	}
	if r.pid > 0 || m.routerHasStateLocked() {
		r.removing, r.since, r.op = true, m.Now(), ""
		m.Logf("tailscale router: a new enrollment: the router node signs out and starts again")
	}
	m.Logf("tailscale router: starting the router node as %s (%s)", r.hostname, how)
}

// RouterRemove starts removing the router node (mgmt_remove): sign-out, stop, state deleted. false when there
// was nothing to remove.
func (m *Manager) RouterRemove() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := &m.router
	r.want, r.key = false, ""
	if r.pid == 0 && !m.routerHasStateLocked() {
		r.removing = false
		return false
	}
	if !r.removing {
		r.removing, r.since, r.op = true, m.Now(), ""
		m.Logf("tailscale router: removing the router node (sign-out, stop, state deleted)")
	}
	return true
}

// RouterRemoving reports whether the removal is still under way.
func (m *Manager) RouterRemoving() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.router.removing
}

// RouterReady reports whether the management server can be reached over the tailnet now: the router node runs and
// is signed in, or the router's own Tailscale runs instead. Else why not, in words.
func (m *Manager) RouterReady() (bool, string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := &m.router
	if r.own != "" {
		return true, r.own
	}
	s := m.routerStatusLocked()
	if s == nil {
		return false, "the router node is off"
	}
	if s.State == "Running" {
		return true, ""
	}
	why := "the " + config.DeviceWord + "'s Tailscale is " + s.State
	if s.Error != "" {
		why += ": " + s.Error
	}
	return false, why
}

// RouterPossible is "" when a router node can run here, else why not; own: the router has a Tailscale of its own.
func (m *Manager) RouterPossible() (why string, own bool) {
	m.mu.Lock()
	want := m.storageCfg
	if want == "" && m.FileStorage != nil {
		want = m.FileStorage()
	}
	r := &m.router
	if o := m.ownTailscaleLocked(r, m.Now(), true); o != "" {
		m.mu.Unlock()
		return o, true
	}
	m.mu.Unlock()
	st := m.Paths.storage(m.Sys, want)
	switch {
	case st == nil:
		return "the " + config.DeviceWord + "'s Tailscale needs SegAP storage: an SD card or USB drive with a folder \"segap\"", false
	case st.Error != "":
		return st.Error, false
	case st.NoExec:
		return st.Path + " is mounted noexec: Tailscale can't run from it", false
	}
	return "", false
}

// RouterStatus is the router node's status, nil when there is none.
func (m *Manager) RouterStatus() *RouterNodeStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.routerStatusLocked()
}

func (m *Manager) routerStatusLocked() *RouterNodeStatus {
	r := &m.router
	if !r.want && !r.removing && r.pid == 0 {
		return nil
	}
	s := &RouterNodeStatus{StartedBy: "segap", Hostname: r.hostname, NodeID: r.nodeID, Error: r.err}
	if m.bin != nil {
		s.Version = m.bin.Version
	}
	now := m.Now()
	switch {
	case r.own != "":
		s.State, s.StartedBy, s.Own, s.Error = "own", "router", r.own, ""
	case r.removing:
		s.State = "removing"
	case m.install != nil && m.install.State == "running":
		s.State = "installing"
		s.Error = "installing Tailscale " + m.install.Version + " to SegAP storage: " + m.install.Step
	case r.refused != "":
		s.State, s.Error = "refused", r.refused
	case r.pid == 0 && m.storage.Usable() && !m.routerCanUse(m.bin):
		s.State = "notInstalled"
	case r.pid == 0 && !r.nextTry.IsZero() && now.Before(r.nextTry):
		s.State = "down"
		s.Error = strings.TrimPrefix(r.err+"; ", "; ") + fmt.Sprintf("it starts again in %s", r.nextTry.Sub(now).Round(time.Second))
	case r.pid == 0 && r.checking:
		s.State = "starting" // the binary is being checked
	case r.pid == 0 && r.err != "":
		s.State = "error"
	case r.pid == 0 || r.st == nil || now.Sub(r.stAt) >= StaleAfter:
		s.State = "starting"
		if r.probeErr != "" && now.Sub(r.started) > 20*time.Second {
			s.Error = r.probeErr
		}
	default:
		s.State = r.st.BackendState
		if r.opErr != "" && s.Error == "" {
			s.Error = r.opErr
		}
		if self := r.st.Self; self != nil {
			s.IP, s.DNSName = IPv4(self.TailscaleIPs), strings.TrimSuffix(self.DNSName, ".")
			if self.HostName != "" {
				s.Hostname = self.HostName
			}
		}
		if s.State == "NeedsLogin" {
			s.AuthURL = r.st.AuthURL
			if s.AuthURL == "" {
				if mm := authURLRe.FindStringSubmatch(m.readText(m.Paths.routerDir() + "/up.json")); mm != nil {
					s.AuthURL = mm[1]
				}
			}
		}
	}
	if r.pid > 0 {
		s.OnSwap = r.onSwap
		if r.memKB > 0 {
			s.MemMB = float64(r.memKB*10/1024) / 10
		}
	}
	return s
}

// ---------------------------------------------------------------- the pass

// RouterPass keeps the router node as wanted (the controller runs it every second, whether SegAP's networks run or
// not). storageCfg gives the config's tailscaleStorage (asked when the storage is looked for again).
func (m *Manager) RouterPass(storageCfg func() string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := &m.router
	now := m.Now()
	if !r.want && !r.removing {
		if r.pid > 0 || r.upPid > 0 || r.rules {
			m.routerDownLocked(r)
		}
		r.own = ""
		return
	}
	want := m.storageCfg
	if m.binAt.IsZero() || now.Sub(m.binAt) >= binEvery {
		want = storageCfg()
	}
	m.findBinaryLocked(want, now)
	m.routerAdopt(r, now)
	if !r.removing {
		if own := m.ownTailscaleLocked(r, now, false); own != "" {
			if r.own != own {
				m.Logf("tailscale router: %s: SegAP's router node is not started", own)
			}
			r.own = own
			if r.pid > 0 || r.rules {
				m.routerDownLocked(r)
			}
			return
		}
		r.own = ""
	}
	st := m.storage
	b := m.usableBin()
	switch {
	case !st.Usable():
		r.err = "the " + config.DeviceWord + "'s Tailscale needs SegAP storage: an SD card or USB drive with a folder \"segap\""
		if st != nil {
			r.err = st.Error
		}
	case st.NoExec:
		r.err = st.Path + " is mounted noexec: Tailscale can't run from it"
	case !m.routerCanUse(m.bin):
		r.err = "Tailscale isn't installed on SegAP storage"
		if m.install != nil && m.install.State == "failed" {
			r.err = "installing Tailscale failed: " + m.install.Error
		}
		busy := m.install != nil && m.install.State == "running"
		if !busy && !r.removing && (r.installAt.IsZero() || now.Sub(r.installAt) >= 10*time.Minute) {
			r.installAt = now
			m.Logf("tailscale router: no Tailscale on SegAP storage: installing %s", PinnedVersion)
			m.Go(func() {
				if err := m.Install(""); err != nil {
					m.mu.Lock()
					m.router.err = "can't install Tailscale: " + err.Error()
					m.mu.Unlock()
					m.Logf("tailscale router: can't install Tailscale: %v", err)
				}
			})
		}
	case b == nil:
		// Its capabilities are being found out (a couple of seconds): starting, not an error.
		r.checking = m.bin.Error == ""
		if !r.checking {
			r.err = m.bin.Error
		}
	}
	if !st.Usable() || st.NoExec || !m.routerCanUse(b) {
		if r.removing && (r.pid == 0 || now.Sub(r.since) > LogoutLimit) {
			m.routerFinishRemoval(r, st, "there is no Tailscale to sign it out with")
		}
		// The storage or the binary is gone: a node still running from it stops (not while the binary's
		// capabilities are being found out: a node taken over after a segapd restart keeps running).
		if gone := !st.Usable() || st.NoExec || !m.routerCanUse(m.bin); gone && r.pid > 0 && !r.removing {
			m.routerDownLocked(r)
		}
		return
	}
	stateDir := st.Path + "/segap/ts/" + RouterID
	if r.removing {
		m.routerRemovalPass(r, st, stateDir, b, now)
		return
	}
	r.checking = false
	if strings.HasPrefix(r.err, "Tailscale isn't installed") {
		r.err = ""
	}
	if !m.routerDaemonUp(r, stateDir, b, now) {
		return
	}
	m.routerProbe(r, now)
	m.routerSession(r, stateDir, b, now)
	m.routerHousekeeping(r, now)
}

// routerCanUse: the router node runs from SegAP storage, never from a router's own package (GL ships 1.32.3). A
// distribution's package (Paths.Binaries) is as good, and is the one found while it is installed.
func (m *Manager) routerCanUse(b *Binary) bool {
	return b != nil && (b.Source == "storage" || m.Paths.Binaries != nil)
}

// routerAdopt takes over a router node an earlier segapd started (by its pid file).
func (m *Manager) routerAdopt(r *routerNode, now time.Time) {
	if r.pid > 0 {
		return
	}
	data, err := m.Sys.ReadFile(m.Paths.routerDir() + "/pid")
	if err != nil {
		return
	}
	if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && isNode(m.Sys, pid, m.Paths.routerSocket()) {
		r.pid, r.started = pid, now
		if m.bin != nil {
			r.daemon = m.bin.Daemon
		}
		m.Logf("tailscale router: tailscaled (pid %d) is running: taken over", pid)
		m.routerRulesLocked(r, true)
	}
}

// ownTailscaleLocked is why the router has a Tailscale of its own ("" when it hasn't), looked at every 5 s (now:
// at once): a running tailscaled SegAP didn't start, GL's Tailscale switched on, or a tailscale0 while the router
// node doesn't run.
func (m *Manager) ownTailscaleLocked(r *routerNode, now time.Time, fresh bool) string {
	if !fresh && !r.ownAt.IsZero() && now.Sub(r.ownAt) < ProbeEvery {
		return r.ownSeen
	}
	r.ownAt, r.ownSeen = now, m.scanOwnTailscale(r, now)
	return r.ownSeen
}

func (m *Manager) scanOwnTailscale(r *routerNode, now time.Time) string {
	pids, _ := m.Sys.ListDir("/proc")
	for _, p := range pids {
		if p == "" || p[0] < '0' || p[0] > '9' {
			continue
		}
		data, err := m.Sys.ReadFile("/proc/" + p + "/cmdline")
		if err != nil {
			continue
		}
		argv := strings.Split(strings.TrimRight(string(data), "\x00"), "\x00")
		switch {
		case path.Base(argv[0]) != "tailscaled":
		case probeArgs(argv[1:]):
			// A look at the binary (SegAP's own Detect runs `tailscaled --help`), not a daemon: on a slow router
			// with the binary on a USB drive it runs for minutes.
		case !strings.Contains(string(data), "/var/run/segap/") && !strings.Contains(string(data), m.Paths.RunDir+"/") &&
			!strings.Contains(string(data), "--socket="+m.Paths.routerSocket()):
			return "the " + config.DeviceWord + "'s own Tailscale runs (tailscaled, pid " + p + ")"
		case r.pid == 0 && strings.Contains(string(data), "--socket="+m.Paths.routerSocket()):
			// The router node, its pid file lost: taken over.
			r.pid, _ = strconv.Atoi(p)
			r.started = now
		}
	}
	if out, err := m.Sys.Query("uci", "-q", "get", "tailscale.settings.enabled"); err == nil && strings.TrimSpace(out) == "1" {
		return "the router's own Tailscale is switched on"
	}
	if r.pid == 0 && system.Exists(m.Sys, "/sys/class/net/"+render.TsMainIface) {
		return "the " + config.DeviceWord + " has a Tailscale interface of its own (tailscale0)"
	}
	return ""
}

// probeArgs: a tailscaled asked for its help or version only, which never runs as a daemon.
func probeArgs(args []string) bool {
	for _, a := range args {
		switch a {
		case "--help", "-help", "-h", "--version", "-version":
			return true
		}
	}
	return false
}

func (m *Manager) routerHasStateLocked() bool {
	want := m.storageCfg
	if want == "" && m.FileStorage != nil {
		want = m.FileStorage()
	}
	st := m.storage
	if st == nil || !st.Usable() {
		st = m.Paths.storage(m.Sys, want)
	}
	return st.Usable() && system.Exists(m.Sys, st.Path+"/segap/ts/"+RouterID)
}

// routerDaemonArgv starts tailscaled in the host namespace (no private /etc: --accept-dns=false keeps it off the
// router's DNS), its log in RAM.
func routerDaemonArgv(p Paths, daemon, stateDir string, noLogs, nftOnly bool) []string {
	q := func(s string) string { return system.ShellLine([]string{s}) }
	fw := ""
	if nftOnly {
		fw = " TS_DEBUG_FIREWALL_MODE=nftables"
	}
	s := "export HOME=" + q(p.routerDir()) + " TS_LOGS_DIR=" + q(p.routerDir()) + fw + " && exec " + q(daemon) + " --tun=" + render.TsMainIface +
		" --statedir=" + q(stateDir) + " --socket=" + q(p.routerSocket()) + " --port=0"
	if noLogs {
		s += " --no-logs-no-support"
	}
	return []string{"sh", "-c", s + " >>" + q(p.routerDir()+"/tailscaled.log") + " 2>&1"}
}

// routerLoginArgs are `tailscale up`'s flags for the router node.
func routerLoginArgs(p Paths, cli, hostname string) []string {
	return []string{cli, "--socket=" + p.routerSocket(), "up", "--reset", "--hostname=" + hostname, "--accept-dns=false",
		"--accept-routes=false", "--netfilter-mode=off"}
}

// routerDaemonUp keeps the node's tailscaled running: restarted with backoff after a crash, not started while memory
// is short (it counts as a node).
func (m *Manager) routerDaemonUp(r *routerNode, stateDir string, b *Binary, now time.Time) bool {
	if r.pid > 0 && r.daemon != "" && r.daemon != b.Daemon {
		m.Logf("tailscale router: restarting on %s %s", b.Daemon, b.Version)
		m.routerDownLocked(r)
		r.fails, r.nextTry = 0, time.Time{}
	}
	if r.pid > 0 {
		if isNode(m.Sys, r.pid, m.Paths.routerSocket()) {
			if r.fails > 0 && now.Sub(r.started) >= StableAfter {
				r.fails = 0
			}
			m.routerRulesLocked(r, true)
			return true
		}
		ran := now.Sub(r.started)
		r.fails++
		if ran >= StableAfter {
			r.fails = 1
		}
		delay := BackoffFirst << (r.fails - 1)
		if r.fails > 7 || delay > BackoffMax {
			delay = BackoffMax
		}
		r.nextTry = now.Add(delay)
		why := exitReason(m.Sys, m.Paths.routerDir()+"/tailscaled.log")
		m.Logf("tailscale router: tailscaled exited after %s (%s): restarting in %s", ran.Round(time.Second), why, delay)
		m.routerDownLocked(r)
		r.err = "tailscaled exited: " + why
	}
	if now.Before(r.nextTry) {
		return false
	}
	mem, memOK := ReadMemory(m.Sys)
	if memOK && !RouterRAMAllows(mem.EffectiveMB) {
		msg := fmt.Sprintf("not enough memory for the "+config.DeviceWord+"'s Tailscale: %d MB available%s, it needs about %d MB and %d MB must remain",
			mem.EffectiveMB, mem.swapNote(), NodeMB, RouterReserveMB)
		if r.refused != msg {
			m.Logf("tailscale router: %s", msg)
		}
		r.refused, r.nextTry = msg, now.Add(RAMRetry)
		return false
	}
	r.refused = ""
	r.onSwap = memOK && !RouterRAMAllows(mem.AvailableMB)
	if err := m.Sys.Exec("mkdir", "-p", m.Paths.routerDir(), stateDir); err != nil {
		r.err, r.nextTry = "can't make the router node's folders: "+err.Error(), now.Add(NetRetry)
		return false
	}
	_ = m.Sys.Remove(m.Paths.routerDir() + "/tailscaled.log")
	_ = m.Sys.Remove(m.Paths.routerSocket())
	pid, err := m.Sys.Spawn(routerDaemonArgv(m.Paths, b.Daemon, stateDir, b.NoLogs, m.Paths.nftOnly(m.Sys))...)
	if err != nil {
		r.err, r.nextTry = "can't start tailscaled: "+err.Error(), now.Add(NetRetry)
		return false
	}
	_ = m.Sys.WriteFile(m.Paths.routerDir()+"/pid", []byte(strconv.Itoa(pid)+"\n"))
	r.pid, r.daemon, r.started, r.err = pid, b.Daemon, now, ""
	r.st, r.prefs, r.probeAt, r.upPid, r.setAt = nil, nil, time.Time{}, 0, time.Time{}
	m.Logf("tailscale router: tailscaled %s started (pid %d) as %s, state in %s", b.Version, pid, r.hostname, stateDir)
	m.routerRulesLocked(r, true)
	return true
}

// routerRulesLocked adds (on) or deletes the router node's rules.
func (m *Manager) routerRulesLocked(r *routerNode, on bool) {
	if r.rules == on {
		return
	}
	have := map[string]bool{}
	if out, err := m.Sys.Query("ip", "-4", "rule", "show"); err == nil {
		for _, line := range strings.Split(out, "\n") {
			if p, _, ok := strings.Cut(line, ":"); ok {
				have[strings.TrimSpace(p)] = true
			}
		}
	}
	for _, rule := range routerRules {
		switch {
		case on && !have[rule[1]]:
			if err := m.Sys.Exec(append([]string{"ip", "rule", "add"}, rule...)...); err != nil {
				m.Logf("tailscale router: %v", err)
				return
			}
		case !on && have[rule[1]]:
			_ = m.Sys.Exec("ip", "rule", "del", "pref", rule[1])
		}
	}
	r.rules = on
}

// routerDownLocked stops the router node's tailscaled and `tailscale up` and removes its rules and run files; its
// state stays.
func (m *Manager) routerDownLocked(r *routerNode) {
	if r.upPid > 0 && isNode(m.Sys, r.upPid, m.Paths.routerSocket()) {
		_ = m.Sys.Exec("kill", strconv.Itoa(r.upPid))
	}
	pid := r.pid
	if pid == 0 {
		if data, err := m.Sys.ReadFile(m.Paths.routerDir() + "/pid"); err == nil {
			pid, _ = strconv.Atoi(strings.TrimSpace(string(data)))
		}
	}
	if pid > 0 && isNode(m.Sys, pid, m.Paths.routerSocket()) {
		killWait(m.Sys, pid, m.Paths.routerSocket(), m.sleep)
	}
	r.rules = true // looked at again: deleted if there
	m.routerRulesLocked(r, false)
	if system.Exists(m.Sys, m.Paths.routerDir()) {
		_ = m.Sys.Exec("rm", "-rf", m.Paths.routerDir())
	}
	r.pid, r.upPid, r.keyFile, r.st, r.prefs, r.probing, r.op = 0, 0, false, nil, nil, false, ""
	r.gen++
}

// RouterShutdown stops the router node (the service's stop: procd, package removal); its login stays and it starts
// again with the daemon.
func (m *Manager) RouterShutdown() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if r := &m.router; r.pid > 0 || system.Exists(m.Sys, m.Paths.routerDir()) {
		m.routerDownLocked(r)
	}
}

// RouterCleanup stops a router node from what the router holds (without the daemon: `segapd stop`).
func RouterCleanup(s system.System, logf func(string, ...any)) {
	RouterCleanupAt(s, DefaultPaths(), logf)
}

// RouterCleanupAt is RouterCleanup where the files are elsewhere.
func RouterCleanupAt(s system.System, p Paths, logf func(string, ...any)) {
	m := New(s, p, logf)
	m.routerDownLocked(&m.router)
}

func (m *Manager) routerProbe(r *routerNode, now time.Time) {
	if r.probing || now.Sub(r.probeAt) < ProbeEvery-500*time.Millisecond {
		return
	}
	r.probing, r.probeAt = true, now
	gen := r.gen
	m.Go(func() {
		var st *Status
		var pr *Prefs
		data, err := m.Local.Get(m.Paths.routerSocket(), "/localapi/v0/status?peers=false")
		if err == nil {
			st, err = ParseStatus(data)
		}
		if err == nil {
			if pd, perr := m.Local.Get(m.Paths.routerSocket(), "/localapi/v0/prefs"); perr == nil {
				pr, _ = ParsePrefs(pd)
			}
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		r := &m.router
		if r.gen != gen {
			return
		}
		r.probing = false
		if err != nil {
			r.probeErr = err.Error()
			return
		}
		r.st, r.prefs, r.stAt, r.probeErr = st, pr, m.Now(), ""
		if st.Self != nil && st.Self.ID != "" {
			r.nodeID = st.Self.ID
		}
		if st.BackendState != r.logged {
			m.Logf("tailscale router: %s", st.BackendState)
			r.logged = st.BackendState
		}
	})
}

// routerSession signs the node in: with the enrollment's key while it is valid, else `tailscale up` with a login
// link (the status shows it). Once it runs, its name and --accept-dns=false are kept.
func (m *Manager) routerSession(r *routerNode, stateDir string, b *Binary, now time.Time) {
	upAlive := r.upPid > 0 && isNode(m.Sys, r.upPid, m.Paths.routerSocket())
	if r.keyFile && (now.After(r.keyFileUntil) || !upAlive) {
		_ = m.Sys.Remove(m.Paths.routerDir() + "/authkey")
		r.keyFile = false
	}
	if r.key != "" && now.After(r.keyUntil) {
		r.key = ""
		r.err = "the enrollment's Tailscale key expired before the " + config.DeviceWord + "'s Tailscale signed in: sign it in with its login link, or enroll again"
		m.Logf("tailscale router: the enrollment's key expired unused (it was forgotten)")
	}
	st := r.st
	if st == nil || r.op != "" || now.Sub(r.stAt) >= StaleAfter {
		return
	}
	switch st.BackendState {
	case "NeedsLogin", "Stopped", "NoState":
		if st.BackendState == "NoState" && system.Exists(m.Sys, stateDir+"/tailscaled.state") {
			return
		}
		if upAlive || r.keyFile || (!r.upAt.IsZero() && now.Sub(r.upAt) < UpRetry) {
			return
		}
		out := m.Paths.routerDir() + "/up.json"
		argv := routerLoginArgs(m.Paths, b.CLI, r.hostname)
		r.upAt = now
		if r.key != "" {
			pid, err := m.spawnKeyLogin(argv, r.key, m.Paths.routerDir()+"/authkey", out, b)
			if err != nil {
				r.opErr = Redact(err.Error(), r.key)
				return
			}
			r.upPid, r.keyFile, r.keyFileUntil = pid, true, now.Add(KeyLoginTime)
			m.Logf("tailscale router: signing in as %s with the enrollment's key", r.hostname)
			return
		}
		if b.UpJSON {
			argv = append(argv, "--json")
		}
		if b.UpTimeout {
			argv = append(argv, "--timeout=600s")
		}
		pid, err := m.Sys.Spawn("sh", "-c", "exec "+system.ShellLine(argv)+" >"+system.ShellLine([]string{out})+" 2>&1")
		if err != nil {
			r.opErr = err.Error()
			return
		}
		r.upPid = pid
		m.Logf("tailscale router: signing in as %s (tailscale up: its login link shows in the status)", r.hostname)
	case "Running", "Starting", "NeedsMachineAuth":
		if r.key != "" {
			r.key = ""
			r.err = ""
			m.Logf("tailscale router: signed in (%s); the key is forgotten", st.BackendState)
		}
		p := r.prefs
		if st.BackendState == "NeedsMachineAuth" || p == nil || !b.Set || ((r.hostname == "" || p.Hostname == r.hostname) && !p.CorpDNS) || now.Sub(r.setAt) < SetRetry {
			return
		}
		r.op, r.setAt = "set", now
		gen, argv := r.gen, []string{b.CLI, "--socket=" + m.Paths.routerSocket(), "set", "--hostname=" + r.hostname, "--accept-dns=false"}
		if r.hostname == "" { // a host name not known (a restart with an older mgmt.json): the node's own stays
			argv = []string{b.CLI, "--socket=" + m.Paths.routerSocket(), "set", "--accept-dns=false"}
		}
		m.Go(func() {
			err := m.Sys.Exec(argv...)
			m.mu.Lock()
			defer m.mu.Unlock()
			if m.router.gen != gen {
				return
			}
			m.router.op, m.router.probeAt = "", time.Time{}
			if err != nil {
				m.router.opErr = firstLine(err.Error())
				return
			}
			m.router.opErr = ""
		})
	}
}

// routerRemovalPass takes the node through its sign-out (started for it if need be), then stops it and deletes its
// state. After LogoutLimit it is removed anyway.
func (m *Manager) routerRemovalPass(r *routerNode, st *Storage, stateDir string, b *Binary, now time.Time) {
	switch {
	case r.op == "logout":
		return
	case r.op == "done" || !system.Exists(m.Sys, stateDir+"/tailscaled.state"):
		m.routerFinishRemoval(r, st, "")
		return
	case now.Sub(r.since) > LogoutLimit:
		m.routerFinishRemoval(r, st, "it couldn't be started")
		return
	}
	if !m.routerDaemonUp(r, stateDir, b, now) {
		return
	}
	m.routerProbe(r, now)
	if r.st == nil {
		return
	}
	switch r.st.BackendState {
	case "NeedsLogin":
		m.routerFinishRemoval(r, st, "")
		return
	case "NoState":
		return
	}
	r.op = "logout"
	gen, argv := r.gen, []string{b.CLI, "--socket=" + m.Paths.routerSocket(), "logout"}
	m.Go(func() {
		err := m.Sys.Exec(argv...)
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.router.gen != gen {
			return
		}
		if err != nil {
			m.Logf("tailscale router: logout: %v", err)
		} else {
			m.Logf("tailscale router: signed out of the tailnet")
		}
		m.router.op = "done"
	})
}

// routerFinishRemoval stops the node and deletes its state. A pending key (a new enrollment) starts a fresh node.
func (m *Manager) routerFinishRemoval(r *routerNode, st *Storage, notSignedOut string) {
	m.routerDownLocked(r)
	if st.Usable() {
		dir := st.Path + "/segap/ts/" + RouterID
		if notSignedOut != "" && system.Exists(m.Sys, dir+"/tailscaled.state") {
			m.Logf("tailscale router: removed without signing out (%s): delete %s in the Tailscale admin console", notSignedOut, r.hostname)
		}
		if err := m.Sys.Exec("rm", "-rf", dir); err != nil {
			m.Logf("tailscale router: %v", err)
		}
	}
	r.removing, r.op, r.nodeID, r.err, r.fails, r.nextTry = false, "", "", "", 0, time.Time{}
	if r.key == "" && !r.want {
		m.Logf("tailscale router: removed")
	}
}

// routerHousekeeping: its memory (every 15 s) and its log kept under 1 MB (every minute).
func (m *Manager) routerHousekeeping(r *routerNode, now time.Time) {
	if now.Sub(r.memAt) >= 15*time.Second && now.Sub(r.started) >= 5*time.Second {
		r.memAt, r.memKB = now, rssKB(m.Sys, r.pid)
	}
	if now.Sub(r.logAt) >= time.Minute {
		r.logAt = now
		log := m.Paths.routerDir() + "/tailscaled.log"
		if out, err := m.Sys.Query("wc", "-c", log); err == nil {
			if size, err := strconv.Atoi(strings.Fields(out + " 0")[0]); err == nil && size > LogMax {
				_ = m.Sys.Exec("sh", "-c", ": > "+system.ShellLine([]string{log}))
			}
		}
	}
}
