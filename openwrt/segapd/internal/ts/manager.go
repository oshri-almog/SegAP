// Package ts runs the Tailscale node of each SegAP network that uses an exit node or shares its subnet
// (P3-SPEC.md): one tailscaled per network in its own network namespace with a private /etc, joined to the router
// by a veth pair. It ports the Android engine's ts_* functions (mh_engine.sh): slots, the namespace and link,
// login (link, QR code, auth key), exit node with fallback, subnet sharing, restart with backoff, and sign-out.
// The main namespace's part (fw4 zones, ip rules) is rendered from its facts (render.TsInfo).
package ts

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// Paths are the Tailscale part's places.
type Paths struct {
	RunDir   string // /var/run/segap/ts: per node <id>/ (private /etc, nft file, log, pid) and <id>.sock
	FlashDir string // /etc/segap/ts: <id>/slot, and the state without SegAP storage
	Mnt      string // /mnt: where SegAP storage is found
	// For a device without SegAP storage of the router's kind ("" and nil: as on a router).
	RouterDir string    // the router node's run files; "": RouterRunDir
	Storage   string    // a folder that is the storage as it is, on any disk (the nodes are in <Storage>/segap/ts)
	Binaries  *Binaries // where Tailscale's programs may be, each looked up by itself
	NftOnly   bool      // tailscaled is always told to use nftables
	Runner    string    // render.TsInfo.Runner
	// CantRun is why no network's node can run on this device, whatever is installed ("": it can). nil: as on a router.
	CantRun func(system.System) string
}

// Binaries are the paths each of Tailscale's programs may have, the first that exists counts: a distribution's
// package can put them in different folders.
type Binaries struct{ CLI, Daemon []string }

// storage is SegAP's storage here (FindStorage, or the fixed one).
func (p Paths) storage(s system.System, configured string) *Storage {
	if p.Storage == "" {
		return FindStorage(s, configured, p.Mnt)
	}
	st := &Storage{Path: strings.TrimRight(p.Storage, "/")}
	if m := mountOf(readMounts(s), st.Path); m != nil {
		st.Device, st.FS, st.NoExec = m.dev, m.fs, hasOpt(m.opts, "noexec")
	}
	return st
}

// binary is the Tailscale to use here (FindBinary, or an installed one of Binaries before the storage's).
func (p Paths) binary(s system.System, st *Storage) *Binary {
	if p.Binaries != nil {
		b := &Binary{Source: "router", CLI: firstExisting(s, p.Binaries.CLI), Daemon: firstExisting(s, p.Binaries.Daemon)}
		if b.CLI != "" && b.Daemon != "" {
			return b
		}
		return storageBinary(s, st)
	}
	return FindBinary(s, st)
}

func firstExisting(s system.System, paths []string) string {
	for _, p := range paths {
		if system.Exists(s, p) {
			return p
		}
	}
	return ""
}

func (p Paths) nftOnly(s system.System) bool { return p.NftOnly || NftOnly(s) }

func (p Paths) routerDir() string {
	if p.RouterDir != "" {
		return p.RouterDir
	}
	return RouterRunDir
}

func (p Paths) routerSocket() string { return p.routerDir() + "/tailscaled.sock" }

// socket is the socket of group id's node.
func (p Paths) socket(id string) string {
	if p.RunDir == "" {
		return render.TsSocket(id)
	}
	return p.RunDir + "/" + id + ".sock"
}

// daemonSocket is the one its tailscaled was told to make (render.TsNode.OwnSocket).
func (p Paths) daemonSocket(id string) string {
	if p.Runner != "" {
		return render.TsOwnSocket(p.RunDir, id)
	}
	return p.socket(id)
}

// info is a TsInfo with the places that aren't the router's.
func (p Paths) info() *render.TsInfo {
	ti := &render.TsInfo{Runner: p.Runner}
	if p.RunDir != render.TsRunDir {
		ti.RunDir = p.RunDir
	}
	if p.FlashDir != render.TsFlashDir {
		ti.FlashDir = p.FlashDir
	}
	return ti
}

// DefaultPaths are the router's.
func DefaultPaths() Paths {
	return Paths{RunDir: render.TsRunDir, FlashDir: render.TsFlashDir, Mnt: "/mnt"}
}

// Timings and limits.
const (
	ProbeEvery    = 5 * time.Second  // a node's state, as Android's watchdog
	StaleAfter    = 15 * time.Second // no answer for this long: the exit node is not used
	NetRetry      = 30 * time.Second // after a failed namespace setup
	RAMRetry      = 30 * time.Second
	BackoffFirst  = 5 * time.Second // a crashed tailscaled: 5 s, 10 s, 20 s ... 5 min
	BackoffMax    = 5 * time.Minute
	StableAfter   = 2 * time.Minute // running this long resets the backoff
	SetRetry      = time.Minute     // the same settings are sent again at most this often
	UpRetry       = 30 * time.Second
	LogoutLimit   = 2 * time.Minute
	KeyLoginTime  = 2 * time.Minute
	binEvery      = 30 * time.Second
	redetectAfter = 5 * time.Minute // a binary found not to run is looked at again after this (a slow or busy router)
	LogMax        = 1 << 20         // a node's log is emptied above this

	// NodeMB is what one node needs (tailscaled 1.106.6: 36 MB RSS on the GL-MT1300); ReserveMB must remain
	// available after it starts.
	NodeMB    = 36
	ReserveMB = 60
	// RouterReserveMB is what must remain after the router node starts: less than after a network's node, as the
	// router node is the router's way to the management server, and a router with 64 MB of RAM (the GL-MT300N,
	// with swap on its SegAP storage) never has 60 MB left.
	RouterReserveMB = 24
	// SwapCreditMaxMB: free swap counts half, at most this much, on top of MemAvailable (a router with little RAM
	// and a swap file on its SegAP storage, the GL-AR300M: one node, not two).
	SwapCreditMaxMB = 64
)

// node is one group's node at run time.
type node struct {
	id     string
	slot   int
	gen    int // bumped whenever the node is taken down: older background results don't count
	logout bool
	since  time.Time // logout: when it began
	spec   render.TsNode

	ready    bool
	netRetry time.Time
	nftText  string

	pid     int
	daemon  string
	started time.Time
	fails   int
	nextTry time.Time
	refused string
	err     string

	upPid    int
	upAt     time.Time
	keyFile  string
	keyUntil time.Time

	probing  bool
	probeAt  time.Time
	st       *Status
	prefs    *Prefs
	stAt     time.Time
	probeErr string
	// resumed: an earlier segapd started it, its exit node is in use (resumeLocked), and it isn't taken over yet.
	resumed bool
	// oldSocket: the last question at spec.Socket had no answer. It may be an earlier tailscaled's (takeSocket).
	oldSocket bool

	op     string // a CLI operation running: set, logout
	opErr  string
	setKey string
	setAt  time.Time

	exitActive bool
	activeIP   string
	// onSwap: the node started only because free swap was counted (swap on USB storage is slow).
	onSwap bool

	// nodeID is the node's Tailscale stable node ID (Self.ID), kept after it signs out: the server deletes a signed-out
	// node from the tailnet with it.
	nodeID string

	memKB  int
	memAt  time.Time
	logAt  time.Time
	logged string
}

