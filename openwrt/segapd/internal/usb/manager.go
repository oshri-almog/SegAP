package usb

import (
	"encoding/json"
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

// Paths are the files of the USB part.
type Paths struct {
	RunDir       string // /tmp/segap: udhcpc.<id>.pid
	StateFile    string // /tmp/segap/usb.json: what is set up (for a stop after a crash)
	LoginsFile   string // /etc/segap/rc32.json
	TetherMarker string // /etc/segap/state/tethering-off: SegAP turned GL's tethering off
	UCISaveDir   string // /tmp/segap/.uci
	DhcpScript   string // /usr/libexec/segap/udhcpc.sh
}

// DefaultPaths are the router's.
func DefaultPaths() Paths {
	return Paths{
		RunDir:       "/tmp/segap",
		StateFile:    "/tmp/segap/usb.json",
		LoginsFile:   "/etc/segap/rc32.json",
		TetherMarker: "/etc/segap/state/tethering-off",
		UCISaveDir:   "/tmp/segap/.uci",
		DhcpScript:   "/usr/libexec/segap/udhcpc.sh",
	}
}

// Timings of the link state machine (the Android engine's).
const (
	PeerFresh   = 15 * time.Second // a phone-is-the-router board heard from within this is there
	PeerGrace   = 20 * time.Second // no_peer_yet, then no_peer_wrong_mode
	LeaseGrace  = 20 * time.Second // no lease this long after the board appeared: not in LAN mode
	PingEvery   = 10 * time.Second // peer ping, internet probe
	DhcpStartup = 10 * time.Second // a DHCP client just started counts as running (its pid file may lag)
	// A board that is the router and holds a lease but answers neither ARP nor ping this long: the link starts over
	// (a new DHCP client and lease), at most every BoardRestart, doubling up to BoardRestartMax while it stays silent.
	BoardSilent     = 60 * time.Second
	BoardRestart    = 60 * time.Second
	BoardRestartMax = 16 * time.Minute
	MaxSlots        = 4
	clientsEvery    = 5 * time.Second
	statusEvery     = 15 * time.Second
	statusFast      = 5 * time.Second
	pollSlack       = time.Second
)

// lease is what the board's DHCP server gave.
type lease struct {
	IP     string   `json:"ip"`
	Prefix int      `json:"prefix"`
	Net    string   `json:"net"`
	Router string   `json:"router"`
	DNS    []string `json:"dns,omitempty"`
}

// sysctls are an interface's settings before SegAP took it over.
type sysctls struct {
	Iface       string `json:"iface"`
	Ifindex     int    `json:"ifindex"`
	RpFilter    string `json:"rpFilter,omitempty"`
	DisableIPv6 string `json:"disableIpv6,omitempty"`
}

// link is one configured link at run time.
type link struct {
	id      string
	gen     int    // changes whenever the link is taken down: older background results don't count
	mode    string // the direction set up on the interface
	iface   string
	ifindex int
	since   time.Time // when the interface was taken over

	// RC32_ROUTER
	dhcpPid  int
	dhcpAt   time.Time
	lease    *lease
	noLease  time.Time
	hadLease bool
	inetOK   bool
	inetFail int
	probeAt  time.Time // last internet probe started
	probing  bool
	probeRes *bool
	// Both: when the board last answered at its address (PHONE_ROUTER: the board's own; RC32_ROUTER: the lease's
	// router), and the background ping.
	peerSeen time.Time
	pingAt   time.Time
	pinging  bool
	// RC32_ROUTER: restarts of a silent board's link in a row (kept across the restart) and when the last one was.
	silentRestarts int
	silentAt       time.Time
	answered       bool // the board answered (ARP or ping) since the link was taken over, not just its lease

	info    render.UsbLinkInfo
	skipped []string
	logged  string // state + reason last logged
	// PHONE_ROUTER: the link as it last was up, for its firewall while the board restarts (buildFacts).
	held    render.UsbLinkInfo
	heldAt  time.Time
	heldCfg string // the link\'s settings then: other ones end it
}

// Result is what a pass tells the controller.
type Result struct {
	Changed  bool              // the facts changed: re-render the firewall and the pinned networks' routes
	AddLinks []*config.UsbLink // boards whose USB networking was turned on: their new links
}

// Manager is the USB loop.
type Manager struct {
	Sys     system.System
	Paths   Paths
	Logf    func(format string, a ...any)
	Now     func() time.Time
	Go      func(func()) // background work (pings, API calls, console operations)
	Console Console
	HTTP    *HTTP
	Logins  *Logins
	// OnLinkMode saves link id with a new direction once its board confirmed it (called without locks held).
	OnLinkMode func(id, mode string) error
	// OnHandBack is told just before GL's tethering is given back (its ifup restarts GL's Tailscale, and so the
	// management connection); it must not block.
	OnHandBack func()
	// ResetPort resets a hub's port when something is plugged in there (hubport.go); tests replace it. nil: not here.
	ResetPort func(node string, port int) (bool, error)
	// NoTethering: there is no GL tethering to take a board from.
	NoTethering bool
	// Foreign names the network interfaces of boards that are the device's own internet connection (nil: none).
	Foreign func(netdev string) bool

	mu         sync.Mutex
	active     bool
	cfg        *config.Config
	scan       Scan
	links      map[string]*link
	slots      map[string]int
	applied    *render.UsbNet
	facts      render.UsbInfo
	factsKey   string
	known      bool // facts are of a pass
	boardSeen  time.Time
	handBackAt time.Time           // a hand-back of GL's tethering waiting (a remote stop: its answer goes out first)
	orig       map[string]*sysctls // by "iface/ifindex": the boards' interfaces' settings before SegAP changed them
	plugs      map[string]plug
	fresh      map[string]bool      // interfaces that are new since the last applyNet: the kernel has none of their addresses and routes
	descOrig   string               // the kernel's descriptor timeout while SegAP shortened it (hubport.go)
	lost       map[string]lostBoard // boards behind a hub, by serial (hubport.go)
	boards     map[string]*boardState
	probes     map[string]*probe
	ops        map[string]*op
	pending    map[string]pendingLink
	watchUntil time.Time
	consoles   map[string]*sync.Mutex
	udhcpc     string
	savedState string
	tetherErr  string
	lastTether *Tether
}

type plug struct {
	sig   string
	at    time.Time
	count int
}

// New makes the USB loop for the router.
func New(s system.System, p Paths, logf func(string, ...any)) *Manager {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	m := &Manager{Sys: s, Paths: p, Logf: logf, Now: time.Now, Go: func(f func()) { go f() },
		Console: TTY{Dir: "/dev"}, HTTP: NewHTTP(), ResetPort: resetHubPort, lost: map[string]lostBoard{}, fresh: map[string]bool{}}
	m.Logins = &Logins{Sys: s, File: p.LoginsFile}
	m.reset()
	return m
}

func (m *Manager) reset() {
	m.links = map[string]*link{}
	m.slots = map[string]int{}
	m.orig = map[string]*sysctls{}
	if m.plugs == nil {
		m.plugs = map[string]plug{}
	}
	m.boards = map[string]*boardState{}
	if m.probes == nil {
		m.probes = map[string]*probe{}
	}
	if m.ops == nil {
		m.ops = map[string]*op{}
	}
	if m.pending == nil {
		m.pending = map[string]pendingLink{}
	}
	if m.consoles == nil {
		m.consoles = map[string]*sync.Mutex{}
	}
	m.facts = render.UsbInfo{}
	m.factsKey, m.known = "", false
}

// Facts are the links as the renderer needs them (copied). The first plan of a start is made before the first pass,
// which comes up to 2 s after the start is done, and a start waits for the access points: then only the boards are known, and
// none of them as an up link's, so the plan closes them all. (No link works then in any case: Cleanup has just taken the last
// segapd's down.) Without them a segapd that takes over from a crashed one would take away the rules that keep an unused board apart.
func (m *Manager) Facts() *render.UsbInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.known {
		scan := m.scanUSB()
		if devs := scan.Netdevs(); len(devs) > 0 {
			return &render.UsbInfo{Netdevs: devs}
		}
		return nil
	}
	return m.factsCopy()
}

