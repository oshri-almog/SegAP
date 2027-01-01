// Package apply puts a render.Plan on the router: it compares the plan with what is applied and changes only what
// differs, obeying the hard rules of P1-SPEC.md (no netifd interfaces or reloads; `wifi reload <radio>` only for
// radios whose SegAP settings changed; `fw4 reload` only when SegAP's firewall sections changed). It also runs the
// apply/confirm/rollback state machine (controller.go).
package apply

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Paths are the files segapd owns.
type Paths struct {
	ConfigFile     string // /etc/segap/config.json
	PrevConfigFile string // /etc/segap/config.prev.json
	StoppedMarker  string // /etc/segap/stopped: stay stopped at boot
	PendingFile    string // /etc/segap/pending.json: an apply waiting for confirm (survives a reboot)
	RadioOrigFile  string // /etc/segap/radio-orig.json: radio settings before SegAP changed them
	RadioOrderFile string // /etc/segap/radio-order.json: the radios' option order before SegAP changed them
	RunDir         string // /tmp/segap
	StateFile      string // /tmp/segap/state.json: the applied plan
	PortsFile      string // /tmp/segap/ports.json: VLAN port -> bridge, for `segapd hotplug`
	DirtyFile      string // /tmp/segap/dirty: an apply failed half-way; the next one reloads Wi-Fi and firewall
	NftFile        string // /tmp/segap/segap.nft
	UCISaveDir     string // /tmp/segap/.uci: uci -t, so LuCI's own pending changes are never committed by SegAP
	Socket         string // /var/run/segapd.sock
	LeaseFile      string // default dnsmasq leases file
	Usb            usb.Paths
}

// DefaultPaths are the router paths.
func DefaultPaths() Paths {
	return Paths{
		ConfigFile:     "/etc/segap/config.json",
		PrevConfigFile: "/etc/segap/config.prev.json",
		StoppedMarker:  "/etc/segap/stopped",
		PendingFile:    "/etc/segap/pending.json",
		RadioOrigFile:  "/etc/segap/radio-orig.json",
		RadioOrderFile: "/etc/segap/radio-order.json",
		RunDir:         "/tmp/segap",
		StateFile:      "/tmp/segap/state.json",
		PortsFile:      "/tmp/segap/ports.json",
		DirtyFile:      "/tmp/segap/dirty",
		NftFile:        "/tmp/segap/segap.nft",
		UCISaveDir:     "/tmp/segap/.uci",
		Socket:         "/var/run/segapd.sock",
		LeaseFile:      "/tmp/dhcp.leases",
		Usb:            usb.DefaultPaths(),
	}
}

// Report says what an apply changed.
type Report struct {
	Changed          bool     `json:"changed"`
	ReloadedRadios   []string `json:"reloadedRadios,omitempty"`
	FirewallReloaded bool     `json:"firewallReloaded,omitempty"`
	DnsmasqRestarted bool     `json:"dnsmasqRestarted,omitempty"`
	Warnings         []string `json:"warnings,omitempty"`
}

// Cause is why a plan is applied: only the user's changes are guarded by a checkpoint, and a backend may treat its
// own follow-ups (an uplink that moved) differently from them.
type Cause string

const (
	CauseStart   Cause = "start"   // the saved config, from a stopped state
	CauseApply   Cause = "apply"   // a changed config (Checkpoint ran before it, with its settings)
	CauseRestore Cause = "restore" // the config before a change that failed or was undone (Restore ran before it)
	CauseUpdate  Cause = "update"  // the running config again: an uplink, a radio, a board or a node changed
)

// Engine applies plans.
type Engine struct {
	Sys   system.System
	Paths Paths
	Logf  func(format string, a ...any)
	// OS is what the steps do on this kind of device (backend.go); nil: OpenWrt.
	OS Backend
	// Cause is why the plan at hand is applied (the controller sets it before Apply).
	Cause Cause

	applied   *render.Plan // nil: unknown (after a reboot or a failure): the next apply looks at the router
	leaseFile string
	leasesSig string
	// quietUntil: after a Wi-Fi reload, EnsurePorts waits until hostapd has re-created its VLAN ports (the old
	// ones, still up for a moment, must not be attached to the new bridges).
	quietUntil time.Time
	savedState string
	ports      map[string]portState // the ports' filters (portfilter.go)
	// The access policy's client sets (acl.go): their addresses as last put in place.
	aclSig   string
	aclAddrs map[string][]string

	// WifiWait is how long an apply waits for hostapd to run every access point of the radios it reloaded
	// (checkWifi); Now and Sleep are its clock (tests).
	WifiWait time.Duration
	Now      func() time.Time
	Sleep    func(time.Duration)
}