// Result is what a pass tells the controller.
type Result struct {
	Changed bool // the facts changed: render again (rules, zones)
	// Fallback are the groups whose exit node stopped being used: their connections through it are flushed once the
	// rules are back to normal.
	Fallback []string
}

// Manager runs the nodes.
type Manager struct {
	Sys   system.System
	Paths Paths
	Logf  func(format string, a ...any)
	Now   func() time.Time
	Go    func(func())
	Local LocalAPI
	Arch  func() string
	sleep func(time.Duration)

	// taking: one takeSocket at a time. (With two, one could look at what the other then moves.)
	taking sync.Mutex

	mu         sync.Mutex
	active     bool
	cfg        *config.Config
	nodes      map[string]*node
	storageCfg string
	storage    *Storage
	bin        *Binary
	binAt      time.Time
	detecting  bool
	detected   *Binary   // the last binary whose capabilities were found out (a copy)
	redetectAt time.Time // when a binary found not to run is looked at again (zero: it runs, or not looked at)
	mainUp     bool
	install    *InstallState
	gcDone     bool
	looked     bool // resumeLocked has run
	factsKey   string
	// router is the router-level node (router.go).
	router routerNode
	// hostnames are the network nodes' names from ts.authkey, by group id ("": the config's; naming.go).
	hostnames map[string]string
	// FileStorage is the config file's tailscaleStorage (the controller sets it): where the router node's checks
	// look for SegAP storage before the first pass.
	FileStorage func() string
}

// New makes the manager for the router.
func New(s system.System, p Paths, logf func(string, ...any)) *Manager {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	return &Manager{Sys: s, Paths: p, Logf: logf, Now: time.Now, Go: func(f func()) { go f() }, Local: LocalHTTP{},
		Arch: Arch, sleep: time.Sleep, nodes: map[string]*node{}}
}

// SetSleep replaces the waits (tests).
func (m *Manager) SetSleep(f func(time.Duration)) { m.sleep = f }

func (m *Manager) runDir(id string) string  { return m.Paths.RunDir + "/" + id }
func (m *Manager) pidFile(id string) string { return m.runDir(id) + "/pid" }
func (m *Manager) slotFile(id string) string {
	return m.Paths.FlashDir + "/" + id + "/slot"
}

// ---------------------------------------------------------------- slots

func (m *Manager) readSlot(id string) int {
	data, err := m.Sys.ReadFile(m.slotFile(id))
	if err != nil {
		return 0
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || n < 1 || n > render.TsMaxSlot {
		return 0
	}
	return n
}

// usedSlots are the slots of every node known on flash and in memory.
func (m *Manager) usedSlots() map[int]string {
	used := map[int]string{}
	ids, _ := m.Sys.ListDir(m.Paths.FlashDir)
	for _, id := range ids {
		if n := m.readSlot(id); n > 0 {
			used[n] = id
		}
	}
	for id, n := range m.nodes {
		if n.slot > 0 {
			used[n.slot] = id
		}
	}
	return used
}

// slotOf is group id's slot: its own, else the lowest free one (saved when persist). 0 when all 250 are taken.
func (m *Manager) slotOf(id string, persist bool, taken map[int]string) int {
	if n := m.nodes[id]; n != nil && n.slot > 0 {
		return n.slot
	}
	if n := m.readSlot(id); n > 0 {
		return n
	}
	for s := 1; s <= render.TsMaxSlot; s++ {
		if _, ok := taken[s]; ok {
			continue
		}
		taken[s] = id
		if persist {
			if err := m.Sys.WriteFile(m.slotFile(id), []byte(strconv.Itoa(s)+"\n")); err != nil {
				m.Logf("tailscale %s: can't save its slot: %v", id, err)
				return 0
			}
		}
		return s
	}
	return 0
}

// ---------------------------------------------------------------- facts

// Facts are the nodes cfg has (slots given out, saved when persist) and the router's Tailscale, for the renderer.
func (m *Manager) Facts(cfg *config.Config, persist bool) *render.TsInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.factsLocked(cfg, persist)
}

func (m *Manager) factsLocked(cfg *config.Config, persist bool) *render.TsInfo {
	if m.Paths.Runner != "" && !m.looked && cfg != nil {
		m.looked = true
		m.resumeLocked(cfg)
	}
	ti := m.Paths.info()
	ti.MainUp, ti.CantRun = m.mainUp, m.cantRun()
	if m.storage.Usable() {
		ti.Storage = m.storage.Path
	}
	if m.bin != nil && m.bin.Detected && m.bin.Error == "" {
		ti.Daemon, ti.NoLogs, ti.NftOnly = m.bin.Daemon, m.bin.NoLogs, m.Paths.nftOnly(m.Sys)
	}
	taken := m.usedSlots()
	seen := map[string]bool{}
	if cfg != nil {
		for _, g := range cfg.Groups {
			if !g.Enabled || !g.HasTsNode() {
				continue
			}
			slot := m.slotOf(g.ID, persist, taken)
			if slot == 0 {
				continue
			}
			seen[g.ID] = true
			info := render.TsNodeInfo{ID: g.ID, Slot: slot}
			if n := m.nodes[g.ID]; n != nil && !n.logout && n.exitActive && n.activeIP == g.ExitIP() {
				info.ExitActive = true
			}
			ti.Nodes = append(ti.Nodes, info)
		}
	}
	// Nodes signing out keep their zone (their way out) until they are gone.
	var leaving []string
	for id, n := range m.nodes {
		if !seen[id] && n.logout && n.slot > 0 {
			leaving = append(leaving, id)
		}
	}
	sort.Strings(leaving)
	for _, id := range leaving {
		ti.Nodes = append(ti.Nodes, render.TsNodeInfo{ID: id, Slot: m.nodes[id].slot})
	}
	return ti
}