func (m *Manager) factsCopy() *render.UsbInfo {
	if len(m.facts.Netdevs) == 0 && len(m.facts.Links) == 0 {
		return nil
	}
	data, _ := json.Marshal(m.facts)
	var c render.UsbInfo
	_ = json.Unmarshal(data, &c)
	return &c
}

func (m *Manager) udhcpcPath() string {
	if m.udhcpc == "" {
		for _, p := range []string{"/sbin/udhcpc", "/usr/sbin/udhcpc", "/bin/udhcpc", "/usr/bin/udhcpc"} {
			if system.Exists(m.Sys, p) {
				m.udhcpc = p
				break
			}
		}
	}
	return m.udhcpc
}

// ---------------------------------------------------------------- the pass (every 2 s)

// Pass is one round of the USB loop: find the boards, keep GL's tethering off them, run every link, apply the
// links' routing, follow operations, start probes and API polls. running: SegAP is set up (else every link is
// taken down).
func (m *Manager) Pass(cfg *config.Config, running bool) Result {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.Now()
	m.cfg = cfg
	m.scan = m.scanUSB()
	m.pruneOrig()
	m.logPlugs(now)
	if m.anyBoard() {
		m.boardSeen = now
	}
	if !m.handBackAt.IsZero() {
		switch {
		case running && cfg != nil:
			m.handBackAt = time.Time{} // SegAP runs again: the board stays SegAP's
		case !now.Before(m.handBackAt):
			m.handBackAt = time.Time{}
			m.handBackLocked()
		}
	}
	if !running || cfg == nil {
		if m.active {
			// SegAP went down (a rollback to a stopped state): the links go, and GL gets its tethering back.
			_ = m.stopLocked(true)
		}
		return Result{}
	}
	m.active = true
	m.hubPorts(now)
	m.ipv6Off()
	m.tether(now)

	nets := m.liveNets()
	seen := map[string]bool{}
	for _, l := range cfg.UsbLinks {
		seen[l.ID] = true
		rt := m.links[l.ID]
		if rt == nil {
			rt = &link{id: l.ID}
			m.links[l.ID] = rt
		}
		if !l.Enabled {
			if rt.iface != "" {
				m.linkDown(rt, true)
			}
			rt.info = render.UsbLinkInfo{ID: l.ID, Mode: l.Mode, State: "stopped"}
			m.logState(rt)
			continue
		}
		m.linkPass(l, rt, nets, now)
		m.logState(rt)
	}
	for id, rt := range m.links {
		if !seen[id] {
			m.linkDown(rt, true)
			delete(m.links, id)
			delete(m.slots, id)
			m.Logf("usb %s: removed", id)
		}
	}
	m.buildFacts()
	m.applyNet(render.UsbNetFor(cfg, &m.facts))
	m.holdFacts(now)
	m.saveState()

	res := Result{AddLinks: m.pendingReady(now)}
	m.trackOps(now)
	m.probeBoards()
	m.poll(now)
	key, _ := json.Marshal(m.facts)
	if string(key) != m.factsKey {
		m.factsKey = string(key)
		res.Changed = true
	}
	return res
}

func (m *Manager) anyBoard() bool { return len(m.scan.Boards) > 0 }

func (m *Manager) scanUSB() Scan {
	sc := ScanUSB(m.Sys)
	for i := range sc.Boards {
		if b := &sc.Boards[i]; b.Iface != "" && m.Foreign != nil {
			b.Foreign = m.Foreign(b.Iface)
		}
	}
	return sc
}

// logPlugs logs boards plugged in, re-enumerated (a mode switch) and unplugged; at most one line a minute per board.
func (m *Manager) logPlugs(now time.Time) {
	cur := map[string]string{}
	for _, b := range m.scan.Boards {
		sig := b.Product
		if b.Iface != "" {
			sig += " " + b.Iface
		}
		if old, ok := cur[b.Serial]; !ok || len(sig) > len(old) {
			cur[b.Serial] = sig
		}
	}
	say := func(serial, text string) {
		p := m.plugs[serial]
		if now.Sub(p.at) < time.Minute && !p.at.IsZero() {
			p.count++
		} else {
			if p.count > 0 {
				m.Logf("usb board %s: %d more changes in the last minute", serial, p.count)
			}
			m.Logf("usb board %s %s", serial, text)
			p.at, p.count = now, 0
		}
		p.sig = cur[serial]
		m.plugs[serial] = p
	}
	for serial, sig := range cur {
		p, had := m.plugs[serial]
		switch {
		case !had || p.sig == "":
			if strings.HasPrefix(sig, ProductNet) {
				say(serial, "plugged in ("+strings.TrimPrefix(sig, ProductNet+" ")+")")
			} else {
				say(serial, "plugged in with USB networking off (or in flashing/safe mode)")
			}
		case p.sig != sig:
			if strings.HasPrefix(sig, ProductNet) {
				say(serial, "re-enumerated ("+strings.TrimPrefix(sig, ProductNet+" ")+")")
			} else {
				say(serial, "restarted with USB networking off (or in flashing/safe mode)")
			}
		}
	}
	for serial, p := range m.plugs {
		if _, ok := cur[serial]; !ok && p.sig != "" {
			say(serial, "unplugged")
			p = m.plugs[serial]
			p.sig = ""
			m.plugs[serial] = p
		}
	}
}