// NewEngine makes an engine and loads the applied plan of a previous run (if the router wasn't rebooted since).
func NewEngine(s system.System, p Paths, logf func(string, ...any)) *Engine {
	e := &Engine{Sys: s, Paths: p, Logf: logf, leaseFile: p.LeaseFile, WifiWait: DefaultWifiWait, Now: time.Now, Sleep: time.Sleep}
	if e.Logf == nil {
		e.Logf = func(string, ...any) {}
	}
	if data, err := s.ReadFile(p.StateFile); err == nil {
		var st state
		if json.Unmarshal(data, &st) == nil && st.Plan != nil {
			e.applied = st.Plan
			e.savedState = string(data)
			if st.LeaseFile != "" {
				e.leaseFile = st.LeaseFile
			}
		}
	}
	return e
}

type state struct {
	Plan      *render.Plan `json:"plan"`
	LeaseFile string       `json:"leaseFile,omitempty"`
}

// Applied is the plan in effect (nil when unknown; an empty plan when stopped).
func (e *Engine) Applied() *render.Plan { return e.applied }

// SetApplied tells the engine what is in effect (tests and the render command start from an empty router).
func (e *Engine) SetApplied(p *render.Plan) { e.applied = p }

// SetLeaseFile sets the dnsmasq leases file the anti-spoof sets follow.
func (e *Engine) SetLeaseFile(f string) {
	if f != "" {
		e.leaseFile = f
	}
}

func (e *Engine) saveState() {
	st := state{Plan: e.applied, LeaseFile: e.leaseFile}
	data, _ := json.Marshal(st)
	if string(data) == e.savedState {
		return
	}
	if err := e.Sys.WriteFile(e.Paths.StateFile, data); err != nil {
		e.Logf("can't save state: %v", err)
		return
	}
	e.savedState = string(data)
}

// backend is the engine's OS.
func (e *Engine) backend() Backend {
	if e.OS == nil {
		e.OS = &OpenWrt{Sys: e.Sys}
	}
	return e.OS
}

// LeaseFile is the dnsmasq leases file the anti-spoof sets follow.
func (e *Engine) LeaseFile() string { return e.leaseFile }

// Hold makes EnsurePorts wait for d: the backend restarted an access point, whose old ports are still there.
func (e *Engine) Hold(d time.Duration) { e.quietUntil = time.Now().Add(d) }

// Run executes argv; an error whose text contains one of ok is not an error (the thing is already as wanted).
func (e *Engine) Run(ok []string, argv ...string) error {
	err := e.Sys.Exec(argv...)
	if err == nil {
		return nil
	}
	for _, s := range ok {
		if strings.Contains(err.Error(), s) {
			return nil
		}
	}
	return err
}

// Write writes a setting under /proc or /sys; a kernel without IPv6 is fine.
func (e *Engine) Write(p, value string) error {
	err := e.Sys.WriteFile(p, []byte(value))
	if err != nil && strings.HasPrefix(p, "/proc/sys/net/ipv6/") && system.IsNotExist(err) {
		return nil // no IPv6 in this kernel
	}
	return err
}

// Apply makes the router run plan n. On error the applied state becomes unknown, so the next Apply (the caller's
// restore of the previous plan) compares with the router itself.
func (e *Engine) Apply(n *render.Plan) (*Report, error) {
	dirty := e.isDirty()
	rep, err := e.apply(n, dirty)
	if err != nil {
		e.applied = nil
		e.savedState = ""
		_ = e.Sys.Remove(e.Paths.StateFile)
		if !dirty {
			_ = e.Sys.WriteFile(e.Paths.DirtyFile, []byte("1\n"))
		}
		return rep, err
	}
	e.applied = n
	e.saveState()
	if dirty {
		// Last: a segapd that ends in between must not leave an older state file as the truth.
		_ = e.Sys.Remove(e.Paths.DirtyFile)
	}
	return rep, nil
}