// resumeLocked asks the nodes that an earlier segapd left running, before the first plan is made: a network whose exit node is in use
// keeps it. Else that plan would send it out by the normal internet until the node is taken over and has been asked, for seconds.
// (Not on a router, where it has always been so.)
func (m *Manager) resumeLocked(cfg *config.Config) {
	for _, g := range cfg.Groups {
		if !g.Enabled || !g.UsesExitNode() || m.nodes[g.ID] != nil || m.cantRun() != "" {
			continue
		}
		slot := m.readSlot(g.ID)
		if slot == 0 {
			continue
		}
		spec := m.specFor(g, slot)
		ready, _ := m.Sys.ReadFile(spec.RunDir + "/netready")
		pid, _ := strconv.Atoi(strings.TrimSpace(m.readText(m.pidFile(g.ID))))
		if strings.TrimSpace(string(ready)) != strconv.Itoa(slot) || !isNode(m.Sys, pid, m.Paths.daemonSocket(g.ID)) ||
			!system.Exists(m.Sys, "/sys/class/net/"+spec.Veth) || !system.Exists(m.Sys, "/var/run/netns/"+spec.Netns) || m.takeSocket(spec, false) != nil {
			continue
		}
		data, err := m.Local.Get(spec.Socket, "/localapi/v0/status")
		if err != nil {
			continue
		}
		st, err := ParseStatus(data)
		if err != nil || !exitUsable(st, spec.Exit) {
			continue
		}
		n := &node{id: g.ID, slot: slot, st: st, stAt: m.Now(), exitActive: true, activeIP: spec.Exit, logged: st.BackendState, resumed: true}
		if data, err := m.Local.Get(spec.Socket, "/localapi/v0/prefs"); err == nil {
			n.prefs, _ = ParsePrefs(data)
		}
		if st.Self != nil {
			n.nodeID = st.Self.ID
		}
		m.nodes[g.ID] = n
		m.Logf("exit %s: still in use (node %s, tailscale %s)", g.ID, spec.Exit, st.BackendState)
	}
}

// ---------------------------------------------------------------- the pass

// Pass is one round: find the binary, keep every node that cfg wants running and configured, sign out nodes of
// deleted groups (not while an apply waits for its confirmation: a rollback may bring the group back), probe
// them, and tell the controller when the facts changed. running: SegAP is set up (else every node stops).
func (m *Manager) Pass(cfg *config.Config, running, pending bool) Result {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.Now()
	var res Result
	if !running || cfg == nil {
		if m.active {
			m.stopLocked()
			m.factsKey = ""
		}
		return res
	}
	m.active = true
	m.cfg = cfg
	m.mainUp = ifaceUp(m.Sys, render.TsMainIface)
	needed := false
	for _, g := range cfg.Groups {
		needed = needed || (g.Enabled && g.HasTsNode())
	}
	if !needed && len(m.nodes) == 0 && m.gcDone {
		// Nothing to run: only the router's own Tailscale is followed (access to the tailnet).
		key, _ := json.Marshal(m.factsLocked(cfg, true))
		if string(key) != m.factsKey {
			m.factsKey = string(key)
			res.Changed = true
		}
		return res
	}
	m.findBinaryLocked(cfg.TailscaleStorage(), now)
	devs := map[string]bool{}
	if list, err := m.Sys.ListDir("/sys/class/net"); err == nil {
		for _, d := range list {
			devs[d] = true
		}
	}

	ti := m.factsLocked(cfg, true)
	wanted := map[string]*config.Group{}
	for _, info := range ti.Nodes {
		if g := cfg.Group(info.ID); g != nil && g.Enabled && g.HasTsNode() {
			wanted[info.ID] = g
		}
	}
	for _, id := range sortedIDs(wanted) {
		n := m.nodes[id]
		if n == nil {
			n = &node{id: id, slot: m.readSlot(id)}
			m.nodes[id] = n
		}
		if n.logout {
			m.logoutPass(n, now, devs)
			continue
		}
		before := n.exitActive
		m.runNode(n, wanted[id], now, devs)
		if before && !n.exitActive {
			res.Fallback = append(res.Fallback, id)
		}
	}
	for _, id := range sortedIDs(m.nodes) {
		n := m.nodes[id]
		if wanted[id] != nil {
			continue
		}
		if n.exitActive {
			res.Fallback = append(res.Fallback, id)
			n.exitActive = false
		}
		g := cfg.Group(id)
		switch {
		case n.logout:
			m.logoutPass(n, now, devs)
		case pending:
			// An apply waits for its confirmation: a rollback may bring the node back with its login. It stops; once
			// confirmed, the next gc signs it out if it is still not needed.
			m.Logf("tailscale %s: not needed by the new settings (not confirmed yet): stopping its node", id)
			m.downLocked(n)
			delete(m.nodes, id)
			m.gcDone = false
		case g != nil && g.HasTsNode():
			// The network is switched off: its node stops and keeps its login (and slot) for when it is back on.
			m.Logf("tailscale %s: the network is switched off: stopping its node (it stays signed in)", id)
			m.downLocked(n)
			delete(m.nodes, id)
		default:
			// Deleted, or no exit node and no shared subnet any more: the node signs out of the tailnet, and its state
			// and slot go (flash and storage).
			why := "the network was deleted"
			if g != nil {
				why = "the network no longer uses an exit node or shares its subnet"
			}
			m.Logf("tailscale %s: %s: signing its node out", id, why)
			n.logout, n.since = true, now
			m.logoutPass(n, now, devs)
		}
	}
	if !m.gcDone && !pending {
		m.gcDone = true
		m.gcLocked(cfg, now)
	}
	sort.Strings(res.Fallback)
	key, _ := json.Marshal(m.factsLocked(cfg, true))
	if string(key) != m.factsKey {
		m.factsKey = string(key)
		res.Changed = true
	}
	return res
}