// origOf is the record of a board interface's own settings (made on first sight).
func (m *Manager) origOf(iface string, ifindex int) (*sysctls, bool) {
	key := fmt.Sprintf("%s/%d", iface, ifindex)
	if o := m.orig[key]; o != nil {
		return o, false
	}
	o := &sysctls{Iface: iface, Ifindex: ifindex}
	m.orig[key] = o
	return o, true
}

// pruneOrig forgets the settings of board interfaces that are gone: a board that restarts or is replugged comes
// back as a new interface (a new index), the old one has nothing left to restore, and the record would grow with
// every re-enumeration. An interface counts as gone only when sysfs says so (its name is missing, or carries
// another index now), never because one scan missed a board.
func (m *Manager) pruneOrig() {
	for key, o := range m.orig {
		v, err := m.Sys.ReadFile("/sys/class/net/" + o.Iface + "/ifindex")
		if err != nil || strings.TrimSpace(string(v)) != strconv.Itoa(o.Ifindex) {
			delete(m.orig, key)
		}
	}
}

func (m *Manager) readSysctl(path string) string {
	if v, err := m.Sys.ReadFile(path); err == nil {
		return strings.TrimSpace(string(v))
	}
	return ""
}

// ipv6Off: no IPv6 on any board's interface, configured or not (nothing filters it there). Its own setting is
// kept for stop.
func (m *Manager) ipv6Off() {
	for _, b := range m.scan.Boards {
		if b.Iface == "" || b.Foreign {
			continue
		}
		o, first := m.origOf(b.Iface, b.Ifindex)
		if !first {
			continue
		}
		path := "/proc/sys/net/ipv6/conf/" + b.Iface + "/disable_ipv6"
		o.DisableIPv6 = m.readSysctl(path)
		_ = m.write(path, "1")
	}
}

func (m *Manager) write(path, value string) error {
	err := m.Sys.WriteFile(path, []byte(value))
	if err != nil && !system.IsNotExist(err) {
		m.Logf("usb: %s: %v", path, err)
	}
	return err
}

// tether is the tethering correction (tethering.go).
func (m *Manager) tether(now time.Time) {
	if m.NoTethering {
		return
	}
	_, markErr := m.Sys.ReadFile(m.Paths.TetherMarker)
	marker := markErr == nil
	if !m.anyBoard() && !marker {
		m.lastTether = nil
		return
	}
	t := readTether(m.Sys)
	t.Marker = marker
	t.Boards = m.scan.Netdevs()
	t.Others = m.scan.Others
	if !m.anyBoard() {
		if m.boardSeen.IsZero() {
			m.boardSeen = now // SegAP just started: the board may still be starting too
		}
		t.NoBoardFor = now.Sub(m.boardSeen)
	}
	a := DecideTethering(t)
	m.lastTether = &t
	if a.Kind == "" || !t.Exists && a.Kind != "forget" {
		return
	}
	var err error
	if a.Kind == "restore" {
		err = m.handBackLocked()
	} else {
		err = applyTether(m.Sys, m.Paths, t, a, m.Logf)
	}
	if err != nil {
		if msg := err.Error(); msg != m.tetherErr {
			m.Logf("usb: GL's tethering: %v", err)
			m.tetherErr = msg
		}
		return
	}
	m.tetherErr = ""
	switch a.Kind {
	case "switch":
		t.Ifname = a.Ifname
	case "disable":
		t.Disabled, t.Marker = true, true
	case "restore":
		t.Disabled, t.Marker = false, false
	case "forget":
		t.Marker = false
	}
}

// ---------------------------------------------------------------- what the router uses (subnet_conflict)

type netEntry struct {
	ip     uint32
	prefix int
	cidr   string
	owner  string // what to show: "if:wan", "network Home", "link u2"...
	kind   string // if | group | net | remote | lease
	link   string
}

// liveNets are the networks the router uses now: the addresses on its interfaces (not the boards' own, not
// SegAP's bridges), SegAP's networks, the router-is-the-router links' subnets, every link's networks behind its
// board, and the boards-are-the-router links' leases.
func (m *Manager) liveNets() []netEntry {
	var out []netEntry
	add := func(cidr, owner, kind, link string) {
		ip, p, ok := config.ParseCIDR(cidr)
		if !ok {
			return
		}
		out = append(out, netEntry{ip: ip, prefix: p, cidr: cidr, owner: owner, kind: kind, link: link})
	}
	on := false
	for _, l := range m.cfg.UsbLinks {
		on = on || l.Enabled
	}
	if !on {
		return nil
	}
	if text, err := m.Sys.Query("ip", "-4", "-o", "addr", "show"); err == nil {
		for _, line := range strings.Split(text, "\n") {
			f := strings.Fields(line)
			if len(f) < 4 || f[2] != "inet" {
				continue
			}
			name := strings.SplitN(f[1], "@", 2)[0]
			if name == "lo" || strings.HasPrefix(name, "br-sg") || m.scan.IsBoardNetdev(name) {
				continue
			}
			add(f[3], "the "+config.DeviceWord+"'s "+name, "if", "")
		}
	}
	for _, g := range m.cfg.Groups {
		if g.Enabled {
			add(g.CIDR(), "network "+g.Name, "group", "")
		}
	}
	for _, l := range m.cfg.UsbLinks {
		if !l.Enabled {
			continue
		}
		if l.IsPhoneRouter() {
			add(l.CIDR(), "link "+l.Label(), "net", l.ID)
		}
		for _, r := range l.RemoteSubnets {
			add(strings.TrimSpace(r), "behind "+l.Label(), "remote", l.ID)
		}
		if rt := m.links[l.ID]; rt != nil && rt.lease != nil && rt.mode == config.ModeRC32Router {
			add(rt.lease.Net, "the lease of "+l.Label(), "lease", l.ID)
		}
	}
	return out
}

// rank is a link's place in the config (earlier boards keep their lease subnet).
func (m *Manager) rank(id string) int {
	for i, l := range m.cfg.UsbLinks {
		if l.ID == id {
			return i
		}
	}
	return len(m.cfg.UsbLinks)
}

// conflict: cidr (of link me) overlaps a network the router uses; the first such, or "". A lease gives way to
// the configured networks and to the boards listed before it.
func (m *Manager) conflict(nets []netEntry, cidr, me string, rc32 bool) string {
	ip, p, ok := config.ParseCIDR(cidr)
	if !ok {
		return ""
	}
	for _, n := range nets {
		if n.link == me {
			continue
		}
		if n.kind == "lease" && (!rc32 || m.rank(n.link) >= m.rank(me)) {
			continue
		}
		if config.Overlaps(ip, p, n.ip, n.prefix) {
			return n.cidr + " (" + n.owner + ")"
		}
	}
	return ""
}

