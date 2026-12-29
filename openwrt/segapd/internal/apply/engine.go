// Package apply puts a render.Plan on the router: it compares the plan with what is applied and changes only what
// differs, obeying the hard rules of P1-SPEC.md (no netifd interfaces or reloads; `wifi reload <radio>` only for
// radios whose SegAP settings changed; `fw4 reload` only when SegAP's firewall sections changed). It also runs the
// apply/confirm/rollback state machine (controller.go).
package apply

import (
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"slices"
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

// Engine applies plans.
type Engine struct {
	Sys   system.System
	Paths Paths
	Logf  func(format string, a ...any)

	applied   *render.Plan // nil: unknown (after a reboot or a failure): the next apply looks at the router
	leaseFile string
	// radioTried are the radios whose setup failed and when they were last brought up again.
	radioTried map[string]radioRetry
	leasesSig  string
	// quietUntil: after a Wi-Fi reload, EnsurePorts waits until hostapd has re-created its VLAN ports (the old
	// ones, still up for a moment, must not be attached to the new bridges).
	quietUntil time.Time
	savedState string
	ports      map[string]portState // the ports' filters (portfilter.go)
	// The access policy's client sets (acl.go): their addresses as last put in place, and the files written.
	aclSig   string
	aclAddrs map[string][]string
	aclFiles map[string]string

	// WifiWait is how long an apply waits for hostapd to run every access point of the radios it reloaded
	// (checkWifi); Now and Sleep are its clock (tests).
	WifiWait time.Duration
	Now      func() time.Time
	Sleep    func(time.Duration)
}

// DefaultWifiWait: a GL-AR300M whose one radio also carries the router's Wi-Fi uplink needed 65 s.
const DefaultWifiWait = 120 * time.Second

// A radio whose setup failed is brought up again; the pause doubles from radioRetryMin to radioRetryMax while that
// doesn't help.
const (
	radioRetryMin = 45 * time.Second
	radioRetryMax = 30 * time.Minute
)

type radioRetry struct {
	at  time.Time
	gap time.Duration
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

// run executes argv; an error whose text contains one of ok is not an error (the thing is already as wanted).
func (e *Engine) run(ok []string, argv ...string) error {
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

func (e *Engine) write(p, value string) error {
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
	if dirty {
		_ = e.Sys.Remove(e.Paths.DirtyFile)
	}
	e.applied = n
	e.saveState()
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

	// 0. Routing between interfaces (on by default in OpenWrt and on GL).
	if len(n.Bridges) > 0 {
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
		if had && pb.Addr == b.Addr {
			continue
		}
		rep.Changed = true
		if !had {
			newBridge[b.Name] = true
		}
		if err := e.bridgeUp(b, pb.Addr, had); err != nil {
			return rep, err
		}
	}

	// 2. VLAN ports whose group is gone or changed (a network was deleted, so VLAN ids moved) leave their bridge
	// before the Wi-Fi changes: no device is ever bridged into another network.
	if err := e.detachPorts(prev, n); err != nil {
		return rep, err
	}

	// 3. DHCP: the dnsmasq drop-in, then a restart (dnsmasq reads its conf-dir only at start).
	if prev.DnsmasqPath != n.DnsmasqPath || prev.Dnsmasq != n.Dnsmasq {
		rep.Changed = true
		if prev.DnsmasqPath != "" && prev.DnsmasqPath != n.DnsmasqPath {
			if err := e.Sys.Remove(prev.DnsmasqPath); err != nil {
				return rep, err
			}
		}
		var err error
		if n.Dnsmasq == "" {
			err = e.Sys.Remove(n.DnsmasqPath)
		} else {
			err = e.Sys.WriteFile(n.DnsmasqPath, []byte(n.Dnsmasq))
		}
		if err != nil {
			return rep, err
		}
		if err := e.Sys.Exec("/etc/init.d/dnsmasq", "restart"); err != nil {
			return rep, err
		}
		rep.DnsmasqRestarted = true
	}

	// 4. Firewall zones, rules and forwardings: only SegAP's sections, then fw4 reload (no ifup, unlike netifd). The
	// access policy's client sets get their files first: fw4 reads them at its reload.
	aclAddrs := e.aclAddresses(n)
	if err := e.writeAclFiles(n, aclAddrs); err != nil {
		return rep, err
	}
	if prev.FirewallCanon() != n.FirewallCanon() || (dirty && len(n.Firewall) > 0) {
		rep.Changed = true
		var b strings.Builder
		for _, name := range ownSections(e.uciNow("firewall")) {
			b.WriteString("delete firewall." + name + "\n")
		}
		for _, s := range n.Firewall {
			for _, l := range s.Lines() {
				b.WriteString(l + "\n")
			}
		}
		b.WriteString("commit firewall\n")
		if err := e.uciBatch(b.String()); err != nil {
			return rep, err
		}
		if err := e.Sys.Exec("fw4", "reload"); err != nil {
			return rep, err
		}
		rep.FirewallReloaded = true
	} else if aclSig(aclAddrs) != e.aclSig {
		// No reload (which reads the files): the client sets change in place.
		if err := e.aclLive(n, aclAddrs); err != nil {
			return rep, err
		}
	}
	e.aclSig, e.aclAddrs = aclSig(aclAddrs), aclAddrs
	e.removeStaleAclFiles(n)

	// 5. SegAP's own nft table (anti-spoof, MSS, no way to the LAN). fw4 reload leaves other tables alone.
	if observed || prev.Nft != n.Nft {
		rep.Changed = true
		if err := e.loadNft(n, observed || prev.Nft != ""); err != nil {
			return rep, err
		}
	}

	// 6. Wi-Fi: the segap_* sections (and radio options), then `wifi reload` of the radios whose part changed.
	// hostapd reads the password and VLAN lists when the radio starts: a radio whose lists were not as they should be
	// starts again.
	staleFiles, err := e.writeWifiFiles(n)
	if err != nil {
		return rep, err
	}
	var changed []string
	radios := union(prev.Radios(), n.Radios())
	for _, r := range radios {
		if prev.RadioCanon(r) != n.RadioCanon(r) || dirty || staleFiles[r] {
			changed = append(changed, r)
		}
	}
	// `segapd hotplug` attaches the ports hostapd creates from now on: it must know the new groups first.
	if err := e.writePorts(n); err != nil {
		return rep, err
	}
	reloaded := map[string]bool{}
	if len(changed) > 0 {
		rep.Changed = true
		if err := e.wireless(n); err != nil {
			return rep, err
		}
		e.quietUntil = time.Now().Add(10 * time.Second)
		shared := map[string]bool{}
		for _, b := range append(append([]render.BandAP{}, prev.Bands...), n.Bands...) {
			if b.Shared {
				shared[b.Radio] = true
			}
		}
		failedBefore := e.hostapdFailures()
		for _, r := range changed {
			if err := e.Sys.Exec("wifi", "reload", r); err != nil {
				return rep, err
			}
			rep.ReloadedRadios = append(rep.ReloadedRadios, r)
			reloaded[r] = true
			if shared[r] {
				rep.Warnings = append(rep.Warnings, "Reloading "+r+" briefly drops the router's Wi-Fi uplink on it")
			}
		}
		warning, err := e.checkWifi(rep.ReloadedRadios, failedBefore)
		if err != nil {
			return rep, err
		}
		if warning != "" {
			e.Logf("%s", warning)
			rep.Warnings = append(rep.Warnings, warning)
		}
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
			if err := e.run([]string{"Cannot find device"}, "ip", "link", "del", b.Name); err != nil {
				return rep, err
			}
		}
	}
	return rep, nil
}

func union(a, b []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, x := range append(append([]string{}, a...), b...) {
		if !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	sort.Strings(out)
	return out
}

// writeWifiFiles puts the password and VLAN lists in place (those of a band no longer used go) and says whose radios
// had others.
func (e *Engine) writeWifiFiles(n *render.Plan) (map[string]bool, error) {
	stale, want := map[string]bool{}, map[string]bool{}
	for _, f := range n.WifiFiles {
		want[path.Base(f.Path)] = true
		if data, err := e.Sys.ReadFile(f.Path); err == nil && string(data) == f.Text {
			continue
		}
		if err := e.Sys.WriteFile(f.Path, []byte(f.Text)); err != nil {
			return nil, err
		}
		stale[f.Radio] = true
	}
	e.removeWifiFiles(want)
	return stale, nil
}

func (e *Engine) removeWifiFiles(except map[string]bool) {
	names, err := e.Sys.ListDir(render.WifiDir)
	if err != nil {
		return
	}
	for _, name := range names {
		if !except[name] {
			_ = e.Sys.Remove(render.WifiDir + "/" + name)
		}
	}
}

// uciBatch runs uci batch with SegAP's own save dir (uci -t): LuCI's uncommitted changes in /tmp/.uci are never
// committed by SegAP, and a failed batch leaves nothing behind for the next one.
func (e *Engine) uciBatch(text string) error {
	if err := e.Sys.MkdirAll(e.Paths.UCISaveDir); err != nil {
		return err
	}
	for _, cfg := range []string{"wireless", "firewall"} {
		_ = e.Sys.Remove(path.Join(e.Paths.UCISaveDir, cfg))
	}
	return system.UCIBatch(e.Sys, e.Paths.UCISaveDir, text)
}

// bridgeUp creates the bridge (or moves its address): IPv6 off as on Android, gateway address, link up.
func (e *Engine) bridgeUp(b render.Bridge, oldAddr string, had bool) error {
	created := false
	if !had && !system.Exists(e.Sys, "/sys/class/net/"+b.Name) {
		argv := []string{"ip", "link", "add", "name", b.Name}
		if b.MAC != "" {
			argv = append(argv, "address", b.MAC)
		}
		if err := e.run([]string{"File exists"}, append(argv, "type", "bridge")...); err != nil {
			return err
		}
		created = true
	} else if b.MAC != "" {
		if err := e.Sys.Exec("ip", "link", "set", "dev", b.Name, "address", b.MAC); err != nil {
			return err
		}
	}
	if err := e.write("/proc/sys/net/ipv6/conf/"+b.Name+"/disable_ipv6", "1"); err != nil {
		return err
	}
	// No ICMP redirects: they are sent before the firewall drops a forward between two devices of one network,
	// and would tell a device to talk to the other directly (Android's send_redirects=0).
	if err := e.write("/proc/sys/net/ipv4/conf/"+b.Name+"/send_redirects", "0"); err != nil {
		return err
	}
	switch {
	case had && oldAddr != "" && oldAddr != "?":
		if err := e.run([]string{"Cannot assign"}, "ip", "addr", "del", oldAddr, "dev", b.Name); err != nil {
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
	if err := s.Exec("ip", "link", "set", "dev", p.Name, "master", p.Bridge); err != nil {
		return filter, err
	}
	brport := "/sys/class/net/" + p.Name + "/brport/"
	if err := s.WriteFile(brport+"hairpin_mode", []byte(b01(p.Hairpin))); err != nil {
		return filter, err
	}
	if err := s.WriteFile(brport+"isolated", []byte(b01(p.Isolated))); err != nil {
		return filter, err
	}
	if err := s.WriteFile("/proc/sys/net/ipv6/conf/"+p.Name+"/disable_ipv6", []byte("1")); err != nil && !system.IsNotExist(err) {
		return filter, err
	}
	return filter, s.Exec("ip", "link", "set", "dev", p.Name, "up")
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
			if err := e.run([]string{"Cannot find device"}, "ip", "link", "set", "dev", name, "nomaster"); err != nil {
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
			e.keepFilter(p)
			continue
		}
		if err := e.attach(p); err != nil {
			e.Logf("attach %s to %s: %v", p.Name, p.Bridge, err)
		} else if !member {
			e.Logf("attached %s to %s", p.Name, p.Bridge)
		}
	}
}

// uciNow is a UCI config as it is now.
func (e *Engine) uciNow(cfg string) []*system.UCISection {
	out, err := e.Sys.Query("uci", "-q", "show", cfg)
	if err != nil {
		return nil
	}
	return system.ParseUCIShow(out)
}

// ownSections are the names of SegAP's sections among secs.
func ownSections(secs []*system.UCISection) []string {
	var names []string
	for _, s := range secs {
		if strings.HasPrefix(s.Name, "segap_") {
			names = append(names, s.Name)
		}
	}
	return names
}

// radioValues are the wifi-devices' option values now (radio -> option -> value).
func radioValues(secs []*system.UCISection) map[string]map[string]string {
	out := map[string]map[string]string{}
	for _, s := range secs {
		if s.Type != "wifi-device" {
			continue
		}
		m := map[string]string{}
		for _, name := range render.RadioOptionNames {
			m[name] = s.Get(name)
		}
		out[s.Name] = m
	}
	return out
}

// radioLine is the batch line for a radio option, "" when there is nothing to do (uci fails on deleting an
// option that isn't there).
func radioLine(o render.RadioOpt, now map[string]map[string]string) string {
	if o.Value == "" && now[o.Radio][o.Option] == "" {
		return ""
	}
	return o.Line()
}

// wireless rewrites every segap_* wireless section and the radio options in one batch. Radios SegAP no longer
// manages get their own settings back.
func (e *Engine) wireless(n *render.Plan) error {
	orig := e.loadRadioOrig()
	managed := map[string]bool{}
	for r, s := range n.RadioOrig {
		managed[r] = true
		if _, ok := orig[r]; !ok {
			orig[r] = s
		}
	}
	secs := e.uciNow("wireless")
	now := radioValues(secs)
	var b strings.Builder
	for _, name := range ownSections(secs) {
		b.WriteString("delete wireless." + name + "\n")
	}
	for _, s := range n.Wireless {
		for _, l := range s.Lines() {
			b.WriteString(l + "\n")
		}
	}
	for _, o := range n.RadioOpts {
		if l := radioLine(o, now); l != "" {
			b.WriteString(l + "\n")
		}
	}
	var restored []string
	for _, r := range sortedKeys(orig) {
		if managed[r] {
			continue
		}
		for _, l := range restoreLines(r, orig[r], now) {
			b.WriteString(l + "\n")
		}
		restored = append(restored, r)
	}
	b.WriteString("commit wireless\n")
	// The originals go to flash before the radio is changed, so a crash can't lose them.
	gone := map[string]bool{}
	for _, r := range restored {
		delete(orig, r)
		gone[r] = true
	}
	if err := e.saveRadioOrig(orig); err != nil {
		return err
	}
	if err := e.uciBatch(b.String()); err != nil {
		return err
	}
	if len(gone) > 0 {
		return e.restoreRadioOrder(gone)
	}
	return nil
}

// ---------------------------------------------------------------- the radios' option order

// UCI's `set` of a changed value moves the option to the end of its section. NoteRadioOrder keeps the option order
// of each radio SegAP is about to manage (before its first change: not in radio-orig.json yet), so that giving the
// radio back puts its options back in that order and `uci show wireless` is as before, byte for byte. The controller
// calls it before an apply (the golden commands.sh, an apply on a router where SegAP isn't set up, stays as it is).
func (e *Engine) NoteRadioOrder(n *render.Plan) {
	if len(n.RadioOrig) == 0 || e.Paths.RadioOrderFile == "" {
		return
	}
	known := e.loadRadioOrig()
	order := e.loadRadioOrder()
	var secs []*system.UCISection
	changed := false
	for _, r := range sortedKeys(n.RadioOrig) {
		if _, ok := known[r]; ok {
			continue
		}
		if _, ok := order[r]; ok {
			continue
		}
		if secs == nil {
			secs = e.uciNow("wireless")
		}
		for _, s := range secs {
			if s.Name == r && s.Type == "wifi-device" {
				order[r] = append([]string{}, s.Order...)
				changed = true
			}
		}
	}
	if changed {
		data, _ := json.Marshal(order)
		if err := e.Sys.WriteFile(e.Paths.RadioOrderFile, append(data, '\n')); err != nil {
			e.Logf("can't save the radios' option order: %v", err)
		}
	}
}

func (e *Engine) loadRadioOrder() map[string][]string {
	m := map[string][]string{}
	if data, err := e.Sys.ReadFile(e.Paths.RadioOrderFile); err == nil {
		_ = json.Unmarshal(data, &m)
	}
	return m
}

// restoreRadioOrder puts the saved radios' options (those in only; nil: every saved radio) back in their order:
// from the first option out of place on, each is deleted and set again (so it goes to the end), with the value UCI
// holds now. Their saved order is then forgotten.
func (e *Engine) restoreRadioOrder(only map[string]bool) error {
	order := e.loadRadioOrder()
	if len(order) == 0 {
		return nil
	}
	var b strings.Builder
	for _, s := range e.uciNow("wireless") {
		want, ok := order[s.Name]
		if !ok || s.Type != "wifi-device" || (only != nil && !only[s.Name]) {
			continue
		}
		var target []string
		seen := map[string]bool{}
		for _, o := range want {
			if _, has := s.Opts[o]; has && !seen[o] {
				target, seen[o] = append(target, o), true
			}
		}
		for _, o := range s.Order {
			if !seen[o] {
				target = append(target, o)
			}
		}
		from := len(target)
		for i, o := range target {
			if i >= len(s.Order) || s.Order[i] != o {
				from = i
				break
			}
		}
		for _, o := range target[from:] {
			path := "wireless." + s.Name + "." + o
			b.WriteString("delete " + path + "\n")
			if vals := s.Opts[o]; len(vals) > 1 {
				for _, v := range vals {
					b.WriteString("add_list " + path + "=" + render.Quote(v) + "\n")
				}
			} else {
				b.WriteString("set " + path + "=" + render.Quote(s.Get(o)) + "\n")
			}
		}
	}
	if b.Len() > 0 {
		b.WriteString("commit wireless\n")
		if err := e.uciBatch(b.String()); err != nil {
			return err
		}
	}
	for r := range order {
		if only == nil || only[r] {
			delete(order, r)
		}
	}
	if len(order) == 0 {
		return e.Sys.Remove(e.Paths.RadioOrderFile)
	}
	data, _ := json.Marshal(order)
	return e.Sys.WriteFile(e.Paths.RadioOrderFile, append(data, '\n'))
}

func restoreLines(radio string, s render.RadioSettings, now map[string]map[string]string) []string {
	var out []string
	for _, name := range render.RadioOptionNames {
		if l := radioLine(render.RadioOpt{Radio: radio, Option: name, Value: s.Get(name)}, now); l != "" {
			out = append(out, l)
		}
	}
	return out
}

func sortedKeys(m map[string]render.RadioSettings) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// LoadRadioOrig reads the saved radio settings.
func LoadRadioOrig(s system.System, file string) map[string]render.RadioSettings {
	m := map[string]render.RadioSettings{}
	if data, err := s.ReadFile(file); err == nil {
		_ = json.Unmarshal(data, &m)
	}
	return m
}

func (e *Engine) loadRadioOrig() map[string]render.RadioSettings {
	return LoadRadioOrig(e.Sys, e.Paths.RadioOrigFile)
}

func (e *Engine) saveRadioOrig(m map[string]render.RadioSettings) error {
	old, _ := e.Sys.ReadFile(e.Paths.RadioOrigFile)
	if len(m) == 0 {
		if old != nil {
			return e.Sys.Remove(e.Paths.RadioOrigFile)
		}
		return nil
	}
	data, _ := json.MarshalIndent(m, "", "  ")
	data = append(data, '\n')
	if string(old) == string(data) {
		return nil
	}
	return e.Sys.WriteFile(e.Paths.RadioOrigFile, data)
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
			if err := e.run([]string{"No such file"}, argv...); err != nil {
				return err
			}
		}
	}
	for _, r := range n.Rules {
		if !had[ruleKey(r)] {
			rep.Changed = true
			argv := append([]string{"ip", "rule", "add"}, r.Args()...)
			if err := e.run([]string{"File exists"}, argv...); err != nil {
				return err
			}
		}
	}
	return nil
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
		return e.run([]string{"No such file"}, "nft", "delete", "table", "inet", "segap")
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
	return nil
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
	return nil
}

// EnsureWifi brings up again a radio of SegAP's whose setup failed. netifd gives up for good when hostapd takes over
// 30 s to answer, as on a busy GL-AR300M: no hotspot, and no Wi-Fi uplink on that radio either. The next setup can
// leave the uplink out: that radio too.
func (e *Engine) EnsureWifi() {
	if e.applied == nil || len(e.applied.Bands) == 0 {
		return
	}
	if w, err := e.wifiState(nil); err == nil {
		now := time.Now
		if e.Now != nil {
			now = e.Now
		}
		bad := append(w.failed, w.partly...)
		for r := range e.radioTried {
			if !slices.Contains(bad, r) && !slices.Contains(w.pending, r) {
				delete(e.radioTried, r)
			}
		}
		e.retryRadios(bad, now())
	}
}

func (e *Engine) retryRadios(radios []string, now time.Time) {
	sort.Strings(radios)
	for _, r := range radios {
		gap := radioRetryMin
		if t, ok := e.radioTried[r]; ok {
			if now.Sub(t.at) < t.gap {
				continue
			}
			gap = min(2*t.gap, radioRetryMax)
		}
		if e.radioTried == nil {
			e.radioTried = map[string]radioRetry{}
		}
		e.radioTried[r] = radioRetry{now, gap}
		e.Logf("the setup of %s failed: bringing it up again", r)
		if err := e.Sys.Exec("wifi", "up", r); err != nil {
			e.Logf("wifi up %s: %v", r, err)
		}
	}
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
	if out, err := e.Sys.Query("uci", "-q", "show", "wireless"); err == nil {
		secs := system.ParseUCIShow(out)
		device := map[string]string{}
		for _, s := range secs {
			if s.Type == "wifi-iface" {
				device[s.Name] = s.Get("device")
			}
		}
		orig := e.loadRadioOrig()
		managed := map[string]bool{}
		for r := range orig {
			managed[r] = true
		}
		for r := range n.RadioOrig {
			managed[r] = true
		}
		for _, s := range secs {
			switch {
			case strings.HasPrefix(s.Name, "segap_"):
				sec := s.Section()
				if s.Type == "wifi-iface" {
					sec.Radio = s.Get("device")
				} else {
					sec.Radio = device[s.Get("iface")]
				}
				p.Wireless = append(p.Wireless, sec)
			case s.Type == "wifi-device" && managed[s.Name]:
				for _, name := range render.RadioOptionNames {
					p.RadioOpts = append(p.RadioOpts, render.RadioOpt{Radio: s.Name, Option: name, Value: s.Get(name)})
				}
			}
		}
	}
	if out, err := e.Sys.Query("uci", "-q", "show", "firewall"); err == nil {
		for _, s := range system.ParseUCIShow(out) {
			if strings.HasPrefix(s.Name, "segap_") {
				p.Firewall = append(p.Firewall, s.Section())
			}
		}
	}
	if data, err := e.Sys.ReadFile(n.DnsmasqPath); err == nil {
		p.DnsmasqPath, p.Dnsmasq = n.DnsmasqPath, string(data)
	}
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
	return local || link || (inRange && strings.HasPrefix(r.Iif, "br-sg")) || render.OwnTsRule(r.Pref, r.Iif)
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
	var errs []string
	fail := func(err error) {
		if err != nil {
			errs = append(errs, err.Error())
		}
	}

	// Wi-Fi first: no new devices.
	radios := map[string]bool{}
	if out, err := e.Sys.Query("uci", "-q", "show", "wireless"); err == nil {
		secs := system.ParseUCIShow(out)
		device := map[string]string{}
		for _, s := range secs {
			if s.Type == "wifi-iface" {
				device[s.Name] = s.Get("device")
			}
		}
		var b strings.Builder
		for _, s := range secs {
			if !strings.HasPrefix(s.Name, "segap_") {
				continue
			}
			b.WriteString("delete wireless." + s.Name + "\n")
			r := s.Get("device")
			if s.Type != "wifi-iface" {
				r = device[s.Get("iface")]
			}
			if r != "" {
				radios[r] = true
			}
		}
		orig := e.loadRadioOrig()
		now := radioValues(secs)
		for _, r := range sortedKeys(orig) {
			if _, ok := now[r]; !ok {
				continue // the radio is gone
			}
			for _, l := range restoreLines(r, orig[r], now) {
				b.WriteString(l + "\n")
			}
			radios[r] = true
		}
		if b.Len() > 0 {
			b.WriteString("commit wireless\n")
			if err := e.uciBatch(b.String()); err != nil {
				fail(err)
			} else {
				fail(e.saveRadioOrig(nil))
				fail(e.restoreRadioOrder(nil))
				var names []string
				for r := range radios {
					names = append(names, r)
				}
				sort.Strings(names)
				for _, r := range names {
					fail(e.Sys.Exec("wifi", "reload", r))
				}
			}
		}
	} else {
		e.Logf("no wireless config (%v)", err) // a router without Wi-Fi: nothing of SegAP's there
	}

	// Bridges (their ports are gone with the Wi-Fi).
	devs, _ := e.Sys.ListDir("/sys/class/net")
	for _, d := range devs {
		if strings.HasPrefix(d, "br-sg") {
			fail(e.run([]string{"Cannot find device"}, "ip", "link", "del", d))
		}
	}

	// Rules and tables.
	if out, err := e.Sys.Query("ip", "-4", "rule", "show"); err == nil {
		for _, r := range system.ParseIPRules(out) {
			if ownRule(r) {
				argv := append([]string{"ip", "rule", "del"}, render.Rule{Pref: r.Pref, To: r.To, Iif: r.Iif, Table: r.Table, Suppress: r.Suppress}.Args()...)
				fail(e.run([]string{"No such file"}, argv...))
			}
		}
	}
	for _, t := range e.usedTables() {
		fail(e.Sys.Exec("ip", "route", "flush", "table", strconv.Itoa(t)))
	}

	// DHCP.
	removed := false
	for _, f := range e.dnsmasqFiles() {
		if _, err := e.Sys.ReadFile(f); err == nil {
			fail(e.Sys.Remove(f))
			removed = true
		}
	}
	if removed {
		fail(e.Sys.Exec("/etc/init.d/dnsmasq", "restart"))
	}

	// Firewall.
	if names := ownSections(e.uciNow("firewall")); len(names) > 0 {
		var b strings.Builder
		for _, n := range names {
			b.WriteString("delete firewall." + n + "\n")
		}
		b.WriteString("commit firewall\n")
		if err := e.uciBatch(b.String()); err != nil {
			fail(err)
		} else {
			fail(e.Sys.Exec("fw4", "reload"))
		}
	}

	// Own nft table.
	out, err := e.Sys.Query("nft", "list", "tables")
	if err != nil || strings.Contains(out, "inet segap") {
		fail(e.run([]string{"No such file"}, "nft", "delete", "table", "inet", "segap"))
	}
	// The ports' filters go with the ports; nftables' table for them stays.
	if strings.Contains(out, "netdev "+nftPortTable) {
		fail(e.run([]string{"No such file"}, "nft", "delete", "table", "netdev", nftPortTable))
	}
	e.removeWifiFiles(nil)
	_ = e.Sys.Remove(render.WifiDir)
	_ = e.Sys.Remove(e.Paths.NftFile)
	_ = e.Sys.Remove(e.Paths.PortsFile)
	_ = e.Sys.Remove(e.Paths.StateFile)
	// The access policy's client sets' files (their fw4 sections went with the others).
	if names, err := e.Sys.ListDir(render.AclDir); err == nil {
		for _, name := range names {
			_ = e.Sys.Remove(render.AclDir + "/" + name)
		}
	}
	_ = e.Sys.Remove(render.AclDir)
	if len(errs) == 0 {
		_ = e.Sys.Remove(e.Paths.DirtyFile)
	}
	e.savedState = ""
	e.applied = &render.Plan{}
	e.ports = nil
	e.leasesSig = ""
	e.aclSig, e.aclAddrs, e.aclFiles = "", nil, nil
	if len(errs) > 0 {
		return fmt.Errorf("stop: %s", strings.Join(errs, "; "))
	}
	return nil
}

// dnsmasqFiles are the places SegAP's drop-in may be.
func (e *Engine) dnsmasqFiles() []string {
	files := []string{"/tmp/dnsmasq.d/segap.conf"}
	add := func(f string) {
		for _, x := range files {
			if x == f {
				return
			}
		}
		files = append(files, f)
	}
	if e.applied != nil && e.applied.DnsmasqPath != "" {
		add(e.applied.DnsmasqPath)
	}
	add(path.Join(system.DnsmasqInfo(e.Sys).ConfDir, "segap.conf"))
	return files
}

// checkWifi waits until hostapd runs every access point of the radios just reloaded, the router's own and SegAP's.
// On a driver that can't add SegAP's network (ath11k on a GL-AXT1800, GL's kernel 5.4: "Could not set interface
// segap-2g flags (UP): Resource busy") hostapd gives up on the whole radio, the router's own Wi-Fi on it too: the
// apply then fails, and the controller brings the previous config back at once instead of after the rollback
// timer. Fails at once when hostapd logs "Interface initialization failed" again (failedBefore: how often before
// the reload), else after WifiWait. When the router can't say (no ubus), it doesn't hold the apply up.
//
// Radios switched off in the router's settings are not waited for. When only SegAP's network on one radio is
// missing and it runs on another, the apply goes on with a warning: one bad radio doesn't take the good one down.
func (e *Engine) checkWifi(radios []string, failedBefore int) (warning string, err error) {
	if len(radios) == 0 {
		return "", nil
	}
	now, sleep := e.Now, e.Sleep
	if now == nil {
		now = time.Now
	}
	if sleep == nil {
		sleep = time.Sleep
	}
	wait := e.WifiWait
	if wait <= 0 {
		wait = DefaultWifiWait
	}
	deadline := now().Add(wait)
	for {
		w, err := e.wifiState(radios)
		if err != nil {
			e.Logf("wifi check: %v (not checked)", err)
			return "", nil
		}
		e.retryRadios(w.failed, now())
		if len(w.missing) == 0 {
			if len(w.off) > 0 && w.segapRunning == 0 {
				return "", fmt.Errorf("%s is switched off in the router's Wi-Fi settings: switch it on, then start SegAP",
					strings.Join(w.off, ", "))
			}
			return "", nil
		}
		failed := e.hostapdFailures() > failedBefore
		if failed || !now().Before(deadline) {
			why := e.hostapdErrors()
			if why != "" {
				why = " (hostapd: " + why + ")"
			}
			if strings.Contains(why, "Resource busy") {
				for _, r := range radios {
					if bi, err := strconv.Atoi(strings.TrimSpace(e.uciGet("wireless." + r + ".beacon_int"))); err == nil && bi < 100 {
						why += fmt.Sprintf(". %s's beacon interval is %d: the driver may need 100 for a second network", r, bi)
					}
				}
			}
			msg := fmt.Sprintf("the Wi-Fi of %s didn't come back: hostapd doesn't run %s%s", strings.Join(w.missingOn, ", "),
				strings.Join(w.missing, ", "), why)
			if !w.ownMissing && w.segapRunning > 0 {
				return msg + ". SegAP runs on the other radio", nil
			}
			return "", errors.New(msg)
		}
		sleep(time.Second)
	}
}

// wifiState is what hostapd runs of the access points that should be on the air.
type wifiState struct {
	missing      []string // enabled access points hostapd doesn't run (by ifname, or section when netifd gave it none)
	missingOn    []string // their radios
	ownMissing   bool     // one of them is the router's own
	off          []string // radios switched off in the router's settings, with a network of SegAP's
	failed       []string // radios with a network of SegAP's whose setup netifd gave up
	partly       []string // such radios that are up without one of their interfaces (the uplink's)
	pending      []string // radios being set up
	segapRunning int      // SegAP's access points that run, on every radio
}

// wifiState looks at radios (segapRunning: at all of them), from `ubus call network.wireless status` and
// `ubus list hostapd.*`.
func (e *Engine) wifiState(radios []string) (w wifiState, err error) {
	out, err := e.Sys.Query("ubus", "call", "network.wireless", "status")
	if err != nil {
		return w, err
	}
	var st map[string]struct {
		Disabled   bool `json:"disabled"`
		Up         bool `json:"up"`
		Pending    bool `json:"pending"`
		Failed     bool `json:"retry_setup_failed"`
		Interfaces []struct {
			Section string `json:"section"`
			Ifname  string `json:"ifname"`
			Config  struct {
				Mode     string `json:"mode"`
				Disabled bool   `json:"disabled"`
			} `json:"config"`
		} `json:"interfaces"`
	}
	if err := json.Unmarshal([]byte(out), &st); err != nil || len(st) == 0 {
		return w, errors.New("no wireless status")
	}
	list, err := e.Sys.Query("ubus", "list", "hostapd.*")
	if err != nil {
		list = ""
	}
	running := map[string]bool{}
	for _, l := range strings.Fields(list) {
		running[strings.TrimPrefix(l, "hostapd.")] = true
	}
	// hostapd may still get to an access point after netifd gave the radio up: such a radio doesn't count as running.
	gaveUp := func(r string) bool { return st[r].Failed && !st[r].Up && !st[r].Pending && !st[r].Disabled }
	for name, d := range st {
		if d.Pending {
			w.pending = append(w.pending, name)
		}
		own, partly := false, false
		for _, i := range d.Interfaces {
			own = own || strings.HasPrefix(i.Section, "segap_")
			partly = partly || (d.Up && !d.Pending && !d.Disabled && !i.Config.Disabled && i.Ifname == "")
			if !d.Disabled && !gaveUp(name) && strings.HasPrefix(i.Section, "segap_") && i.Ifname != "" && running[i.Ifname] {
				w.segapRunning++
			}
		}
		if own && gaveUp(name) {
			w.failed = append(w.failed, name)
		} else if own && partly {
			w.partly = append(w.partly, name)
		}
	}
	for _, r := range radios {
		if st[r].Disabled {
			w.off = append(w.off, r)
			continue
		}
		bad := false
		for _, i := range st[r].Interfaces {
			if i.Config.Mode != "ap" || i.Config.Disabled || (i.Ifname != "" && running[i.Ifname] && !gaveUp(r)) {
				continue
			}
			name := i.Ifname
			if name == "" {
				name = i.Section
			}
			w.missing = append(w.missing, name)
			bad = true
			if !strings.HasPrefix(i.Section, "segap_") {
				w.ownMissing = true
			}
		}
		if bad {
			w.missingOn = append(w.missingOn, r)
		}
	}
	return w, nil
}

// hostapdFailures is how often the system log says hostapd's "Interface initialization failed".
func (e *Engine) hostapdFailures() int {
	out, err := e.Sys.Query("logread")
	if err != nil {
		return 0
	}
	return strings.Count(out, "Interface initialization failed")
}

// hostapdErrors are hostapd's last error lines in the system log (for the failure message).
func (e *Engine) hostapdErrors() string {
	out, err := e.Sys.Query("logread")
	if err != nil {
		return ""
	}
	var errs []string
	for _, l := range strings.Split(out, "\n") {
		if !strings.Contains(l, "hostapd") || !strings.Contains(l, ".err ") {
			continue
		}
		if _, msg, ok := strings.Cut(l, "hostapd: "); ok {
			errs = append(errs, strings.TrimSpace(msg))
		}
	}
	if len(errs) > 3 {
		errs = errs[len(errs)-3:]
	}
	return strings.Join(errs, "; ")
}

// uciGet is one UCI value ("" when unset).
func (e *Engine) uciGet(key string) string {
	out, err := e.Sys.Query("uci", "-q", "get", key)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}