// findBinaryLocked looks for the storage and the binary every 30 s (and when tailscaleStorage, want, changed), and
// has the binary's capabilities found out in the background.
func (m *Manager) findBinaryLocked(want string, now time.Time) {
	if want == m.storageCfg && !m.binAt.IsZero() && now.Sub(m.binAt) < binEvery {
		return
	}
	m.storageCfg, m.binAt = want, now
	m.storage = m.Paths.storage(m.Sys, want)
	b := m.Paths.binary(m.Sys, m.storage)
	// A binary found not to run is looked at again later: on a slow router (a GL-MT300N with the binary on a USB
	// drive) `tailscaled --help` can take over a minute while the router is busy, and the timeout looks like a failure.
	redo := b != nil && m.bin != nil && m.bin.Detected && m.bin.Error != "" && !m.detecting &&
		!m.redetectAt.IsZero() && !now.Before(m.redetectAt)
	switch {
	case b == nil:
		if m.bin != nil {
			m.Logf("tailscale: no Tailscale binary any more")
		}
		m.bin = nil
	case redo || m.bin == nil || m.bin.Daemon != b.Daemon || m.bin.CLI != b.CLI || (b.Version != "" && b.Version != m.bin.Version):
		if redo {
			m.Logf("tailscale: looking at %s again (%s)", b.Daemon, m.bin.Error)
			m.detected, m.redetectAt = nil, time.Time{}
		}
		if d := m.detected; d != nil && d.Daemon == b.Daemon && d.CLI == b.CLI && (b.Version == "" || b.Version == d.Version) {
			c := *d
			m.bin = &c
			return
		}
		m.bin = b
		if !m.detecting {
			m.detecting = true
			d := *b // found out on a copy: the pass reads m.bin meanwhile
			m.Go(func() {
				Detect(m.Sys, &d)
				m.mu.Lock()
				defer m.mu.Unlock()
				m.detecting = false
				c := d
				m.detected = &c
				m.redetectAt = time.Time{}
				if d.Error != "" {
					m.redetectAt = m.Now().Add(redetectAfter)
				}
				m.Logf("tailscale: %s %s (%s): set=%v no-logs=%v up --json=%v --timeout=%v auth-key file:=%v %s", d.Daemon,
					d.Version, d.Source, d.Set, d.NoLogs, d.UpJSON, d.UpTimeout, d.AuthKeyFile, d.Error)
				if m.bin == b {
					cur := d
					m.bin = &cur
				} else {
					m.binAt = time.Time{} // something else was found meanwhile: look again
				}
			})
		}
	}
}

func sortedIDs[T any](m map[string]T) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func ifaceUp(s system.System, dev string) bool {
	data, err := s.ReadFile("/sys/class/net/" + dev + "/flags")
	if err != nil {
		return false
	}
	v, err := strconv.ParseInt(strings.TrimPrefix(strings.TrimSpace(string(data)), "0x"), 16, 64)
	return err == nil && v&1 == 1
}

// usableBin is the binary when nodes can run from it.
func (m *Manager) usableBin() *Binary {
	if m.bin == nil || !m.bin.Detected || m.bin.Error != "" {
		return nil
	}
	return m.bin
}

// specFor is group g's node as it should run now.
func (m *Manager) specFor(g *config.Group, slot int) render.TsNode {
	ti := m.Paths.info()
	if m.storage.Usable() {
		ti.Storage = m.storage.Path
	}
	if b := m.usableBin(); b != nil {
		ti.Daemon, ti.NoLogs, ti.NftOnly = b.Daemon, b.NoLogs, m.Paths.nftOnly(m.Sys)
	}
	spec := render.NewTsNode(g, slot, ti)
	if h := m.nodeHostname(g.ID); h != "" {
		spec.Hostname = h // the management server's name (ts.authkey)
	}
	return spec
}

func (m *Manager) cantRun() string {
	if m.Paths.CantRun == nil {
		return ""
	}
	return m.Paths.CantRun(m.Sys)
}

// runNode keeps a wanted node running and configured.
func (m *Manager) runNode(n *node, g *config.Group, now time.Time, devs map[string]bool) {
	if n.slot == 0 {
		n.slot = m.readSlot(n.id)
	}
	spec := m.specFor(g, n.slot)
	b := m.usableBin()
	why := m.cantRun()
	switch {
	case why != "":
		n.err, b = "SegAP can't run Tailscale for a network here: "+why, nil
	case m.bin == nil:
		n.err = "Tailscale isn't installed: install it to SegAP storage (an SD card or USB drive), or install the " + config.DeviceWord + "'s tailscale package"
	case !m.bin.Detected:
		n.err = "checking the Tailscale binary"
	case m.bin.Error != "":
		n.err = m.bin.Error
	}
	if n.resumed && m.bin != nil && !m.bin.Detected && why == "" && n.activeIP == spec.Exit && now.Sub(n.stAt) < StaleAfter {
		return // it goes on, while the program it runs is looked at
	}
	n.resumed = false
	if b == nil {
		if n.pid > 0 || n.ready {
			m.downLocked(n)
		}
		n.exitActive = false
		return
	}
	if !m.netUp(n, spec, now, devs) {
		n.exitActive = false
		return
	}
	n.spec = spec
	if !m.daemonUp(n, spec, b, now) {
		n.exitActive = false
		return
	}
	n.err = ""
	m.probe(n, spec, now)
	m.session(n, g, spec, b, now)
	fresh := n.st != nil && now.Sub(n.stAt) < StaleAfter
	active := fresh && exitUsable(n.st, spec.Exit)
	if active != n.exitActive {
		state := "down"
		if n.st != nil {
			state = n.st.BackendState
		}
		if active {
			m.Logf("exit %s: active (node %s, tailscale %s)", n.id, spec.Exit, state)
		} else if n.exitActive {
			m.Logf("exit %s: fallback (node %s, tailscale %s)", n.id, spec.Exit, state)
		}
	}
	n.exitActive, n.activeIP = active, spec.Exit
	m.housekeeping(n, now)
}

// netUp makes sure the node's namespace and link exist (built from nothing when missing or half-built), and its
// nft table is the one its settings want.
func (m *Manager) netUp(n *node, spec render.TsNode, now time.Time, devs map[string]bool) bool {
	if n.ready && !devs[spec.Veth] {
		m.Logf("tailscale %s: its link %s is gone: setting it up again", n.id, spec.Veth)
		m.downLocked(n)
	}
	if n.ready && spec.Runner != "" && !system.Exists(m.Sys, "/var/run/netns/"+spec.Netns) {
		// Here a process holds it, and that one has ended. tailscaled goes on in there, but no rule of it could be changed any more.
		m.Logf("tailscale %s: its namespace %s is gone: setting it up again", n.id, spec.Netns)
		m.downLocked(n)
	}
	if !n.ready {
		// A namespace left by an earlier segapd (it restarted): taken over if it was set up completely.
		if data, err := m.Sys.ReadFile(spec.RunDir + "/netready"); err == nil && strings.TrimSpace(string(data)) == strconv.Itoa(n.slot) &&
			devs[spec.Veth] && system.Exists(m.Sys, "/var/run/netns/"+spec.Netns) {
			n.ready = true
			if old, err := m.Sys.ReadFile(spec.RunDir + "/netns.nft"); err == nil {
				n.nftText = string(old)
			}
		}
	}
	if !n.ready {
		if now.Before(n.netRetry) {
			return false
		}
		m.killDaemon(n)
		m.runSteps(spec.DownSteps(), true)
		if err := m.runSteps(spec.NetSteps(), false); err != nil {
			n.err = netError(err)
			n.netRetry = now.Add(NetRetry)
			m.Logf("tailscale %s: %s", n.id, n.err)
			m.runSteps(spec.DownSteps(), true)
			return false
		}
		n.ready, n.nftText = true, spec.NetnsNft()
		m.Logf("tailscale %s: namespace %s and link %s set up (slot %d)", n.id, spec.Netns, spec.Veth, n.slot)
	}
	if want := spec.NetnsNft(); want != n.nftText {
		file := spec.RunDir + "/netns.nft"
		err := m.Sys.WriteFile(file, []byte(want))
		if err == nil {
			err = m.Sys.Exec("ip", "netns", "exec", spec.Netns, "nft", "-f", file)
		}
		if err != nil {
			m.Logf("tailscale %s: nft in its namespace: %v", n.id, err)
		} else {
			n.nftText = want
		}
	}
	return true
}