// remotes splits the networks behind a board into those routed and those left out (they overlap the link's own
// subnet or a network the router uses).
func (m *Manager) remotes(nets []netEntry, l *config.UsbLink, linkNet string, rc32 bool) (ok, bad []string) {
	lip, lp, lok := config.ParseCIDR(linkNet)
	ok, bad = []string{}, []string{}
	for _, r := range l.RemoteSubnets {
		r = strings.TrimSpace(r)
		ip, p, valid := config.ParseCIDR(r)
		if !valid || contains(ok, r) || contains(bad, r) {
			continue
		}
		if (lok && config.Overlaps(ip, p, lip, lp)) || m.conflict(nets, r, l.ID, rc32) != "" {
			bad = append(bad, r)
		} else {
			ok = append(ok, r)
		}
	}
	return ok, bad
}

// ---------------------------------------------------------------- one link per pass

func (m *Manager) linkPass(l *config.UsbLink, rt *link, nets []netEntry, now time.Time) {
	b := m.scan.Board(l.Serial)
	if b == nil || !b.Networking() || b.Foreign {
		// Unplugged, or without USB networking: undo it all at once (rules match interface names, and the next
		// board to get this name must not inherit them).
		if rt.iface != "" || rt.dhcpPid != 0 || rt.lease != nil {
			m.linkDown(rt, false)
		}
		rt.info = render.UsbLinkInfo{ID: l.ID, Mode: l.Mode, State: "absent"}
		if b != nil && b.Foreign {
			rt.info.Reason = "foreign"
		}
		return
	}
	// Another interface (replugged, re-enumerated, another board took the name) or another direction: start over.
	if rt.mode != l.Mode || rt.iface != b.Iface || rt.ifindex != b.Ifindex {
		if rt.iface != "" {
			m.linkDown(rt, false)
		}
		if rt.ifindex != b.Ifindex { // the same name can be a new interface: a board that restarted between two passes
			m.fresh[b.Iface] = true
		}
		m.prepare(rt, b)
		rt.mode, rt.iface, rt.ifindex, rt.since = l.Mode, b.Iface, b.Ifindex, now
	}
	// netifd's ifdown of GL's tethering is asynchronous: the interface can go down after SegAP brought it up.
	if flags := m.readSysctl("/sys/class/net/" + b.Iface + "/flags"); flags != "" {
		if v, err := strconv.ParseInt(strings.TrimPrefix(flags, "0x"), 16, 64); err == nil && v&1 == 0 {
			m.Logf("usb %s: %s is down: bringing it up", rt.id, b.Iface)
			if err := m.Sys.Exec("ip", "link", "set", "dev", b.Iface, "up"); err != nil {
				m.Logf("usb %s: %v", rt.id, err)
			}
		}
	}
	if l.IsPhoneRouter() {
		m.phonePass(l, rt, nets, now)
	} else {
		m.rc32Pass(l, rt, nets, now)
	}
}

// prepare takes a board's interface over: IPv6 off before it goes up (no firewall covers it), reverse-path
// filter loose (the internet probe's replies arrive on it while the router's own default route points
// elsewhere), and up (after GL's ifdown it is down).
func (m *Manager) prepare(rt *link, b *Board) {
	base4 := "/proc/sys/net/ipv4/conf/" + b.Iface + "/rp_filter"
	base6 := "/proc/sys/net/ipv6/conf/" + b.Iface + "/disable_ipv6"
	o, first := m.origOf(b.Iface, b.Ifindex)
	if first {
		o.DisableIPv6 = m.readSysctl(base6)
	}
	if o.RpFilter == "" {
		o.RpFilter = m.readSysctl(base4)
	}
	_ = m.write(base6, "1")
	_ = m.write(base4, "2")
	if err := m.Sys.Exec("ip", "link", "set", "dev", b.Iface, "up"); err != nil {
		m.Logf("usb %s: %v", rt.id, err)
	}
}

// linkDown undoes a link: the DHCP client goes, the lease and checks are forgotten (the next routing apply
// removes the addresses, routes and rules). down: the interface isn't SegAP's to use any more (link switched off
// or removed): take it down, if the name still belongs to the same board.
func (m *Manager) linkDown(rt *link, down bool) {
	m.killDhcp(rt)
	if down && rt.iface != "" {
		if v, err := m.Sys.ReadFile("/sys/class/net/" + rt.iface + "/ifindex"); err == nil && strings.TrimSpace(string(v)) == strconv.Itoa(rt.ifindex) {
			_ = m.Sys.Exec("ip", "link", "set", "dev", rt.iface, "down")
		}
	}
	*rt = link{id: rt.id, gen: rt.gen + 1, logged: rt.logged, held: rt.held, heldAt: rt.heldAt, heldCfg: rt.heldCfg}
}

func (m *Manager) phonePass(l *config.UsbLink, rt *link, nets []netEntry, now time.Time) {
	gw, _ := config.ParseIPv4(l.Gateway)
	subnet := l.CIDR()
	ok, bad := m.remotes(nets, l, subnet, false)
	rt.skipped = bad
	rt.info = render.UsbLinkInfo{ID: l.ID, Mode: l.Mode, Iface: rt.iface, IP: config.FormatIPv4(gw), Prefix: l.Prefix,
		Peer: strings.TrimSpace(l.PeerIP), Subnet: subnet, Remotes: ok}
	if c := m.conflict(nets, subnet, l.ID, false); c != "" {
		rt.info.State, rt.info.Reason = "error", "subnet_conflict"
		rt.info.Remotes = nil
		m.noteConflict(rt, subnet+" overlaps "+c)
		return
	}
	// The board answers at its address.
	m.peerAnswers(rt, rt.info.Peer, now, false)
	reason := ""
	if now.Sub(rt.peerSeen) > PeerFresh {
		from := rt.since
		if rt.peerSeen.After(from) {
			from = rt.peerSeen
		}
		if now.Sub(from) < PeerGrace {
			reason = "no_peer_yet"
		} else {
			reason = "no_peer_wrong_mode"
		}
	}
	if reason == "" && len(bad) > 0 {
		reason = "remote_conflict"
	}
	rt.info.State, rt.info.Reason = "up", reason
}

func (m *Manager) noteConflict(rt *link, text string) {
	if rt.logged != "conflict "+text {
		m.Logf("usb %s: %s - not used", rt.id, text)
		rt.logged = "conflict " + text
	}
}

func (m *Manager) ping(iface, dst string, wait int) bool {
	_, err := m.Sys.Query("ping", "-c", "1", "-W", strconv.Itoa(wait), "-I", iface, dst)
	return err == nil
}

