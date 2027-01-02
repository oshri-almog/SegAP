package ts

import (
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// ---------------------------------------------------------------- sign-out and removal

// logoutPass takes a node through its sign-out: it is brought up if it isn't running (a login is only dropped by
// its own tailscaled), `tailscale logout` runs, then the node and its state go. After LogoutLimit (no binary, no
// memory, no internet) it is removed anyway.
func (m *Manager) logoutPass(n *node, now time.Time, devs map[string]bool) {
	if n.since.IsZero() {
		n.since = now
	}
	if n.op == "logout" {
		return
	}
	g := &config.Group{ID: n.id, Name: n.id, DNS1: "1.1.1.1"}
	if n.slot == 0 {
		n.slot = m.slotOf(n.id, false, m.usedSlots())
	}
	spec := m.specFor(g, n.slot)
	b := m.usableBin()
	if n.op == "done" || !m.hasState(spec) || n.slot == 0 {
		m.finishLogout(n, spec, "")
		return
	}
	if b == nil || now.Sub(n.since) > LogoutLimit {
		reason := "it couldn't be started"
		if b == nil {
			reason = "there is no Tailscale binary"
		}
		m.finishLogout(n, spec, reason)
		return
	}
	if !m.netUp(n, spec, now, devs) {
		return
	}
	n.spec = spec
	if !m.daemonUp(n, spec, b, now) {
		return
	}
	m.probe(n, spec, now)
	st := n.st
	if st == nil {
		return
	}
	switch st.BackendState {
	case "NeedsLogin":
		m.finishLogout(n, spec, "")
		return
	case "NoState":
		return // starting
	}
	n.op = "logout"
	gen, argv := n.gen, []string{b.CLI, "--socket=" + spec.Socket, "logout"}
	m.Go(func() {
		err := m.Sys.Exec(argv...)
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.nodes[n.id] != n || n.gen != gen {
			return
		}
		if err != nil {
			m.Logf("tailscale %s: logout: %v", n.id, err)
		} else {
			m.Logf("tailscale %s: signed out of the tailnet", n.id)
		}
		n.op = "done"
	})
}

// finishLogout stops the node and removes its state (on the storage and on flash, slot included).
func (m *Manager) finishLogout(n *node, spec render.TsNode, notSignedOut string) {
	m.downLocked(n)
	if notSignedOut != "" && m.hasState(spec) {
		m.Logf("tailscale %s: removed without signing out (%s): delete %s in the Tailscale admin console", n.id, notSignedOut, spec.Hostname)
	}
	m.removeState(n.id)
	delete(m.nodes, n.id)
}

func (m *Manager) removeState(id string) {
	delete(m.hostnames, id) // its file goes with the flash dir
	dirs := []string{m.Paths.FlashDir + "/" + id}
	if m.storage.Usable() {
		dirs = append(dirs, m.storage.Path+"/segap/ts/"+id)
	}
	for _, d := range dirs {
		if err := m.Sys.Exec("rm", "-rf", d); err != nil {
			m.Logf("tailscale %s: %v", id, err)
		}
	}
}

// keptIDs are the groups of cfg that have a node (switched on or off): their logins stay.
func keptIDs(cfg *config.Config) map[string]bool {
	out := map[string]bool{}
	if cfg != nil {
		for _, g := range cfg.Groups {
			if g.HasTsNode() {
				out[g.ID] = true
			}
		}
	}
	return out
}

var idRe = regexp.MustCompile(`^[a-z0-9]{1,16}$`)

// gcLocked signs out the nodes that no network of cfg needs: groups it doesn't have, and groups without an exit
// node or a shared subnet (their state dirs on flash and on the storage, a slot file alone included: a node the
// memory guard refused never had a state). It returns their ids.
func (m *Manager) gcLocked(cfg *config.Config, now time.Time) []string {
	known := keptIDs(cfg)
	dirs, _ := m.Sys.ListDir(m.Paths.FlashDir)
	if m.storage.Usable() {
		more, _ := m.Sys.ListDir(m.storage.Path + "/segap/ts")
		dirs = append(dirs, more...)
	}
	seen := map[string]bool{}
	var out []string
	for _, id := range dirs {
		// "router" is the router node's state (router.go), not a network's.
		if seen[id] || known[id] || !idRe.MatchString(id) || id == RouterID {
			continue
		}
		seen[id] = true
		if n := m.nodes[id]; n != nil {
			if !n.logout {
				n.logout, n.since = true, now
			}
		} else {
			m.nodes[id] = &node{id: id, slot: m.readSlot(id), logout: true, since: now}
		}
		if cfg.Group(id) != nil {
			m.Logf("tailscale %s: the network no longer uses an exit node or shares its subnet: signing its node out", id)
		} else {
			m.Logf("tailscale %s: no network has this id: signing its node out", id)
		}
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// GC signs out and removes the nodes of unknown groups now (ts_gc).
func (m *Manager) GC(cfg *config.Config) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.storage == nil {
		m.storage = m.Paths.storage(m.Sys, cfg.TailscaleStorage())
	}
	return m.gcLocked(cfg, m.Now())
}

// ---------------------------------------------------------------- methods

var errNoNode = errors.New("this network has no Tailscale node running (it needs an exit node or sharing, SegAP running, and Save & Apply)")

func (m *Manager) liveNode(id string) (*node, *Binary, error) {
	n := m.nodes[id]
	if n == nil || n.logout {
		return nil, nil, errNoNode
	}
	b := m.usableBin()
	if b == nil || n.pid == 0 || !isNode(m.Sys, n.pid, m.Paths.daemonSocket(n.id)) || m.takeSocket(n.spec, false) != nil {
		return nil, nil, errors.New("this network's Tailscale node isn't running yet")
	}
	return n, b, nil
}

// Login asks for a fresh login link: the node's `tailscale up` starts again (ts_login).
func (m *Manager) Login(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	n, b, err := m.liveNode(id)
	if err != nil {
		return err
	}
	if n.st != nil && n.st.BackendState == "Running" {
		return errors.New("this network's node is signed in already: sign it out first for another account")
	}
	if n.upPid > 0 && isNode(m.Sys, n.upPid, n.spec.Socket) {
		_ = m.Sys.Exec("kill", strconv.Itoa(n.upPid))
	}
	n.upPid = 0
	m.startUp(n, n.spec, b, m.Now())
	n.probeAt = time.Time{}
	return nil
}

var authKeyRe = regexp.MustCompile(`^tskey-[A-Za-z0-9_-]{8,200}$`)

// AuthKey signs the node in with a one-off auth key (ts_auth_key). The key is never logged and never on a
// command line where the CLI can read it from a file (--auth-key=file:<path>, a 0600 file removed right after).
func (m *Manager) AuthKey(id, key string) error {
	key = strings.TrimSpace(key)
	if !authKeyRe.MatchString(key) {
		return errors.New("that is not a Tailscale auth key (tskey-...)")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	n, b, err := m.liveNode(id)
	if err != nil {
		return err
	}
	if n.upPid > 0 && isNode(m.Sys, n.upPid, n.spec.Socket) {
		_ = m.Sys.Exec("kill", strconv.Itoa(n.upPid))
	}
	n.upPid = 0
	spec := n.spec
	file := spec.RunDir + "/authkey"
	pid, err := m.spawnKeyLogin(loginArgs(spec, b), key, file, spec.RunDir+"/up.json", b)
	if err != nil {
		return err
	}
	now := m.Now()
	n.upPid, n.upAt, n.keyFile, n.keyUntil, n.setKey, n.probeAt = pid, now, file, now.Add(KeyLoginTime), "", time.Time{}
	m.Logf("tailscale %s: signing in with an auth key", id)
	return nil
}

// spawnKeyLogin runs `tailscale up` (argv) with a one-off key, its output to out: the key is in a 0600 file the CLI
// reads (--auth-key=file:), or on an older CLI in a 0600 script that removes itself before it runs tailscale. The key
// is never on a command line segapd runs or logs.
func (m *Manager) spawnKeyLogin(argv []string, key, file, out string, b *Binary) (int, error) {
	o := system.ShellLine([]string{out})
	var spawn []string
	if b.AuthKeyFile {
		if err := m.Sys.WriteFile(file, []byte(key+"\n")); err != nil {
			return 0, err
		}
		argv = append(argv, "--auth-key=file:"+file)
		if b.UpTimeout {
			argv = append(argv, "--timeout=120s")
		}
		spawn = []string{"sh", "-c", "exec " + system.ShellLine(argv) + " >" + o + " 2>&1"}
	} else {
		argv = append(argv, "--authkey="+key)
		if err := m.Sys.WriteFile(file, []byte("rm -f \"$0\"\nexec "+system.ShellLine(argv)+" >"+o+" 2>&1\n")); err != nil {
			return 0, err
		}
		spawn = []string{"sh", file}
	}
	pid, err := m.Sys.Spawn(spawn...)
	if err != nil {
		_ = m.Sys.Remove(file)
	}
	return pid, err
}

// Logout signs the node out of the tailnet and removes its state (ts_logout). If the network still wants a node,
// a new one starts afterwards, needing a login.
func (m *Manager) Logout(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := m.nodes[id]
	if n == nil {
		if m.readSlot(id) == 0 && !system.Exists(m.Sys, m.Paths.FlashDir+"/"+id) {
			return errNoNode
		}
		n = &node{id: id, slot: m.readSlot(id)}
		m.nodes[id] = n
	}
	if !n.logout {
		n.logout, n.since = true, m.Now()
		m.Logf("tailscale %s: signing its node out (asked)", id)
	}
	return nil
}

// Restart stops the node's tailscaled; the next pass starts it again, without waiting (ts_restart).
func (m *Manager) Restart(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := m.nodes[id]
	if n == nil || n.logout {
		return errNoNode
	}
	m.killDaemon(n)
	n.fails, n.nextTry, n.refused = 0, time.Time{}, ""
	m.Logf("tailscale %s: restarting its node (asked)", id)
	return nil
}

// ExitNodes are the exit nodes the node's tailnet offers (ts_exit_nodes), read now.
func (m *Manager) ExitNodes(id string) ([]ExitNode, error) {
	m.mu.Lock()
	n, _, err := m.liveNode(id)
	var sock, cur string
	if err == nil {
		sock, cur = n.spec.Socket, n.spec.Exit
		if n.st != nil && n.st.BackendState != "Running" {
			err = fmt.Errorf("this network's node is not signed in (%s)", n.st.BackendState)
		}
	}
	m.mu.Unlock()
	if err != nil {
		return nil, err
	}
	data, err := m.Local.Get(sock, "/localapi/v0/status")
	if err != nil {
		return nil, err
	}
	st, err := ParseStatus(data)
	if err != nil {
		return nil, err
	}
	list := st.ExitNodes()
	for i := range list {
		if list[i].IP == cur {
			list[i].InUse = list[i].InUse || st.ExitNodeStatus != nil
		}
	}
	if list == nil {
		list = []ExitNode{}
	}
	return list, nil
}

// ---------------------------------------------------------------- status

// NodeStatus is a network's node in the status (Android's EXIT/SUBNET lines and more).
type NodeStatus struct {
	State    string      `json:"state"` // tailscaled's BackendState, or: starting, down, refused, error, notInstalled
	Hostname string      `json:"hostname"`
	DNSName  string      `json:"dnsName,omitempty"`
	IP       string      `json:"ip,omitempty"`
	AuthURL  string      `json:"authUrl,omitempty"`
	Exit     *ExitState  `json:"exit,omitempty"`
	Subnet   *SubnetInfo `json:"subnet,omitempty"`
	Version  string      `json:"version,omitempty"`
	MemMB    float64     `json:"memMB,omitempty"`
	Slot     int         `json:"slot,omitempty"`
	// NodeID is the node's Tailscale stable node ID while known (also once it signed out, until it is removed).
	NodeID string   `json:"nodeId,omitempty"`
	Error  string   `json:"error,omitempty"`
	Health []string `json:"health,omitempty"`
	// SigningOut: the node is being signed out and removed.
	SigningOut bool `json:"signingOut,omitempty"`
	// OnSwap: the node started only because free swap was counted (slow when the swap is on USB storage).
	OnSwap bool `json:"onSwap,omitempty"`
}

// ExitState is the exit node of a network.
type ExitState struct {
	IP     string `json:"ip"`
	Name   string `json:"name,omitempty"`
	Online bool   `json:"online"`
	Active bool   `json:"active"` // the network's internet goes through it now (else its normal uplink)
	// Blocked: while it isn't active the network has no internet at all (Paths.CantRun).
	Blocked bool `json:"blocked,omitempty"`
}

// SubnetInfo is the network's subnet shared with the tailnet.
type SubnetInfo struct {
	CIDR     string `json:"cidr"`
	Approved bool   `json:"approved"` // the tailnet routes it to this node (PrimaryRoutes)
}

var authURLRe = regexp.MustCompile(`"AuthURL":\s*"(https://[^"]+)"`)

// Nodes is the status of every network of cfg that has a node, by group id.
func (m *Manager) Nodes(cfg *config.Config) map[string]*NodeStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := map[string]*NodeStatus{}
	if cfg == nil {
		return out
	}
	now := m.Now()
	for _, g := range cfg.Groups {
		if !g.Enabled || !g.HasTsNode() {
			continue
		}
		ns := &NodeStatus{Hostname: g.TailscaleHostname()}
		if h := m.nodeHostname(g.ID); h != "" {
			ns.Hostname = h
		}
		if m.bin != nil {
			ns.Version = m.bin.Version
		}
		if g.UsesExitNode() {
			ns.Exit = &ExitState{IP: g.ExitIP(), Name: g.ExitNodeName, Blocked: m.cantRun() != ""}
		}
		if g.ShareSubnet {
			ns.Subnet = &SubnetInfo{CIDR: g.CIDR()}
		}
		out[g.ID] = ns
		n := m.nodes[g.ID]
		switch {
		case !m.active:
			ns.State = "stopped"
			continue
		case n == nil:
			ns.State = "starting"
			continue
		}
		ns.Slot, ns.NodeID, ns.OnSwap = n.slot, n.nodeID, n.onSwap && n.pid > 0
		if n.logout {
			ns.State, ns.SigningOut = "signingOut", true
			continue
		}
		ns.Error = n.err
		switch {
		case m.cantRun() != "":
			ns.State = "error"
			continue
		case m.bin == nil:
			ns.State = "notInstalled"
			continue
		case n.refused != "":
			ns.State, ns.Error = "refused", n.refused
			continue
		case !n.ready:
			ns.State = "error"
			if n.err == "" || n.err == "checking the Tailscale binary" {
				ns.State = "starting"
			}
			continue
		case n.pid == 0:
			ns.State = "down"
			if !n.nextTry.IsZero() && now.Before(n.nextTry) {
				again := fmt.Sprintf("it starts again in %s", n.nextTry.Sub(now).Round(time.Second))
				if n.err != "" {
					ns.Error = n.err + "; " + again
				} else {
					ns.Error = "tailscaled stopped: " + again
				}
			}
			continue
		case n.st == nil || now.Sub(n.stAt) >= StaleAfter:
			ns.State = "starting"
			if n.probeErr != "" && now.Sub(n.started) > 20*time.Second {
				ns.Error = n.probeErr
			}
			continue
		}
		st := n.st
		ns.State, ns.Health = st.BackendState, st.Health
		if n.opErr != "" && ns.Error == "" {
			ns.Error = n.opErr
		}
		if st.Self != nil {
			ns.IP, ns.DNSName = IPv4(st.Self.TailscaleIPs), strings.TrimSuffix(st.Self.DNSName, ".")
		}
		if st.BackendState == "NeedsLogin" {
			ns.AuthURL = st.AuthURL
			if ns.AuthURL == "" {
				if data, err := m.Sys.ReadFile(n.spec.RunDir + "/up.json"); err == nil {
					if mm := authURLRe.FindSubmatch(data); mm != nil {
						ns.AuthURL = string(mm[1])
					}
				}
			}
		}
		if ns.Exit != nil {
			ns.Exit.Active = n.exitActive && n.activeIP == ns.Exit.IP
			if st.ExitNodeStatus != nil && hasIP(st.ExitNodeStatus.TailscaleIPs, ns.Exit.IP) {
				ns.Exit.Online = st.ExitNodeStatus.Online
			}
			if p := st.peerByIP(ns.Exit.IP); p != nil {
				ns.Exit.Online = ns.Exit.Online || p.Online
				if ns.Exit.Name == "" {
					ns.Exit.Name = p.Name()
				}
			}
		}
		if ns.Subnet != nil && st.Self != nil {
			for _, r := range st.Self.PrimaryRoutes {
				if r == ns.Subnet.CIDR {
					ns.Subnet.Approved = true
				}
			}
		}
		if n.memKB > 0 {
			ns.MemMB = float64(n.memKB*10/1024) / 10
		}
	}
	return out
}

// Info is ts_info: the binary, the storage, an install in progress, the router's own Tailscale and the memory.
type Info struct {
	Pinned         string        `json:"pinned"`
	Arch           string        `json:"arch"`
	Binary         *Binary       `json:"binary"`
	Storage        *Storage      `json:"storage"`
	Install        *InstallState `json:"install,omitempty"`
	RouterUp       bool          `json:"routerUp"` // the router's own Tailscale (tailscale0) is up
	MemAvailableMB int           `json:"memAvailableMB"`
	SwapFreeMB     int           `json:"swapFreeMB"`
	// SwapCreditMB is the part of the free swap the guard counts; MemEffectiveMB = MemAvailableMB + SwapCreditMB.
	SwapCreditMB   int  `json:"swapCreditMB"`
	MemEffectiveMB int  `json:"memEffectiveMB"`
	NodeMB         int  `json:"nodeMB"`
	ReserveMB      int  `json:"reserveMB"`
	CanStartNode   bool `json:"canStartNode"`
	Nodes          int  `json:"nodes"` // nodes running (the router node included)
	// RouterNode is the router-level node SegAP runs for the management connection (P5b), when there is one.
	RouterNode *RouterNodeStatus `json:"routerNode,omitempty"`
}

// Info gathers ts_info. cfg (the file's config when SegAP is stopped) names the configured storage. detect: find
// out what a binary the nodes haven't used yet can do (runs it: about 2 s on a MIPS router, minutes on a GL-MT300N
// with the binary on a USB drive; the status doesn't). Not while the manager is finding out already: it says then.
func (m *Manager) Info(cfg *config.Config, detect bool) Info {
	m.mu.Lock()
	storageCfg := m.storageCfg
	if cfg != nil {
		storageCfg = cfg.TailscaleStorage()
	}
	var inst *InstallState
	if m.install != nil {
		c := *m.install
		inst = &c
	}
	running := 0
	for _, n := range m.nodes {
		if n.pid > 0 && !n.logout {
			running++
		}
	}
	if m.router.pid > 0 {
		running++ // the router node counts as a node (the memory guard sees its RAM gone too)
	}
	known := m.detected
	detecting := m.detecting
	rn := m.routerStatusLocked()
	m.mu.Unlock()
	st := m.Paths.storage(m.Sys, storageCfg)
	if st != nil && st.Error == "" {
		st.FreeMB = FreeMB(m.Sys, st.Path)
	}
	var b *Binary
	if fb := m.Paths.binary(m.Sys, st); fb != nil {
		switch {
		case known != nil && known.Daemon == fb.Daemon && known.CLI == fb.CLI && (fb.Version == "" || fb.Version == known.Version):
			c := *known
			b = &c
		case detect && !detecting:
			Detect(m.Sys, fb)
			m.mu.Lock()
			m.detected = fb
			m.mu.Unlock()
			c := *fb
			b = &c
		default:
			b = fb // not run yet: its capabilities unknown (detected false)
		}
	}
	mem, _ := ReadMemory(m.Sys)
	return Info{
		Pinned: PinnedVersion, Arch: m.Arch(), Binary: b, Storage: st, Install: inst,
		RouterUp: ifaceUp(m.Sys, render.TsMainIface), MemAvailableMB: mem.AvailableMB, SwapFreeMB: mem.SwapFreeMB,
		SwapCreditMB: mem.SwapCreditMB, MemEffectiveMB: mem.EffectiveMB, NodeMB: NodeMB, ReserveMB: ReserveMB,
		CanStartNode: RAMAllows(mem.EffectiveMB), Nodes: running, RouterNode: rn,
	}
}