func netError(err error) string {
	s := err.Error()
	switch {
	case strings.Contains(s, "type veth") || strings.Contains(s, "Unknown device type"):
		return "can't create the node's link: is kmod-veth installed? (" + s + ")"
	case strings.Contains(s, "netns"):
		return "can't create the node's network namespace (" + s + ")"
	}
	return "can't set the node's network up: " + s
}

// runSteps runs a node's steps; best: go on after errors (teardown), else stop at the first.
func (m *Manager) runSteps(steps []render.TsStep, best bool) error {
	for _, s := range steps {
		if s.IfExists != "" && !system.Exists(m.Sys, s.IfExists) {
			continue
		}
		var err error
		if s.File != "" {
			err = m.Sys.WriteFile(s.File, []byte(s.Data))
		} else {
			err = m.Sys.Exec(s.Argv...)
		}
		if err != nil {
			for _, ok := range s.OK {
				if strings.Contains(err.Error(), ok) {
					err = nil
					break
				}
			}
		}
		if err != nil && !best {
			return err
		}
	}
	return nil
}

// processAlive: the process exists.
func processAlive(s system.System, pid int) bool {
	if pid <= 0 {
		return false
	}
	_, err := s.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	return err == nil
}

// isNode: pid is a tailscaled of socket sock (or the shell starting it).
func isNode(s system.System, pid int, sock string) bool {
	if pid <= 0 {
		return false
	}
	data, err := s.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	return err == nil && strings.Contains(string(data), "--socket="+sock)
}

// daemonUp keeps tailscaled running: adopted after a segapd restart, restarted with backoff after a crash, not
// started while memory is short.
func (m *Manager) daemonUp(n *node, spec render.TsNode, b *Binary, now time.Time) bool {
	if n.pid == 0 {
		if data, err := m.Sys.ReadFile(m.pidFile(n.id)); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && isNode(m.Sys, pid, m.Paths.daemonSocket(n.id)) {
				n.pid, n.daemon, n.started = pid, b.Daemon, now
				m.Logf("tailscale %s: tailscaled (pid %d) is running: taken over", n.id, pid)
			}
		}
	}
	if n.pid > 0 && n.daemon != b.Daemon {
		m.Logf("tailscale %s: restarting on %s %s", n.id, b.Daemon, b.Version)
		m.killDaemon(n)
		n.fails, n.nextTry = 0, time.Time{}
	}
	if n.pid > 0 {
		if isNode(m.Sys, n.pid, m.Paths.daemonSocket(n.id)) {
			if n.fails > 0 && now.Sub(n.started) >= StableAfter {
				n.fails = 0
			}
			return true
		}
		ran := now.Sub(n.started)
		n.pid, n.st, n.prefs, n.probing = 0, nil, nil, false
		n.gen++
		n.fails++
		if ran >= StableAfter {
			n.fails = 1
		}
		delay := BackoffFirst << (n.fails - 1)
		if n.fails > 7 || delay > BackoffMax {
			delay = BackoffMax
		}
		n.nextTry = now.Add(delay)
		why := exitReason(m.Sys, spec.Log)
		m.Logf("tailscale %s: tailscaled exited after %s (%s): restarting in %s", n.id, ran.Round(time.Second), why, delay)
		n.err = "tailscaled exited: " + why
		_ = m.Sys.Remove(m.pidFile(n.id))
	}
	if now.Before(n.nextTry) {
		return false
	}
	mem, memOK := ReadMemory(m.Sys)
	if memOK && !RAMAllows(mem.EffectiveMB) {
		msg := fmt.Sprintf("not enough memory for another Tailscale node: %d MB available%s, a node needs about %d MB and %d MB must remain",
			mem.EffectiveMB, mem.swapNote(), NodeMB, ReserveMB)
		if n.refused != msg {
			m.Logf("tailscale %s: %s", n.id, msg)
		}
		n.refused, n.nextTry = msg, now.Add(RAMRetry)
		return false
	}
	n.refused = ""
	n.onSwap = memOK && !RAMAllows(mem.AvailableMB)
	if n.onSwap {
		m.Logf("tailscale %s: starting with swap counted (%d MB available + %d MB of swap)", n.id, mem.AvailableMB, mem.SwapCreditMB)
	}
	if err := m.runSteps(spec.EtcSteps(), false); err != nil {
		n.err = "can't make the node's private /etc: " + err.Error()
		n.nextTry = now.Add(NetRetry)
		return false
	}
	_ = m.Sys.Remove(spec.Log)
	_ = m.Sys.Remove(spec.Socket)
	if spec.OwnSocket != "" {
		_ = m.Sys.Remove(spec.OwnSocket)
	}
	pid, err := m.Sys.SpawnLow(spec.DaemonArgv()...)
	if err != nil {
		n.err = "can't start tailscaled: " + err.Error()
		n.nextTry = now.Add(NetRetry)
		return false
	}
	_ = m.Sys.WriteFile(m.pidFile(n.id), []byte(strconv.Itoa(pid)+"\n"))
	n.pid, n.daemon, n.started = pid, b.Daemon, now
	n.st, n.prefs, n.probeAt, n.setKey, n.upPid = nil, nil, time.Time{}, "", 0
	m.Logf("tailscale %s: tailscaled %s started (pid %d) as %s", n.id, b.Version, pid, spec.Hostname)
	return true
}

// NftOnly: the router has nft and no iptables (plain OpenWrt 22.03+ with firewall4; GL firmware has iptables-nft).
// tailscaled is then told to use nftables: 1.80 (OpenWrt's package) chose iptables otherwise and stopped.
func NftOnly(s system.System) bool {
	for _, p := range []string{"/usr/sbin/iptables", "/sbin/iptables", "/usr/bin/iptables"} {
		if system.Exists(s, p) {
			return false
		}
	}
	return system.Exists(s, "/usr/sbin/nft") || system.Exists(s, "/sbin/nft")
}