// slot is the link's table slot, 0..3 (kept while it runs); -1 if none is free.
func (m *Manager) slot(id string) int {
	if k, ok := m.slots[id]; ok {
		return k
	}
	used := map[int]bool{}
	for _, k := range m.slots {
		used[k] = true
	}
	for k := 0; k < MaxSlots; k++ {
		if !used[k] {
			m.slots[id] = k
			return k
		}
	}
	return -1
}

func (m *Manager) rc32Pass(l *config.UsbLink, rt *link, nets []netEntry, now time.Time) {
	rt.info = render.UsbLinkInfo{ID: l.ID, Mode: l.Mode, Iface: rt.iface}
	k := m.slot(l.ID)
	if k < 0 {
		rt.info.State = "error"
		return
	}
	table := render.UsbTable(k)
	rt.info.Table = table
	if !m.dhcpAlive(rt, now) {
		if m.udhcpcPath() == "" {
			rt.info.State, rt.info.Reason = "error", "no_dhcp_client"
			return
		}
		m.startDhcp(rt, now)
	}
	if ls := rt.lease; ls != nil {
		rt.noLease = time.Time{}
		ok, bad := m.remotes(nets, l, ls.Net, true)
		rt.skipped = bad
		rt.info.IP, rt.info.Prefix, rt.info.Peer, rt.info.Subnet, rt.info.Remotes = ls.IP, ls.Prefix, ls.Router, ls.Net, ok
		if c := m.conflict(nets, ls.Net, l.ID, true); c != "" {
			rt.info.State, rt.info.Reason = "error", "subnet_conflict"
			rt.info.Remotes = nil
			m.noteConflict(rt, ls.Net+" overlaps "+c)
			return
		}
		rt.hadLease = true
		if m.boardSilent(rt, ls.Router, now) {
			return
		}
		if l.InternetSource {
			rt.info.Inet = m.health(rt, now)
		}
		rt.info.State = "up"
		if len(bad) > 0 {
			rt.info.Reason = "remote_conflict"
		}
		return
	}
	rt.probeRes, rt.inetOK, rt.inetFail = nil, false, 0
	if rt.noLease.IsZero() {
		rt.noLease = now
	}
	switch {
	case now.Sub(rt.noLease) >= LeaseGrace:
		// No lease 20 s after the board appeared (or lost it): it is probably not in LAN mode.
		rt.info.State, rt.info.Reason = "noaddr", "no_lease_wrong_mode"
	case rt.hadLease:
		rt.info.State, rt.info.Reason = "noaddr", "no_lease"
	default:
		rt.info.State = "starting"
	}
}

// peerAnswers notes when the board at [peer] answers: a neighbour entry, or a ping in the background at most every
// PingEvery (the loop never waits for one). [strict]: only a confirmed entry (REACHABLE, PERMANENT) counts, not one
// that merely hasn't been used lately (STALE, DELAY): a board that went silent keeps a STALE entry for as long as
// nothing is sent to it.
func (m *Manager) peerAnswers(rt *link, peer string, now time.Time, strict bool) {
	if out, err := m.Sys.Query("ip", "neigh", "show", peer, "dev", rt.iface); err == nil &&
		(strings.Contains(out, "REACHABLE") || strings.Contains(out, "PERMANENT") ||
			(!strict && (strings.Contains(out, "STALE") || strings.Contains(out, "DELAY")))) {
		rt.peerSeen, rt.answered = now, true
		return
	}
	if now.Sub(rt.pingAt) < PingEvery || rt.pinging {
		return
	}
	rt.pingAt, rt.pinging = now, true
	iface, gen := rt.iface, rt.gen
	m.Go(func() {
		ok := m.ping(iface, peer, 1)
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.links[rt.id] == rt && rt.gen == gen {
			rt.pinging = false
			if ok {
				rt.peerSeen, rt.answered = m.Now(), true
			}
		}
	})
}

// boardSilent watches a board that is the router and holds a lease: one that has answered neither ARP nor ping for
// BoardSilent (a board that restarted into a broken USB network, or a DHCP client left on an interface that was
// replaced) makes the link start over: a new interface take-over, DHCP client and lease. At most every
// BoardRestart, doubling up to BoardRestartMax while the board stays silent. It reports whether it did (the link is
// then "starting").
func (m *Manager) boardSilent(rt *link, router string, now time.Time) bool {
	if rt.peerSeen.IsZero() {
		rt.peerSeen = now // the lease itself: the board just answered DHCP
	}
	m.peerAnswers(rt, router, now, true)
	if rt.answered && rt.silentRestarts > 0 {
		m.Logf("usb %s: the board answers again at %s", rt.id, router)
		rt.silentRestarts, rt.silentAt = 0, time.Time{}
	}
	silent := now.Sub(rt.peerSeen)
	if silent < BoardSilent {
		return false
	}
	wait := BoardRestart << min(rt.silentRestarts, 4)
	if wait > BoardRestartMax {
		wait = BoardRestartMax
	}
	if !rt.silentAt.IsZero() && now.Sub(rt.silentAt) < wait {
		return false
	}
	n := rt.silentRestarts + 1
	m.Logf("usb %s: the board has not answered at %s for %s: starting the link over (%d)", rt.id, router, silent.Round(time.Second), n)
	info := rt.info
	m.linkDown(rt, false)
	rt.silentRestarts, rt.silentAt = n, now
	rt.info = render.UsbLinkInfo{ID: info.ID, Mode: info.Mode, Iface: info.Iface, State: "starting"}
	return true
}

// health: the board reaches the internet. A background ping (1.1.1.1, else 8.8.8.8, through the link) every
// 10 s; one success makes the link healthy, two failures in a row unhealthy.
func (m *Manager) health(rt *link, now time.Time) bool {
	if rt.probeRes != nil {
		was := rt.inetOK
		if *rt.probeRes {
			rt.inetOK, rt.inetFail = true, 0
		} else if rt.inetFail++; rt.inetFail >= 2 {
			rt.inetOK = false
		}
		rt.probeRes = nil
		if was != rt.inetOK {
			if rt.inetOK {
				m.Logf("usb %s: the board has internet", rt.id)
			} else {
				m.Logf("usb %s: the board has no internet", rt.id)
			}
		}
	}
	if now.Sub(rt.probeAt) >= PingEvery && !rt.probing {
		rt.probeAt, rt.probing = now, true
		iface, gen := rt.iface, rt.gen
		m.Go(func() {
			ok := m.ping(iface, "1.1.1.1", 2) || m.ping(iface, "8.8.8.8", 2)
			m.mu.Lock()
			defer m.mu.Unlock()
			if m.links[rt.id] == rt && rt.gen == gen {
				rt.probing = false
				rt.probeRes = &ok
			}
		})
	}
	return rt.inetOK
}