// isDirty: a failed apply may have committed UCI without the reload that follows, so comparing with UCI isn't
// enough; the next apply reloads the firewall and the plan's radios whatever UCI says.
func (e *Engine) isDirty() bool {
	if e.Paths.DirtyFile == "" {
		return false
	}
	_, err := e.Sys.ReadFile(e.Paths.DirtyFile)
	return err == nil
}

func (e *Engine) apply(n *render.Plan, dirty bool) (*Report, error) {
	rep := &Report{}
	prev := e.applied
	observed := prev == nil
	if observed {
		prev = e.observe(n)
	}
	os := e.backend()
	if err := os.Before(e, prev, n); err != nil {
		return rep, err
	}

	// 0. Routing between interfaces (on by default in OpenWrt and on GL).
	if n.Forwards() {
		if v, err := e.Sys.ReadFile("/proc/sys/net/ipv4/ip_forward"); err == nil && strings.TrimSpace(string(v)) == "0" {
			e.Logf("net.ipv4.ip_forward was off: turning it on")
			if err := e.Sys.WriteFile("/proc/sys/net/ipv4/ip_forward", []byte("1")); err != nil {
				return rep, err
			}
		}
	}

	// 1. Bridges with their gateway addresses, before anything refers to them.
	prevBr := map[string]render.Bridge{}
	for _, b := range prev.Bridges {
		prevBr[b.Name] = b
	}
	newBridge := map[string]bool{}
	for _, b := range n.Bridges {
		pb, had := prevBr[b.Name]
		if had && pb.Addr == b.Addr && pb.ProxyArp == b.ProxyArp {
			continue
		}
		rep.Changed = true
		if !had {
			newBridge[b.Name] = true
		}
		if err := e.bridgeUp(b, pb.Addr, had); err != nil {
			return rep, err
		}
		if b.ProxyArp || pb.ProxyArp {
			if err := e.Write("/proc/sys/net/ipv4/conf/"+b.Name+"/proxy_arp_pvlan", b01(b.ProxyArp)); err != nil {
				return rep, err
			}
		}
	}

	// 2. VLAN ports whose group is gone or changed (a network was deleted, so VLAN ids moved) leave their bridge
	// before the Wi-Fi changes: no device is ever bridged into another network.
	if err := e.detachPorts(prev, n); err != nil {
		return rep, err
	}

	// 3. DHCP.
	if err := os.DHCP(e, prev, n, rep); err != nil {
		return rep, err
	}

	// 4. Firewall zones, rules and forwardings, with the access policy's client sets.
	aclAddrs := e.aclAddresses(n)
	if err := os.Firewall(e, prev, n, aclAddrs, dirty, rep); err != nil {
		return rep, err
	}
	e.aclSig, e.aclAddrs = aclSig(aclAddrs), aclAddrs

	// 5. SegAP's own nft table (anti-spoof, MSS, no way to the LAN). fw4 reload leaves other tables alone.
	if observed || prev.Nft != n.Nft {
		rep.Changed = true
		if err := e.loadNft(n, observed || prev.Nft != ""); err != nil {
			return rep, err
		}
	}

	// 6. Wi-Fi.
	// `segapd hotplug` attaches the ports hostapd creates from now on: it must know the new groups first.
	if err := e.writePorts(n); err != nil {
		return rep, err
	}
	reloaded, err := os.Wifi(e, prev, n, dirty, rep)
	if err != nil {
		return rep, err
	}

	// 6b. Ports of radios that were not reloaded, with new settings (or a new bridge). A reloaded radio's ports
	// are re-created by hostapd and attached by hotplug.
	if err := e.syncPorts(prev, n, newBridge, reloaded); err != nil {
		return rep, err
	}

	// 7. ip rules and the pinned groups' tables.
	if err := e.syncRules(prev, n, rep); err != nil {
		return rep, err
	}
	if err := e.syncRoutes(prev, n, observed, rep); err != nil {
		return rep, err
	}

	// 8. Bridges of groups that are gone (their ports went with the Wi-Fi reload).
	want := map[string]bool{}
	for _, b := range n.Bridges {
		want[b.Name] = true
	}
	for _, b := range prev.Bridges {
		if !want[b.Name] {
			rep.Changed = true
			if err := e.Run([]string{"Cannot find device"}, "ip", "link", "del", b.Name); err != nil {
				return rep, err
			}
		}
	}
	return rep, os.After(e, n, rep)
}