// exitReason is why a node's tailscaled stopped, from the end of its log: its last line, or a hint for what is
// known: no TUN device (plain OpenWrt without kmod-tun; GL firmware has it), or tailscaled 1.32, GL's, which can't
// start without iptables (GL firmware has iptables-nft, a plain fw4 router may not). tailscaled 1.106's
// "linuxfw: clear iptables: ... not found" is only a warning: it goes on with nftables.
func exitReason(s system.System, log string) string {
	data, err := s.ReadFile(log)
	if err != nil || len(data) == 0 {
		return "no log"
	}
	if len(data) > 4096 {
		data = data[len(data)-4096:]
	}
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	tun, ipt := false, false
	for _, l := range lines {
		switch {
		case strings.Contains(l, "Missing required package kmod-tun"), strings.Contains(l, "/dev/net/tun: no such file"):
			tun = true
		case strings.Contains(l, `"iptables": executable file not found`) && !strings.Contains(l, "linuxfw: clear iptables"):
			ipt = true
		}
	}
	switch {
	case tun:
		return "the kernel has no TUN device: opkg install kmod-tun"
	case ipt:
		return "this tailscaled needs iptables: opkg install iptables-nft (or install Tailscale " + PinnedVersion + " to SegAP storage)"
	}
	last := lines[len(lines)-1]
	// Its time stamp (2026/12/22 17:21:00) goes.
	if f := strings.SplitN(last, " ", 3); len(f) == 3 && strings.Count(f[0], "/") == 2 {
		last = f[2]
	}
	if len(last) > 200 {
		last = last[:200]
	}
	return last
}

// MemAvailableMB is MemAvailable from /proc/meminfo.
func MemAvailableMB(s system.System) (int, bool) {
	mem, ok := ReadMemory(s)
	return mem.AvailableMB, ok
}

// Memory is what the RAM guard counts: MemAvailable, plus half the free swap (at most SwapCreditMaxMB).
type Memory struct {
	AvailableMB  int
	SwapTotalMB  int
	SwapFreeMB   int
	SwapCreditMB int
	EffectiveMB  int // AvailableMB + SwapCreditMB
}

// ReadMemory reads /proc/meminfo (ok false without MemAvailable).
func ReadMemory(s system.System) (Memory, bool) {
	data, err := s.ReadFile("/proc/meminfo")
	if err != nil {
		return Memory{}, false
	}
	var m Memory
	ok := false
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		kb, err := strconv.Atoi(f[1])
		if err != nil {
			continue
		}
		switch f[0] {
		case "MemAvailable:":
			m.AvailableMB, ok = kb/1024, true
		case "SwapTotal:":
			m.SwapTotalMB = kb / 1024
		case "SwapFree:":
			m.SwapFreeMB = kb / 1024
		}
	}
	m.SwapCreditMB = min(m.SwapFreeMB/2, SwapCreditMaxMB)
	m.EffectiveMB = m.AvailableMB + m.SwapCreditMB
	return m, ok
}

// swapNote says whether swap was counted (for the refusal message).
func (m Memory) swapNote() string {
	switch {
	case m.SwapTotalMB == 0:
		return " (no swap)"
	case m.SwapCreditMB == 0:
		return fmt.Sprintf(" (%d MB in RAM; the swap is full, none counted)", m.AvailableMB)
	}
	return fmt.Sprintf(" (%d MB in RAM + %d MB counted of %d MB free swap)", m.AvailableMB, m.SwapCreditMB, m.SwapFreeMB)
}

// RAMAllows is the RAM guard: another node (NodeMB) still leaves ReserveMB available (MB counted as Memory's
// EffectiveMB: swap included).
func RAMAllows(availMB int) bool { return availMB-NodeMB >= ReserveMB }

// RouterRAMAllows is the RAM guard for the router node: RouterReserveMB remain.
func RouterRAMAllows(availMB int) bool { return availMB-NodeMB >= RouterReserveMB }

// killDaemon stops the node's tailscaled (SIGTERM, then SIGKILL after 3 s) and its `tailscale up`.
func (m *Manager) killDaemon(n *node) {
	if n.upPid > 0 {
		if isNode(m.Sys, n.upPid, n.spec.Socket) || isNode(m.Sys, n.upPid, m.Paths.socket(n.id)) {
			_ = m.Sys.Exec("kill", strconv.Itoa(n.upPid))
		}
		n.upPid = 0
	}
	sock := m.Paths.daemonSocket(n.id)
	pid := n.pid
	if pid == 0 {
		// One an earlier segapd started (its namespace is being rebuilt).
		if data, err := m.Sys.ReadFile(m.pidFile(n.id)); err == nil {
			pid, _ = strconv.Atoi(strings.TrimSpace(string(data)))
		}
	}
	if pid > 0 && isNode(m.Sys, pid, sock) {
		killWait(m.Sys, pid, sock, m.sleep)
	}
	n.pid, n.st, n.prefs, n.probing, n.op = 0, nil, nil, false, ""
	n.gen++
	_ = m.Sys.Remove(m.pidFile(n.id))
}

func killWait(s system.System, pid int, sock string, sleep func(time.Duration)) {
	_ = s.Exec("kill", strconv.Itoa(pid))
	for i := 0; i < 10; i++ {
		if !isNode(s, pid, sock) {
			return
		}
		sleep(300 * time.Millisecond)
	}
	_ = s.Exec("kill", "-9", strconv.Itoa(pid))
}

// downLocked stops a node and takes its namespace and link down; its login stays.
func (m *Manager) downLocked(n *node) {
	m.killDaemon(n)
	spec := n.spec
	if spec.ID == "" {
		spec = render.NewTsNode(&config.Group{ID: n.id, Name: n.id}, n.slot, m.Paths.info())
	}
	m.runSteps(spec.DownSteps(), true)
	n.ready, n.nftText, n.exitActive = false, "", false
}