func (m *Manager) pidFile(id string) string { return m.Paths.RunDir + "/udhcpc." + id + ".pid" }

// dhcpAlive: the link's udhcpc runs, on its interface.
func (m *Manager) dhcpAlive(rt *link, now time.Time) bool {
	if !rt.dhcpAt.IsZero() && now.Sub(rt.dhcpAt) < DhcpStartup {
		return true
	}
	pid := rt.dhcpPid
	if data, err := m.Sys.ReadFile(m.pidFile(rt.id)); err == nil {
		if p, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil {
			pid = p
		}
	}
	if pid <= 0 {
		return false
	}
	cmd, err := m.Sys.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	if err != nil {
		return false
	}
	args := strings.Split(string(cmd), "\x00")
	return len(args) > 0 && strings.HasSuffix(args[0], "udhcpc") && contains(args, rt.iface)
}

// startDhcp runs the link's DHCP client: its script hands every event to segapd (usb-dhcp-event).
func (m *Manager) startDhcp(rt *link, now time.Time) {
	argv := []string{m.udhcpcPath(), "-i", rt.iface, "-s", m.Paths.DhcpScript, "-p", m.pidFile(rt.id),
		"-b", "-t", "5", "-T", "3", "-A", "10", "-x", "hostname:segap"}
	if !rt.dhcpAt.IsZero() {
		m.killDhcp(rt) // a client that died, or runs on another interface
	}
	pid, err := m.Sys.Spawn(argv...)
	if err != nil {
		m.Logf("usb %s: %v", rt.id, err)
		return
	}
	rt.dhcpPid, rt.dhcpAt = pid, now
}

func (m *Manager) killDhcp(rt *link) {
	pids := map[int]bool{}
	if rt.dhcpPid > 0 {
		pids[rt.dhcpPid] = true
	}
	if data, err := m.Sys.ReadFile(m.pidFile(rt.id)); err == nil {
		if p, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && p > 0 {
			pids[p] = true
		}
	}
	for p := range pids {
		if isUdhcpc(m.Sys, p) {
			_ = m.Sys.Exec("kill", strconv.Itoa(p))
		}
	}
	_ = m.Sys.Remove(m.pidFile(rt.id))
	rt.dhcpPid, rt.dhcpAt = 0, time.Time{}
}

func isUdhcpc(s system.System, pid int) bool {
	cmd, err := s.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	if err != nil {
		return false
	}
	args := strings.Split(string(cmd), "\x00")
	return len(args) > 0 && strings.HasSuffix(args[0], "udhcpc")
}

func (m *Manager) logState(rt *link) {
	s := rt.info.State
	if rt.info.Reason != "" {
		s += " (" + rt.info.Reason + ")"
	}
	if rt.info.Iface != "" {
		s += " on " + rt.info.Iface
	}
	if strings.HasPrefix(rt.logged, "conflict ") && rt.info.Reason == "subnet_conflict" {
		return
	}
	if s != rt.logged {
		m.Logf("usb %s: %s", rt.id, s)
		rt.logged = s
	}
}

// buildFacts makes the renderer's view.
func (m *Manager) buildFacts() {
	f := render.UsbInfo{Netdevs: m.scan.Netdevs()}
	for _, l := range m.cfg.UsbLinks {
		if rt := m.links[l.ID]; rt != nil && l.Enabled {
			f.Links = append(f.Links, rt.info)
		}
	}
	m.facts, m.known = f, true
}

// holdFacts keeps a link in the facts, as it was, while its board restarts (PHONE_ROUTER, for at most RestartGrace):
// the firewall is not written to flash and reloaded twice for every restart, and the board has internet as soon as it
// is back. Only while nothing else on the router has the interface's name: its rules must not meet another device.
func (m *Manager) holdFacts(now time.Time) {
	cfgs := map[string]string{}
	for _, l := range m.cfg.UsbLinks {
		data, _ := json.Marshal(l)
		cfgs[l.ID] = string(data)
		if rt := m.links[l.ID]; rt != nil && !l.Enabled {
			rt.heldAt = time.Time{}
		}
	}
	for i := range m.facts.Links {
		info := &m.facts.Links[i]
		rt := m.links[info.ID]
		switch {
		case info.Mode != config.ModePhoneRouter:
			rt.heldAt = time.Time{}
		case info.Up():
			rt.held, rt.heldAt, rt.heldCfg = *info, now, cfgs[info.ID]
		case rt.heldAt.IsZero():
		case info.State != "absent" || now.Sub(rt.heldAt) >= RestartGrace || rt.heldCfg != cfgs[info.ID] || system.Exists(m.Sys, "/sys/class/net/"+rt.held.Iface):
			rt.heldAt = time.Time{}
		default:
			*info = rt.held
			m.facts.Netdevs = append(m.facts.Netdevs, rt.held.Iface)
			sort.Strings(m.facts.Netdevs)
		}
	}
}

// ---------------------------------------------------------------- DHCP events

// DhcpEvent is what udhcpc's script hands over (its environment).
type DhcpEvent struct {
	Event     string `json:"event"` // deconfig | bound | renew | leasefail | nak
	Interface string `json:"interface"`
	IP        string `json:"ip"`
	Mask      string `json:"mask"`   // prefix length
	Subnet    string `json:"subnet"` // dotted netmask
	Router    string `json:"router"`
	DNS       string `json:"dns"`
}

// Dhcp takes a DHCP client's event. Nothing in it is trusted: udhcpc follows its interface by name, and names move
// between boards on replug, so it counts only for the interface (and ifindex) the client was started on. It
// reports whether the lease changed (the caller then runs a pass, which applies it).
func (m *Manager) Dhcp(ev DhcpEvent) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.active || ev.Interface == "" {
		return false
	}
	var rt *link
	for _, x := range m.links {
		if x.iface == ev.Interface && x.mode == config.ModeRC32Router {
			rt = x
		}
	}
	if rt == nil {
		return false
	}
	if v, err := m.Sys.ReadFile("/sys/class/net/" + rt.iface + "/ifindex"); err != nil || strings.TrimSpace(string(v)) != strconv.Itoa(rt.ifindex) {
		return false
	}
	switch ev.Event {
	case "bound", "renew":
		ip := strings.TrimSpace(ev.IP)
		router := strings.Fields(ev.Router + " ")
		if !CanonicalIPv4(ip) || len(router) == 0 || !CanonicalIPv4(router[0]) {
			m.Logf("usb %s: a lease with a bad address was ignored", rt.id)
			return false
		}
		p, err := strconv.Atoi(strings.TrimSpace(ev.Mask))
		if err != nil {
			if q, ok := maskPrefix(strings.TrimSpace(ev.Subnet)); ok {
				p = q
			} else {
				p = 0
			}
		}
		if p < 16 || p > 30 {
			m.Logf("usb %s: lease %s/%d ignored (the prefix must be /16../30)", rt.id, ip, p)
			return false
		}
		v, _ := config.ParseIPv4(ip)
		n := &lease{IP: ip, Prefix: p, Net: fmt.Sprintf("%s/%d", config.FormatIPv4(config.Network(v, p)), p), Router: router[0]}
		for _, d := range strings.Fields(ev.DNS) {
			if CanonicalIPv4(d) {
				n.DNS = append(n.DNS, d)
			}
		}
		if rt.lease != nil && rt.lease.IP == n.IP && rt.lease.Prefix == n.Prefix && rt.lease.Router == n.Router {
			rt.lease = n
			return false
		}
		m.Logf("usb %s: lease %s/%d from %s", rt.id, ip, p, n.Router)
		rt.lease = n
		return true
	case "deconfig", "leasefail", "nak":
		if rt.lease == nil {
			return false
		}
		m.Logf("usb %s: lease lost (%s)", rt.id, ev.Event)
		rt.lease = nil
		return true
	}
	return false
}