// bridgeUp creates the bridge (or moves its address): IPv6 off as on Android, gateway address, link up.
func (e *Engine) bridgeUp(b render.Bridge, oldAddr string, had bool) error {
	created := false
	if !had && !system.Exists(e.Sys, "/sys/class/net/"+b.Name) {
		argv := []string{"ip", "link", "add", "name", b.Name}
		if b.MAC != "" {
			argv = append(argv, "address", b.MAC)
		}
		if err := e.Run([]string{"File exists"}, append(argv, "type", "bridge")...); err != nil {
			return err
		}
		created = true
	} else if b.MAC != "" {
		if err := e.Sys.Exec("ip", "link", "set", "dev", b.Name, "address", b.MAC); err != nil {
			return err
		}
	}
	if err := e.Write("/proc/sys/net/ipv6/conf/"+b.Name+"/disable_ipv6", "1"); err != nil {
		return err
	}
	// No ICMP redirects: they are sent before the firewall drops a forward between two devices of one network,
	// and would tell a device to talk to the other directly (Android's send_redirects=0).
	if err := e.Write("/proc/sys/net/ipv4/conf/"+b.Name+"/send_redirects", "0"); err != nil {
		return err
	}
	switch {
	case had && oldAddr != "" && oldAddr != "?":
		if err := e.Run([]string{"Cannot assign"}, "ip", "addr", "del", oldAddr, "dev", b.Name); err != nil {
			return err
		}
	case !created:
		// A bridge left from before (state unknown): drop whatever addresses it has.
		if err := e.Sys.Exec("ip", "-4", "addr", "flush", "dev", b.Name); err != nil {
			return err
		}
	}
	if err := e.Sys.Exec("ip", "addr", "replace", b.Addr, "dev", b.Name); err != nil {
		return err
	}
	return e.Sys.Exec("ip", "link", "set", "dev", b.Name, "up")
}

// AttachPort puts a VLAN port in its group's bridge with the group's port settings, its filter first: its devices
// reach each other as soon as they are connected, bridge or not. filter: why the filter isn't as it should be; the
// port is attached all the same (the network works, and the status says that its devices aren't kept apart).
func AttachPort(s system.System, p render.Port) (filter, err error) {
	filter = setPortFilter(s, p.Name, p.DropLocal)
	return filter, PlugPort(s, p)
}

// PlugPort is AttachPort without the filter, for a backend that keeps it itself (PortKeeper).
func PlugPort(s system.System, p render.Port) error {
	if err := s.Exec("ip", "link", "set", "dev", p.Name, "master", p.Bridge); err != nil {
		return err
	}
	brport := "/sys/class/net/" + p.Name + "/brport/"
	if err := s.WriteFile(brport+"hairpin_mode", []byte(b01(p.Hairpin))); err != nil {
		return err
	}
	if err := s.WriteFile(brport+"isolated", []byte(b01(p.Isolated))); err != nil {
		return err
	}
	if err := s.WriteFile("/proc/sys/net/ipv6/conf/"+p.Name+"/disable_ipv6", []byte("1")); err != nil && !system.IsNotExist(err) {
		return err
	}
	return s.Exec("ip", "link", "set", "dev", p.Name, "up")
}

func b01(v bool) string {
	if v {
		return "1"
	}
	return "0"
}

func (e *Engine) presentDevs() map[string]bool {
	present, _ := e.Sys.ListDir("/sys/class/net")
	have := map[string]bool{}
	for _, d := range present {
		have[d] = true
	}
	return have
}

func portOf(p *render.Plan, name string) *render.Port {
	for i := range p.Ports {
		if p.Ports[i].Name == name {
			return &p.Ports[i]
		}
	}
	return nil
}

// portRadio is the radio of a port ("segap-2g-v1" -> the 2g AP's radio).
func portRadio(p *render.Plan, port string) string {
	for _, b := range p.Bands {
		if strings.HasPrefix(port, render.APIfname(b.Band)+"-v") {
			return b.Radio
		}
	}
	return ""
}