// probe reads the node's state every 5 s in the background (with the peers when it uses an exit node: whether the
// exit node still offers itself).
func (m *Manager) probe(n *node, spec render.TsNode, now time.Time) {
	if n.probing || now.Sub(n.probeAt) < ProbeEvery-500*time.Millisecond {
		return
	}
	n.probing, n.probeAt = true, now
	gen, sock, peers, anew := n.gen, spec.Socket, spec.Exit != "", n.oldSocket
	m.Go(func() {
		path := "/localapi/v0/status?peers=false"
		if peers {
			path = "/localapi/v0/status"
		}
		var st *Status
		var pr *Prefs
		var data []byte
		err := m.takeSocket(spec, anew)
		if err == nil || anew && system.Exists(m.Sys, sock) { // (The one it has is still the node's.)
			var gerr error
			if data, gerr = m.Local.Get(sock, path); gerr == nil || err == nil {
				err = gerr
			}
		}
		silent := err != nil
		if err == nil {
			st, err = ParseStatus(data)
		}
		if err == nil {
			if pd, perr := m.Local.Get(sock, "/localapi/v0/prefs"); perr == nil {
				pr, _ = ParsePrefs(pd)
			}
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.nodes[n.id] != n || n.gen != gen {
			return
		}
		n.probing, n.oldSocket = false, silent
		if err != nil {
			n.probeErr = err.Error()
			return
		}
		n.st, n.prefs, n.stAt, n.probeErr = st, pr, m.Now(), ""
		if st.Self != nil && st.Self.ID != "" {
			n.nodeID = st.Self.ID
		}
		if s := st.BackendState; s != n.logged {
			m.Logf("tailscale %s: %s", n.id, s)
			n.logged = s
		}
	})
}

// takeSocket makes spec.Socket from the socket that tailscaled made in its own folder (TsNode.OwnSocket). A second name leads to the
// socket itself, whatever happens in that folder later; and that it is a socket is looked at where tailscaled can't change it.
//
// anew: also when there is one. Who didn't answer there may be an earlier tailscaled that has ended, and then another socket is in the
// folder. Or it is the same one and was busy: then both names are one file already, and there is nothing to do. (mv refuses to move a
// name over another one of the same file.)
func (m *Manager) takeSocket(spec render.TsNode, anew bool) error {
	if spec.OwnSocket == "" {
		return nil
	}
	m.taking.Lock()
	defer m.taking.Unlock()
	have := system.Exists(m.Sys, spec.Socket)
	if have && !anew {
		return nil
	}
	name := spec.RunDir + "/socket" // (One that a killed segapd left is written over.)
	if err := m.Sys.Exec("ln", "-P", "-f", "-T", spec.OwnSocket, name); err != nil {
		return err
	}
	if kind, err := m.Sys.Query("stat", "-c", "%F", name); err != nil || strings.TrimSpace(kind) != "socket" {
		_ = m.Sys.Remove(name)
		return fmt.Errorf("%s isn't a socket but a %s", spec.OwnSocket, strings.TrimSpace(kind))
	}
	if have && m.sameFile(name, spec.Socket) {
		return m.Sys.Remove(name)
	}
	return m.Sys.Exec("mv", "-f", "-T", name, spec.Socket)
}

// sameFile: both are names of one file.
func (m *Manager) sameFile(a, b string) bool {
	out, err := m.Sys.Query("stat", "-c", "%d:%i", a, b)
	f := strings.Fields(out)
	return err == nil && len(f) == 2 && f[0] == f[1]
}

// hasState: the node has a saved login.
func (m *Manager) hasState(spec render.TsNode) bool {
	return system.Exists(m.Sys, spec.StateDir+"/tailscaled.state")
}

func (m *Manager) upAlive(n *node) bool { return n.upPid > 0 && isNode(m.Sys, n.upPid, n.spec.Socket) }

// session is Android's ts_session plus apply_instances' settings: a node that isn't signed in gets `tailscale
// up` (its login link shows in the status); a signed-in node gets its name, exit node and shared subnet.
func (m *Manager) session(n *node, g *config.Group, spec render.TsNode, b *Binary, now time.Time) {
	if n.keyFile != "" && (now.After(n.keyUntil) || !m.upAlive(n)) {
		_ = m.Sys.Remove(n.keyFile)
		n.keyFile = ""
	}
	st := n.st
	if st == nil || n.op != "" || now.Sub(n.stAt) >= StaleAfter {
		return
	}
	switch st.BackendState {
	case "NeedsLogin", "Stopped", "NoState":
		// NoState right after a start is normal for a signed-in node: only a node without a login needs one then.
		if st.BackendState == "NoState" && m.hasState(spec) {
			return
		}
		if m.upAlive(n) || n.keyFile != "" || now.Sub(n.upAt) < UpRetry {
			return
		}
		m.startUp(n, spec, b, now)
	case "Running", "Starting":
		if settingsMatch(st, n.prefs, spec) {
			return
		}
		key := settingsKey(spec)
		if key == n.setKey && now.Sub(n.setAt) < SetRetry {
			return
		}
		m.startSet(n, spec, b, key, now)
	}
	// NeedsMachineAuth: signed in, waiting for an admin to approve the device.
}

// loginArgs are `tailscale up`'s flags for a node (Android's).
func loginArgs(spec render.TsNode, b *Binary) []string {
	a := []string{b.CLI, "--socket=" + spec.Socket, "up", "--reset", "--hostname=" + spec.Hostname,
		"--accept-dns=false", "--accept-routes=false", "--netfilter-mode=off"}
	return a
}

// startUp runs `tailscale up` in the background: it asks the control server for a login link (the status shows
// it) and waits for the login, at most 10 minutes. "up --reset" drops the exit node and route: they are set again
// once the node runs.
func (m *Manager) startUp(n *node, spec render.TsNode, b *Binary, now time.Time) {
	argv := loginArgs(spec, b)
	if b.UpJSON {
		argv = append(argv, "--json")
	}
	if b.UpTimeout {
		argv = append(argv, "--timeout=600s")
	}
	out := spec.RunDir + "/up.json"
	pid, err := m.Sys.SpawnLow("sh", "-c", "exec "+system.ShellLine(argv)+" >"+system.ShellLine([]string{out})+" 2>&1")
	n.upAt = now
	if err != nil {
		n.opErr = err.Error()
		return
	}
	n.upPid, n.setKey = pid, ""
	m.Logf("tailscale %s: signing in as %s (tailscale up)", n.id, spec.Hostname)
}

func settingsKey(spec render.TsNode) string {
	r := ""
	if spec.Share {
		r = spec.Subnet
	}
	return spec.Hostname + "|" + spec.Exit + "|" + r
}

// settingsMatch: the node runs with the wanted name, exit node and advertised route.
func settingsMatch(st *Status, p *Prefs, spec render.TsNode) bool {
	if p == nil {
		// Prefs unknown (an old tailscaled): the name and exit node as the status shows them.
		host := st.Self != nil && strings.EqualFold(st.Self.HostName, spec.Hostname)
		exit := spec.Exit == "" && st.ExitNodeStatus == nil || spec.Exit != "" && st.ExitNodeStatus != nil && hasIP(st.ExitNodeStatus.TailscaleIPs, spec.Exit)
		return host && exit
	}
	if p.Hostname != spec.Hostname || p.ExitNodeAllowLANAccess {
		return false
	}
	if spec.Exit == "" {
		if p.ExitNodeID != "" || p.ExitNodeIP != "" {
			return false
		}
	} else if p.ExitNodeIP != spec.Exit && !(st.ExitNodeStatus != nil && hasIP(st.ExitNodeStatus.TailscaleIPs, spec.Exit) && p.ExitNodeIP == "") {
		return false
	}
	var want []string
	if spec.Share {
		want = []string{spec.Subnet}
	}
	got := append([]string{}, p.AdvertiseRoutes...)
	sort.Strings(got)
	return strings.Join(got, ",") == strings.Join(want, ",")
}

// setArgs: `tailscale set` with the node's settings, or on a CLI without "set" (GL's 1.32.3) `tailscale up
// --reset` with every flag.
func setArgs(spec render.TsNode, b *Binary) []string {
	routes := ""
	if spec.Share {
		routes = spec.Subnet
	}
	tail := []string{"--exit-node=" + spec.Exit, "--exit-node-allow-lan-access=false", "--advertise-routes=" + routes}
	if b.Set {
		return append([]string{b.CLI, "--socket=" + spec.Socket, "set", "--hostname=" + spec.Hostname}, tail...)
	}
	a := append(loginArgs(spec, b), tail...)
	if b.UpTimeout {
		a = append(a, "--timeout=30s")
	}
	return a
}

func (m *Manager) startSet(n *node, spec render.TsNode, b *Binary, key string, now time.Time) {
	argv := setArgs(spec, b)
	n.op, n.setKey, n.setAt = "set", key, now
	gen := n.gen
	m.Go(func() {
		err := m.Sys.Exec(argv...)
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.nodes[n.id] != n || n.gen != gen {
			return
		}
		n.op, n.probeAt = "", time.Time{}
		n.setAt = m.Now()
		if err != nil {
			n.opErr = firstLine(err.Error())
			m.Logf("tailscale %s: settings not taken: %v", n.id, err)
			return
		}
		n.opErr = ""
		exit := spec.Exit
		if exit == "" {
			exit = "none"
		}
		m.Logf("tailscale %s: name %s, exit node %s, shared subnet %v", n.id, spec.Hostname, exit, spec.Share)
	})
}

// housekeeping: the node's memory (every 15 s) and its log kept under 1 MB (every minute).
func (m *Manager) housekeeping(n *node, now time.Time) {
	// Not in its first seconds: the pid is still the shell that execs tailscaled.
	if now.Sub(n.memAt) >= 15*time.Second && now.Sub(n.started) >= 5*time.Second {
		n.memAt = now
		n.memKB = rssKB(m.Sys, n.pid)
	}
	if now.Sub(n.logAt) >= time.Minute {
		n.logAt = now
		if out, err := m.Sys.Query("wc", "-c", n.spec.Log); err == nil {
			if size, err := strconv.Atoi(strings.Fields(out + " 0")[0]); err == nil && size > LogMax {
				// Emptied in place: tailscaled appends to the same file.
				_ = m.Sys.Exec("sh", "-c", ": > "+system.ShellLine([]string{n.spec.Log}))
			}
		}
	}
}

func rssKB(s system.System, pid int) int {
	data, err := s.ReadFile("/proc/" + strconv.Itoa(pid) + "/status")
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(data), "\n") {
		if f := strings.Fields(line); len(f) >= 2 && f[0] == "VmRSS:" {
			kb, _ := strconv.Atoi(f[1])
			return kb
		}
	}
	return 0
}