// ---------------------------------------------------------------- the links' routing

func netItems(n *render.UsbNet) (addrs map[string]render.UsbAddr, routes map[string]render.UsbRoute, rules map[string]render.UsbRule) {
	addrs, routes, rules = map[string]render.UsbAddr{}, map[string]render.UsbRoute{}, map[string]render.UsbRule{}
	if n == nil {
		return
	}
	for _, a := range n.Addrs {
		addrs[a.Dev+" "+a.Addr] = a
	}
	for _, r := range n.Routes {
		routes[strings.Join(r.Args(), " ")] = r
	}
	for _, r := range n.Rules {
		rules[strings.Join(r.Args(), " ")] = r
	}
	return
}

// gone: an error that means the thing is already as wanted.
func gone(err error) bool {
	if err == nil {
		return true
	}
	s := err.Error()
	for _, x := range []string{"Cannot assign", "Cannot find device", "No such process", "No such file", "No such device", "not found"} {
		if strings.Contains(s, x) {
			return true
		}
	}
	return false
}

// applyNet changes the routing from what is applied to next, item by item (what failed stays to be retried).
func (m *Manager) applyNet(next *render.UsbNet) {
	pa, pr, pu := netItems(m.applied)
	na, nr, nu := netItems(next)
	now := &render.UsbNet{}
	// Old rules, routes and addresses first; then the new addresses, routes, rules.
	for _, r := range sortedRules(pu) {
		key := strings.Join(r.Args(), " ")
		if _, ok := nu[key]; ok {
			continue
		}
		if err := m.Sys.Exec(append([]string{"ip", "rule", "del"}, r.Args()...)...); !gone(err) {
			m.Logf("usb: %v", err)
			now.Rules = append(now.Rules, r)
		}
	}
	for _, r := range sortedRoutes(pr) {
		key := strings.Join(r.Args(), " ")
		if _, ok := nr[key]; ok {
			continue
		}
		if err := m.Sys.Exec(append([]string{"ip", "route", "del"}, r.Args()...)...); !gone(err) {
			m.Logf("usb: %v", err)
			now.Routes = append(now.Routes, r)
		}
	}
	for _, key := range sortedKeys(pa) {
		a := pa[key]
		if _, ok := na[key]; ok {
			continue
		}
		if err := m.Sys.Exec("ip", "addr", "del", a.Addr, "dev", a.Dev); !gone(err) {
			m.Logf("usb: %v", err)
			now.Addrs = append(now.Addrs, a)
		}
	}
	for _, a := range next.Addrs {
		key := a.Dev + " " + a.Addr
		if _, ok := pa[key]; !ok || m.fresh[a.Dev] {
			if err := m.Sys.Exec("ip", "addr", "replace", a.Addr, "dev", a.Dev); err != nil {
				m.Logf("usb: %v", err)
				continue
			}
		}
		now.Addrs = append(now.Addrs, a)
	}
	for _, r := range next.Routes {
		key := strings.Join(r.Args(), " ")
		if _, ok := pr[key]; !ok || m.fresh[r.Dev] {
			if err := m.Sys.Exec(append([]string{"ip", "route", "replace"}, r.Args()...)...); err != nil {
				m.Logf("usb: %v", err)
				// The link's address may be gone although the saved state has it (the board came back while segapd was
				// not running): the next pass sets it again.
				kept := now.Addrs[:0]
				for _, a := range now.Addrs {
					if a.Dev != r.Dev {
						kept = append(kept, a)
					}
				}
				now.Addrs = kept
				continue
			}
		}
		now.Routes = append(now.Routes, r)
	}
	for _, r := range next.Rules {
		key := strings.Join(r.Args(), " ")
		if _, ok := pu[key]; !ok {
			if err := m.Sys.Exec(append([]string{"ip", "rule", "add"}, r.Args()...)...); err != nil && !strings.Contains(err.Error(), "File exists") {
				m.Logf("usb: %v", err)
				continue
			}
		}
		now.Rules = append(now.Rules, r)
	}
	m.applied = now
	clear(m.fresh)
}

func sortedKeys[T any](m map[string]T) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func sortedRules(m map[string]render.UsbRule) []render.UsbRule {
	var out []render.UsbRule
	for _, k := range sortedKeys(m) {
		out = append(out, m[k])
	}
	return out
}

// sortedRoutes: table routes before the "default" of each table? No: main routes and remotes before a table's
// default, so a table is never left with a default whose subnet route is gone.
func sortedRoutes(m map[string]render.UsbRoute) []render.UsbRoute {
	var out []render.UsbRoute
	for _, k := range sortedKeys(m) {
		out = append(out, m[k])
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Dst == "default" && out[j].Dst != "default" })
	return out
}

// ---------------------------------------------------------------- state file, stop, cleanup

type savedState struct {
	Applied *render.UsbNet `json:"applied,omitempty"`
	Sysctls []sysctls      `json:"sysctls,omitempty"`
}

func (m *Manager) saveState() {
	st := savedState{Applied: m.applied}
	if st.Applied != nil && st.Applied.Empty() {
		st.Applied = nil
	}
	for _, o := range m.orig {
		st.Sysctls = append(st.Sysctls, *o)
	}
	// By name, then index: a board that restarted comes back under the same name with a new index, and an unstable
	// order would make the file differ (and be written, and logged) on every pass.
	sort.Slice(st.Sysctls, func(i, j int) bool {
		if st.Sysctls[i].Iface != st.Sysctls[j].Iface {
			return st.Sysctls[i].Iface < st.Sysctls[j].Iface
		}
		return st.Sysctls[i].Ifindex < st.Sysctls[j].Ifindex
	})
	data, _ := json.Marshal(st)
	if string(data) == m.savedState {
		return
	}
	if st.Applied == nil && len(st.Sysctls) == 0 {
		_ = m.Sys.Remove(m.Paths.StateFile)
	} else if err := m.Sys.WriteFile(m.Paths.StateFile, data); err != nil {
		m.Logf("usb: can't save state: %v", err)
		return
	}
	m.savedState = string(data)
}