func (e *Engine) detachPorts(prev, n *render.Plan) error {
	var todo []string
	for _, p := range prev.Ports {
		if np := portOf(n, p.Name); np == nil || np.Bridge != p.Bridge {
			todo = append(todo, p.Name)
		}
	}
	if len(todo) == 0 {
		return nil
	}
	have := e.presentDevs()
	for _, name := range todo {
		if have[name] {
			if err := e.Run([]string{"Cannot find device"}, "ip", "link", "set", "dev", name, "nomaster"); err != nil {
				return err
			}
		}
	}
	return nil
}

func (e *Engine) syncPorts(prev, n *render.Plan, newBridge, reloaded map[string]bool) error {
	var todo []render.Port
	for _, p := range n.Ports {
		if reloaded[portRadio(n, p.Name)] {
			continue
		}
		if o := portOf(prev, p.Name); o != nil && *o == p && !newBridge[p.Bridge] {
			continue
		}
		todo = append(todo, p)
	}
	if len(todo) == 0 {
		return nil
	}
	have := e.presentDevs()
	for _, p := range todo {
		if have[p.Name] {
			// Gone or made anew in the middle (hostapd restarted by itself): no fault of this apply. The hotplug script
			// and EnsurePorts see to the next one.
			idx := e.ifindex(p.Name)
			if err := e.attach(p); err != nil && e.ifindex(p.Name) == idx {
				return err
			}
		}
	}
	return nil
}

// writePorts saves the port map `segapd hotplug` reads.
func (e *Engine) writePorts(n *render.Plan) error {
	data, _ := json.Marshal(n.Ports)
	if old, err := e.Sys.ReadFile(e.Paths.PortsFile); err == nil && string(old) == string(data) {
		return nil
	}
	return e.Sys.WriteFile(e.Paths.PortsFile, data)
}

// LoadPorts reads the port map (for `segapd hotplug`).
func LoadPorts(s system.System, file string) []render.Port {
	var ports []render.Port
	if data, err := s.ReadFile(file); err == nil {
		_ = json.Unmarshal(data, &ports)
	}
	return ports
}

// EnsurePorts puts right the VLAN ports that exist but aren't in their bridge (a missed hotplug event), or lost their
// filter, isolation or hairpin setting.
func (e *Engine) EnsurePorts() {
	if e.applied == nil || len(e.applied.Ports) == 0 || time.Now().Before(e.quietUntil) {
		return
	}
	have := e.presentDevs()
	members := map[string]map[string]bool{}
	for _, p := range e.applied.Ports {
		if !have[p.Name] || !have[p.Bridge] {
			continue
		}
		if members[p.Bridge] == nil {
			m := map[string]bool{}
			list, _ := e.Sys.ListDir("/sys/class/net/" + p.Bridge + "/brif")
			for _, x := range list {
				m[x] = true
			}
			members[p.Bridge] = m
		}
		member := members[p.Bridge][p.Name]
		if member && e.brportRight(p) {
			if e.keeper() == nil {
				e.keepFilter(p)
			}
			continue
		}
		if err := e.attach(p); err != nil {
			e.Logf("attach %s to %s: %v", p.Name, p.Bridge, err)
		} else if !member {
			e.Logf("attached %s to %s", p.Name, p.Bridge)
		}
	}
}

func ruleKey(r render.Rule) string { return strings.Join(r.Args(), " ") }

func (e *Engine) syncRules(prev, n *render.Plan, rep *Report) error {
	want := map[string]bool{}
	for _, r := range n.Rules {
		want[ruleKey(r)] = true
	}
	had := map[string]bool{}
	for _, r := range prev.Rules {
		had[ruleKey(r)] = true
		if !want[ruleKey(r)] {
			rep.Changed = true
			argv := append([]string{"ip", "rule", "del"}, r.Args()...)
			if err := e.Run([]string{"No such file"}, argv...); err != nil {
				return err
			}
		}
	}
	for _, r := range n.Rules {
		if !had[ruleKey(r)] {
			rep.Changed = true
			argv := append([]string{"ip", "rule", "add"}, r.Args()...)
			if err := e.Run([]string{"File exists"}, argv...); err != nil {
				return err
			}
		}
	}
	return nil
}