// ---------------------------------------------------------------- stop

// Stop stops every node (logins stay), as SegAP's stop does.
func (m *Manager) Stop() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.stopLocked()
}

func (m *Manager) stopLocked() error {
	for id, n := range m.nodes {
		m.downLocked(n)
		delete(m.nodes, id)
	}
	err := Cleanup(m.Sys, m.Paths, m.Logf)
	m.active, m.gcDone = false, false
	m.factsKey = ""
	return err
}

// Cleanup removes what the Tailscale part may have set up, from what the router holds (after a crash, without the
// daemon): the nodes' tailscaled (by their pid files), their namespaces sgts-*, links sg<N>, exit tables and run
// files. The logins stay. ip rules and fw4 sections are the engine's (Engine.Stop).
func Cleanup(s system.System, p Paths, logf func(string, ...any)) error {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	var errs []string
	ids, _ := s.ListDir(p.RunDir)
	for _, d := range ids {
		if strings.HasSuffix(d, ".sock") {
			continue
		}
		data, err := s.ReadFile(p.RunDir + "/" + d + "/pid")
		if err != nil {
			continue
		}
		if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && isNode(s, pid, p.daemonSocket(d)) {
			killWait(s, pid, p.daemonSocket(d), time.Sleep)
		}
	}
	if out, err := s.Query("ip", "netns", "list"); err == nil {
		for _, line := range strings.Split(out, "\n") {
			if f := strings.Fields(line); len(f) > 0 && strings.HasPrefix(f[0], "sgts-") {
				if err := s.Exec("ip", "netns", "del", f[0]); err != nil {
					errs = append(errs, err.Error())
				}
			}
		}
	}
	devs, _ := s.ListDir("/sys/class/net")
	for _, d := range devs {
		if isVethName(d) {
			if err := s.Exec("ip", "link", "del", d); err != nil && !strings.Contains(err.Error(), "Cannot find") {
				errs = append(errs, err.Error())
			}
		}
	}
	if out, err := s.Query("ip", "-4", "route", "show", "table", "all"); err == nil {
		seen := map[int]bool{}
		for _, line := range strings.Split(out, "\n") {
			f := strings.Fields(line)
			for i := 0; i+1 < len(f); i++ {
				if t, err := strconv.Atoi(f[i+1]); f[i] == "table" && err == nil && render.OwnTsTable(t) && !seen[t] {
					seen[t] = true
					if err := s.Exec("ip", "route", "flush", "table", strconv.Itoa(t)); err != nil {
						errs = append(errs, err.Error())
					}
				}
			}
		}
	}
	if len(ids) > 0 || system.Exists(s, p.RunDir) {
		if err := s.Exec("rm", "-rf", p.RunDir); err != nil {
			errs = append(errs, err.Error())
		}
	}
	if len(errs) > 0 {
		logf("tailscale cleanup: %s", strings.Join(errs, "; "))
		return errors.New("tailscale cleanup: " + strings.Join(errs, "; "))
	}
	return nil
}

func isVethName(d string) bool {
	if !strings.HasPrefix(d, "sg") || len(d) < 3 || strings.HasPrefix(d, "sgts") {
		return false
	}
	n, err := strconv.Atoi(d[2:])
	return err == nil && n >= 1 && n <= render.TsMaxSlot
}