// Stop takes every link down and gives GL's tethering back (SegAP's stop).
func (m *Manager) Stop() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.stopLocked(true)
}

// StopLinks takes every link down; GL's tethering is given back by HandBack (SegAP's stop does it last, after the
// Wi-Fi and firewall reloads, so nothing of SegAP's touches the network after the tethering's ifup).
func (m *Manager) StopLinks() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.stopLocked(false)
}

// HandBack gives GL's tethering back now if SegAP took it from a board (the marker), after delay when delay > 0
// (a remote stop: its answer goes out first; the USB pass does it then, unless SegAP runs again by then).
func (m *Manager) HandBack(delay time.Duration) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if delay > 0 {
		if _, err := m.Sys.ReadFile(m.Paths.TetherMarker); err == nil {
			m.handBackAt = m.Now().Add(delay)
		}
		return nil
	}
	m.handBackAt = time.Time{}
	return m.handBackLocked()
}

// handBackLocked gives GL's tethering back (one ifup, which restarts GL's Tailscale once), saying so first.
func (m *Manager) handBackLocked() error {
	if _, err := m.Sys.ReadFile(m.Paths.TetherMarker); err != nil {
		return nil
	}
	m.Logf("usb: handing the HaLow board back to GL's tethering: GL restarts its Tailscale (the management connection reconnects)")
	if m.OnHandBack != nil {
		m.OnHandBack()
	}
	err := restoreTether(m.Sys, m.Paths)
	if err != nil {
		m.Logf("usb: GL's tethering: %v", err)
	}
	return err
}

func (m *Manager) stopLocked(restoreTethering bool) error {
	m.quickEnumeration(false)
	for _, rt := range m.links {
		m.linkDown(rt, false)
	}
	m.applyNet(&render.UsbNet{})
	m.saveState() // with the sysctls of the links' interfaces: Cleanup puts them back
	err := Cleanup(m.Sys, m.Paths, false, m.Logf)
	m.active = false
	m.applied = nil
	m.savedState = ""
	m.reset()
	m.Logf("usb: links stopped")
	if restoreTethering {
		m.handBackAt = time.Time{}
		if herr := m.handBackLocked(); err == nil {
			err = herr
		}
	}
	return err
}

// Cleanup removes what the USB part may have set up, from what the router holds (it works after a crash and
// without the daemon): DHCP clients by pid file, the addresses and sysctls recorded in the state file, rules at
// prefs 950-953, tables 61000-61003, main routes of protocol 83. restoreTethering: also give GL's tethering back.
func Cleanup(s system.System, p Paths, restoreTethering bool, logf func(string, ...any)) error {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	var errs []string
	fail := func(err error) {
		if err != nil && !gone(err) {
			errs = append(errs, err.Error())
		}
	}
	files, _ := s.ListDir(p.RunDir)
	for _, f := range files {
		if !strings.HasPrefix(f, "udhcpc.") || !strings.HasSuffix(f, ".pid") {
			continue
		}
		path := p.RunDir + "/" + f
		if data, err := s.ReadFile(path); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && isUdhcpc(s, pid) {
				fail(s.Exec("kill", strconv.Itoa(pid)))
			}
		}
		fail(s.Remove(path))
	}
	var st savedState
	if data, err := s.ReadFile(p.StateFile); err == nil {
		_ = json.Unmarshal(data, &st)
	}
	if st.Applied != nil {
		for _, a := range st.Applied.Addrs {
			fail(s.Exec("ip", "addr", "del", a.Addr, "dev", a.Dev))
		}
	}
	for _, o := range st.Sysctls {
		if v, err := s.ReadFile("/sys/class/net/" + o.Iface + "/ifindex"); err != nil || strings.TrimSpace(string(v)) != strconv.Itoa(o.Ifindex) {
			continue // gone, or the name belongs to another board now
		}
		if o.RpFilter != "" {
			fail(s.WriteFile("/proc/sys/net/ipv4/conf/"+o.Iface+"/rp_filter", []byte(o.RpFilter)))
		}
		if o.DisableIPv6 != "" {
			fail(s.WriteFile("/proc/sys/net/ipv6/conf/"+o.Iface+"/disable_ipv6", []byte(o.DisableIPv6)))
		}
	}
	if out, err := s.Query("ip", "-4", "rule", "show"); err == nil {
		for _, r := range system.ParseIPRules(out) {
			if r.Pref < render.UsbPrefFirst || r.Pref > render.UsbPrefLast {
				continue
			}
			argv := []string{"ip", "rule", "del", "pref", strconv.Itoa(r.Pref)}
			f := strings.Fields(r.Text)
			for i := 0; i+1 < len(f); i++ {
				if (f[i] == "from" && f[i+1] != "all") || f[i] == "oif" || f[i] == "lookup" {
					argv = append(argv, f[i], f[i+1])
				}
			}
			fail(s.Exec(argv...))
		}
	}
	if out, err := s.Query("ip", "-4", "route", "show", "table", "all"); err == nil {
		seen := map[int]bool{}
		proto := false
		for _, line := range strings.Split(out, "\n") {
			f := strings.Fields(line)
			for i := 0; i+1 < len(f); i++ {
				if f[i] == "table" {
					if t, err := strconv.Atoi(f[i+1]); err == nil && t >= render.UsbTableFirst && t <= render.UsbTableLast {
						seen[t] = true
					}
				}
				if f[i] == "proto" && f[i+1] == render.UsbRouteProto {
					proto = true
				}
			}
		}
		for t := render.UsbTableFirst; t <= render.UsbTableLast; t++ {
			if seen[t] {
				fail(s.Exec("ip", "route", "flush", "table", strconv.Itoa(t)))
			}
		}
		if proto {
			fail(s.Exec("ip", "-4", "route", "flush", "table", "main", "proto", render.UsbRouteProto))
		}
	}
	fail(s.Remove(p.StateFile))
	if restoreTethering {
		fail(restoreTether(s, p))
	}
	if len(errs) > 0 {
		logf("usb cleanup: %s", strings.Join(errs, "; "))
		return fmt.Errorf("usb cleanup: %s", strings.Join(errs, "; "))
	}
	return nil
}