// EnsureRules puts back the plan's ip rules something deleted. (A Linux backend calls it: NetworkManager and VPNs
// change rules there. Nothing on a router does, and the command costs on a small one.)
func (e *Engine) EnsureRules() {
	if e.applied == nil || len(e.applied.Rules) == 0 {
		return
	}
	out, err := e.Sys.Query("ip", "-4", "rule", "show")
	if err != nil {
		return
	}
	have := map[string]bool{}
	for _, r := range system.ParseIPRules(out) {
		have[ruleKey(render.Rule{Pref: r.Pref, To: r.To, Iif: r.Iif, Table: r.Table, Suppress: r.Suppress})] = true
	}
	for _, r := range e.applied.Rules {
		if have[ruleKey(r)] {
			continue
		}
		e.Logf("ip rule %d is gone: adding it again", r.Pref)
		if err := e.Run([]string{"File exists"}, append([]string{"ip", "rule", "add"}, r.Args()...)...); err != nil {
			e.Logf("ip rule: %v", err)
		}
	}
}

// FlushConnections drops the tracked connections from ip. OpenWrt's kernel flushes an address's connections when it
// is written to /proc/net/nf_conntrack; elsewhere conntrack(8) does it.
func (e *Engine) FlushConnections(ip string) error {
	if e.backend().Name() == "openwrt" && e.Sys.WriteFile("/proc/net/nf_conntrack", []byte(ip)) == nil {
		return nil
	}
	return e.Run([]string{"0 flow entries"}, "conntrack", "-D", "-s", ip)
}

func routeOf(p *render.Plan, table int) *render.Route {
	for i := range p.Routes {
		if p.Routes[i].Table == table {
			return &p.Routes[i]
		}
	}
	return nil
}

func hasInt(list []int, v int) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func (e *Engine) syncRoutes(prev, n *render.Plan, observed bool, rep *Report) error {
	var tables []int
	for _, t := range append(append([]int{}, prev.Tables...), n.Tables...) {
		if !hasInt(tables, t) {
			tables = append(tables, t)
		}
	}
	sort.Ints(tables)
	for _, t := range tables {
		nr, pr := routeOf(n, t), routeOf(prev, t)
		switch {
		case nr == nil:
			// Uplink down and not strict (or the group is gone): an empty table, so the lookup falls through to
			// the router's own rules.
			if pr != nil || (observed && hasInt(prev.Tables, t)) || (hasInt(prev.Tables, t) && !hasInt(n.Tables, t)) {
				rep.Changed = true
				if err := e.Sys.Exec("ip", "route", "flush", "table", strconv.Itoa(t)); err != nil {
					return err
				}
			}
		case pr == nil || *pr != *nr:
			rep.Changed = true
			if err := e.Sys.Exec(append([]string{"ip", "route", "replace"}, nr.Args()...)...); err != nil {
				return err
			}
		}
	}
	return nil
}

// ---------------------------------------------------------------- nft and anti-spoof sets

// leaseElems are the (MAC . IP) pairs of the current leases, per set, that lie in the set's subnet.
func (e *Engine) leaseElems(p *render.Plan) map[string][]render.Elem {
	out := map[string][]render.Elem{}
	data, err := e.Sys.ReadFile(e.leaseFile)
	if err != nil {
		return out
	}
	leases := system.ParseLeases(string(data))
	for _, s := range p.Sets {
		ip, pfx, ok := config.ParseCIDR(s.Subnet)
		if !ok {
			continue
		}
		fixed := map[render.Elem]bool{}
		for _, f := range s.Fixed {
			fixed[f] = true
		}
		for _, l := range leases {
			v, _ := config.ParseIPv4(l.IP)
			el := render.Elem{MAC: l.MAC, IP: l.IP}
			if config.InSubnet(v, ip, pfx) && !fixed[el] {
				fixed[el] = true
				out[s.Name] = append(out[s.Name], el)
			}
		}
		sort.Slice(out[s.Name], func(i, j int) bool {
			return out[s.Name][i].MAC+out[s.Name][i].IP < out[s.Name][j].MAC+out[s.Name][j].IP
		})
	}
	return out
}

func elemList(el []render.Elem) string {
	parts := make([]string, len(el))
	for i, x := range el {
		parts[i] = x.MAC + " . " + x.IP
	}
	return strings.Join(parts, ", ")
}

func leaseSig(m map[string][]render.Elem) string {
	var keys []string
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		b.WriteString(k + ":" + elemList(m[k]) + ";")
	}
	return b.String()
}

// loadNft loads the plan's table with the current leases in its sets, in one nft transaction.
func (e *Engine) loadNft(n *render.Plan, mayExist bool) error {
	if n.Nft == "" {
		if !mayExist {
			return nil
		}
		return e.Run([]string{"No such file"}, "nft", "delete", "table", "inet", "segap")
	}
	elems := e.leaseElems(n)
	text := n.Nft
	for _, s := range n.Sets {
		if len(elems[s.Name]) > 0 {
			text += fmt.Sprintf("add element inet segap %s { %s }\n", s.Name, elemList(elems[s.Name]))
		}
	}
	if err := e.Sys.WriteFile(e.Paths.NftFile, []byte(text)); err != nil {
		return err
	}
	if err := e.Sys.Exec("nft", "-f", e.Paths.NftFile); err != nil {
		return err
	}
	e.leasesSig = leaseSig(elems)
	return e.backend().Leases(e, n, elems)
}

// SyncLeases puts the current DHCP leases in the anti-spoof sets, and the access policy's client sets, when they
// changed (or always with force).
func (e *Engine) SyncLeases(force bool) error {
	p := e.applied
	if p == nil || p.Nft == "" {
		return nil
	}
	err := e.syncAntiSpoof(p, force)
	if aerr := e.syncAcl(p, force); err == nil {
		err = aerr
	}
	return err
}

func (e *Engine) syncAntiSpoof(p *render.Plan, force bool) error {
	elems := e.leaseElems(p)
	sig := leaseSig(elems)
	if sig == e.leasesSig && !force {
		return nil
	}
	var b strings.Builder
	for _, s := range p.Sets {
		b.WriteString("flush set inet segap " + s.Name + "\n")
		all := append(append([]render.Elem{}, s.Fixed...), elems[s.Name]...)
		if len(all) > 0 {
			fmt.Fprintf(&b, "add element inet segap %s { %s }\n", s.Name, elemList(all))
		}
	}
	if err := e.Sys.ExecInput(b.String(), "nft", "-f", "-"); err != nil {
		return err
	}
	e.leasesSig = sig
	return e.backend().Leases(e, p, elems)
}

// ReloadNft loads SegAP's table again, with the leases of now in its sets.
func (e *Engine) ReloadNft() error {
	if e.applied == nil || e.applied.Nft == "" {
		return nil
	}
	return e.loadNft(e.applied, false)
}

// EnsureNft reloads SegAP's table if something removed it (a `fw4 restart`, a `nft flush ruleset`).
func (e *Engine) EnsureNft() {
	p := e.applied
	if p == nil || p.Nft == "" {
		return
	}
	out, err := e.Sys.Query("nft", "list", "tables")
	if err != nil || strings.Contains(out, "inet segap") {
		return
	}
	e.Logf("table inet segap is gone: loading it again")
	if err := e.loadNft(p, false); err != nil {
		e.Logf("nft: %v", err)
	}
}

// ---------------------------------------------------------------- what the router holds

// observe builds the "previous" plan from the router itself (after a reboot or a failure), so an apply changes
// only what differs and leftovers are removed.
func (e *Engine) observe(n *render.Plan) *render.Plan {
	p := &render.Plan{Nft: "\x00unknown"}
	e.backend().Observe(e, n, p)
	devs, _ := e.Sys.ListDir("/sys/class/net")
	for _, d := range devs {
		if strings.HasPrefix(d, "br-sg") {
			p.Bridges = append(p.Bridges, render.Bridge{Name: d, Addr: "?"})
		}
	}
	if out, err := e.Sys.Query("ip", "-4", "rule", "show"); err == nil {
		for _, r := range system.ParseIPRules(out) {
			if ownRule(r) {
				p.Rules = append(p.Rules, render.Rule{Pref: r.Pref, To: r.To, Iif: r.Iif, Table: r.Table, Suppress: r.Suppress})
			}
		}
	}
	p.Tables = e.usedTables()
	return p
}

func ownRule(r system.IPRule) bool {
	inRange := (r.Pref >= render.MainPrefFirst && r.Pref <= render.MainPrefLast) || (r.Pref >= render.PrefFirst && r.Pref <= render.PrefLast)
	local := r.Pref >= render.LocalPrefFirst && r.Pref <= render.LocalPrefLast && r.Iif == "" && r.To != "" && r.Table == "main"
	link := r.Pref == render.TsUsbPref && r.Iif != "" && r.To == render.TsTailnet && r.Table == render.TsMainTable
	return local || link || render.OwnMainRule(r.Pref, r.Iif) || (inRange && strings.HasPrefix(r.Iif, "br-sg")) || render.OwnTsRule(r.Pref, r.Iif)
}

// ownTable: a pinned group's table (the Tailscale nodes' exit tables belong to the package ts, which sets their
// routes up and flushes them).
func ownTable(t int) bool { return t >= render.TableFirst && t <= render.TableLast }

// usedTables are SegAP's tables that hold routes now.
func (e *Engine) usedTables() []int {
	out, err := e.Sys.Query("ip", "-4", "route", "show", "table", "all")
	if err != nil {
		return nil
	}
	var tables []int
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		for i := 0; i+1 < len(f); i++ {
			if f[i] != "table" {
				continue
			}
			t, err := strconv.Atoi(f[i+1])
			if err == nil && ownTable(t) && !hasInt(tables, t) {
				tables = append(tables, t)
			}
		}
	}
	sort.Ints(tables)
	return tables
}

// ---------------------------------------------------------------- stop

// Stop removes everything SegAP created, from what the router holds (so it works after a crash or reboot, and
// without the daemon), and gives the radios their own settings back.
func (e *Engine) Stop() error {
	os := e.backend()
	var errs []string
	fail := func(err error) {
		if err != nil {
			errs = append(errs, err.Error())
		}
	}

	// Wi-Fi first: no new devices.
	fail(os.StopWifi(e))

	// Bridges (their ports are gone with the Wi-Fi).
	devs, _ := e.Sys.ListDir("/sys/class/net")
	for _, d := range devs {
		if strings.HasPrefix(d, "br-sg") {
			fail(e.Run([]string{"Cannot find device"}, "ip", "link", "del", d))
		}
	}

	// Rules and tables.
	if out, err := e.Sys.Query("ip", "-4", "rule", "show"); err == nil {
		for _, r := range system.ParseIPRules(out) {
			if ownRule(r) {
				argv := append([]string{"ip", "rule", "del"}, render.Rule{Pref: r.Pref, To: r.To, Iif: r.Iif, Table: r.Table, Suppress: r.Suppress}.Args()...)
				fail(e.Run([]string{"No such file"}, argv...))
			}
		}
	}
	for _, t := range e.usedTables() {
		fail(e.Sys.Exec("ip", "route", "flush", "table", strconv.Itoa(t)))
	}

	// DHCP.
	fail(os.StopDHCP(e))

	// Firewall.
	fail(os.StopFirewall(e))

	// Own nft table.
	out, err := e.Sys.Query("nft", "list", "tables")
	if err != nil || strings.Contains(out, "inet segap") {
		fail(e.Run([]string{"No such file"}, "nft", "delete", "table", "inet", "segap"))
	}
	// The ports' filters go with the ports; nftables' table for them stays.
	if strings.Contains(out, "netdev "+nftPortTable) {
		fail(e.Run([]string{"No such file"}, "nft", "delete", "table", "netdev", nftPortTable))
	}
	_ = e.Sys.Remove(e.Paths.NftFile)
	_ = e.Sys.Remove(e.Paths.PortsFile)
	_ = e.Sys.Remove(e.Paths.StateFile)
	fail(os.StopLast(e))
	if len(errs) == 0 {
		_ = e.Sys.Remove(e.Paths.DirtyFile)
	}
	e.savedState = ""
	e.applied = &render.Plan{}
	e.ports = nil
	e.leasesSig = ""
	e.aclSig, e.aclAddrs = "", nil
	if len(errs) > 0 {
		return fmt.Errorf("stop: %s", strings.Join(errs, "; "))
	}
	return nil
}
