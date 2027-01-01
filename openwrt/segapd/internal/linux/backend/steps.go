package backend

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/compile"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// step is the apply that is going on, between Before and After.
type step struct {
	d *draft
	// watched: somebody asked for it (a start, a change, or undoing one), so the device's own connections are guarded. Else
	// SegAP follows the device, or takes over what a segapd before it left running.
	watched bool
	taking  bool
	// lenient: a change is undone while access points are on the air. What came up beside them since they started (a
	// program SegAP can't run beside, a NetworkManager that doesn't answer) refused the change; it is no reason to take
	// away the networks that ran with it until then.
	lenient bool
	before  host.Routes
	window  time.Duration
	// unfit are access points whose channel turned out not to be allowed once the country was set.
	unfit map[string]bool
	warn  []string
}

func (l *Linux) stepWarning(rep *apply.Report, format string, a ...any) {
	w := fmt.Sprintf(format, a...)
	l.Logf("%s", w)
	if rep != nil {
		rep.Warnings = append(rep.Warnings, w)
	} else {
		l.step.warn = append(l.step.warn, w)
	}
}

// Before takes what SegAP needs of the device, after it has noted how that was: the routes, the settings, the radios and
// boards from NetworkManager, the country.
func (l *Linux) Before(e *apply.Engine, prev, n *render.Plan) error {
	l.eng = e
	if n.Os == nil || l.draft == nil || l.draft.plan != n {
		return errors.New("this plan can't run here: it has problems")
	}
	applied := e.Applied()
	l.step = step{d: l.draft, unfit: map[string]bool{}, window: host.GuardWindow,
		taking: e.Cause == apply.CauseStart && l.run == nil && applied != nil && applied.Forwards()}
	l.step.watched = e.Cause != apply.CauseUpdate && !l.step.taking
	l.step.lenient = e.Cause == apply.CauseRestore && len(l.onAir()) > 0
	l.done = false
	// Until After: if segapd ends in between, nothing of what the state file says can be relied on (Collect).
	if err := e.Sys.WriteFile(e.Paths.DirtyFile, []byte("1\n")); err != nil {
		return err
	}
	cc := l.step.d.o.Platform.Country
	if l.step.watched {
		// Before systemd-networkd may have to be started again, too.
		if err := l.unlessLenient(l.noteRoutes(e.Cause == apply.CauseRestore)); err != nil {
			return fmt.Errorf("the %s's own connections can't be read: %w", config.DeviceWord, err)
		}
		if cc != "" && l.step.before.Country != cc || cc == "" && system.Exists(l.Sys, countryFile) {
			l.step.window = host.GuardWindowCountry
		}
	}
	if err := l.systemdOn(); err != nil {
		return err
	}
	if l.step.watched {
		if err := l.unlessLenient(host.Conflicts(l.Sys)); err != nil {
			return err
		}
	}
	if _, err := host.Snapshot(l.Sys); err != nil {
		return err
	}
	if err := l.closeForward(applied, n); err != nil {
		return err
	}
	if err := l.takeRadios(n); err != nil {
		return err
	}
	l.takeBoards()
	if err := l.setCountry(e.Cause, n, cc); err != nil {
		return err
	}
	if e.Cause != apply.CauseUpdate {
		for _, r := range n.Os.Radios {
			if err := host.PowerSaveOff(l.Sys, r.Netdev); err != nil {
				l.Logf("power saving of %s: %v", r.Netdev, err)
			}
		}
	}
	return l.Sys.MkdirAll(platform.HostapdDir)
}

// unlessLenient passes err on, or only tells it.
func (l *Linux) unlessLenient(err error) error {
	if err != nil && l.step.lenient {
		l.stepWarning(nil, "%v", err)
		return nil
	}
	return err
}

// systemdOn has udev and systemd-networkd leave SegAP's interfaces and ip rules alone: at each start, before the first of
// them is made, and when the device's interfaces changed. Where that can't be, SegAP doesn't start; what runs already goes
// on, and the status says why.
func (l *Linux) systemdOn() error {
	if !l.step.watched && l.setFor == l.step.d.ifs {
		return nil
	}
	l.setFor, l.refused = "", ""
	err := l.patiently(l.inForce(), func() error { return host.SystemdOn(l.Sys) })
	if err == nil {
		l.setFor = l.step.d.ifs
		return nil
	}
	var c *host.ConflictError
	if errors.As(err, &c) {
		l.refused = c.Error()
	}
	if l.step.watched {
		return l.unlessLenient(err)
	}
	l.Logf("SegAP's settings for systemd: %v", err)
	return nil
}

// closeForward loads the firewall before a first start switches routing on, which the engine does next: between the
// device's other networks it stays off all the time.
func (l *Linux) closeForward(applied, n *render.Plan) error {
	if applied != nil && applied.Os != nil || !l.step.d.o.CloseForward || !n.Forwards() {
		return nil // Firewall has loaded it, or there is nothing to close
	}
	if v, err := l.Sys.ReadFile("/proc/sys/net/ipv4/ip_forward"); err != nil || strings.TrimSpace(string(v)) != "0" {
		return nil
	}
	return l.loadFw(n, nil)
}

// noteRoutes reads how the device is connected before the change. When one is undone, that is how it was before that one.
func (l *Linux) noteRoutes(undone bool) error {
	if undone {
		if r, ok, err := host.LoadRoutes(l.Sys); err == nil && ok {
			l.step.before = r
			return nil
		}
		if err := host.ForgetRoutes(l.Sys); err != nil {
			return err
		}
	}
	r, err := host.RoutesBefore(l.Sys)
	l.step.before = r
	return err
}

// takeRadios takes the plan's radios from NetworkManager. Where only something else changed, those it has given already
// are left alone: each question to it takes a fifth of a second on a Zero 2 W.
func (l *Linux) takeRadios(n *render.Plan) error {
	var had []string
	if l.step.lenient {
		had, _ = host.HeldRadios(l.Sys)
	}
	for _, r := range n.Os.Radios {
		if r.MAC == "" {
			l.stepWarning(nil, "The Wi-Fi radio %s doesn't tell its permanent MAC address: the %s's own network program can't be kept away from it", r.Netdev, config.DeviceWord)
			continue
		}
		if l.held[r.MAC] && !l.step.watched {
			continue
		}
		if err := l.patiently(l.inForce(), func() error { return host.HoldRadio(l.Sys, r.MAC, true) }); err != nil {
			err = fmt.Errorf("the Wi-Fi radio %s can't be taken over: %w", r.Netdev, err)
			if !slices.Contains(had, r.MAC) {
				return err
			}
			l.stepWarning(nil, "%v", err) // it was SegAP's before, and still is
			continue
		}
		l.held[r.MAC] = true
	}
	return nil
}

// takeBoards does it for the HaLow boards of the enabled links, and gives the others back. A board that stays with
// NetworkManager is no reason to leave the Wi-Fi off.
func (l *Linux) takeBoards() {
	if l.boarded && slices.Equal(l.boards, l.step.d.boards) {
		return
	}
	serials := l.step.d.boards
	if err := l.patiently(l.inForce(), func() error { return host.HoldBoards(l.Sys, serials) }); err != nil {
		l.boarded = false // tried again with the next change
		l.stepWarning(nil, "The HaLow boards can't be taken from the %s's own network program: %v", config.DeviceWord, err)
		return
	}
	l.boards, l.boarded = l.step.d.boards, true
}

func (l *Linux) setCountry(cause apply.Cause, n *render.Plan, cc string) error {
	if cc == "" {
		// No Wi-Fi runs, and the device's country stays as it is, except after a first setup that is undone.
		if cause != apply.CauseRestore {
			return nil
		}
		if err := l.oldCountry(); err != nil {
			return err
		}
		l.country, l.putBack = "", false
		return l.Sys.Remove(countryFile)
	}
	if !l.step.watched && !l.step.taking && l.country == cc {
		return nil
	}
	was, err := host.Country(l.Sys)
	if err != nil {
		return err
	}
	if l.step.watched && cause != apply.CauseRestore {
		// For StopLast, if this change is undone and SegAP didn't run before it.
		if old := l.step.before.Country; old != "" && old != cc {
			err = l.Sys.WriteFile(countryFile, []byte(old+"\n"))
		} else {
			err = l.Sys.Remove(countryFile)
		}
		if err != nil {
			return err
		}
	}
	set := host.SetCountry
	if cause == apply.CauseRestore && l.step.before.Country == cc {
		set = host.RestoreCountry // the device's own connection worked with it: no questions asked
	}
	if err := set(l.Sys, cc); err != nil {
		return err
	}
	l.country, l.putBack = cc, false
	if was == cc {
		return nil
	}
	// The plan was made with what the country allows. What the driver makes of it is known only now.
	l.read = radiosRead{}
	list, err := facts.RadiosIn(l.Sys, "")
	if err != nil {
		return err
	}
	for _, r := range n.Os.Radios {
		for _, x := range list {
			if x.PermMAC == r.MAC && r.MAC != "" && !slices.Contains(x.Bands[r.Band], r.Channel) {
				l.Logf("%s: the driver doesn't allow channel %d in %s", r.Ifname, r.Channel, cc)
				l.step.unfit[r.Ifname] = true
			}
		}
	}
	return nil
}

// Observe adds the ports there are, for the engine: all else is compared with the device itself, always.
func (l *Linux) Observe(e *apply.Engine, _, into *render.Plan) {
	devs, _ := e.Sys.ListDir("/sys/class/net")
	for _, br := range devs {
		if !strings.HasPrefix(br, "br-sg") {
			continue
		}
		ports, _ := e.Sys.ListDir("/sys/class/net/" + br + "/brif")
		for _, p := range ports {
			if !strings.HasPrefix(p, "segap-") {
				continue
			}
			on := func(f string) bool {
				v, _ := e.Sys.ReadFile("/sys/class/net/" + p + "/brport/" + f)
				return strings.TrimSpace(string(v)) == "1"
			}
			// Package wifi looks for the filter itself. (On an access point that is its own port hostapd does that work.)
			apart := on("isolated")
			into.Ports = append(into.Ports, render.Port{Name: p, Bridge: br, Hairpin: on("hairpin_mode"), Isolated: apart, DropLocal: apart && apply.IsVlanPort(p)})
		}
	}
}

func fileOf(p *render.Plan, path string) string {
	if p != nil && p.Os != nil {
		for _, f := range p.Os.Files {
			if f.Path == path {
				return f.Text
			}
		}
	}
	return ""
}

// put writes a file that differs.
func (l *Linux) put(path, text string) (changed bool, err error) {
	if old, err := l.Sys.ReadFile(path); err == nil && string(old) == text {
		return false, nil
	}
	return true, l.Sys.WriteFile(path, []byte(text))
}

// ---------------------------------------------------------------- firewall

// sgfwFile is what was last loaded.
const sgfwFile = platform.RunDir + "/sgfw.nft"

// Firewall loads table inet sgfw with the access policy's client sets filled, in one transaction. Connections that the new
// rules may no longer allow end: "established" comes first in every chain.
func (l *Linux) Firewall(e *apply.Engine, prev, n *render.Plan, addrs map[string][]string, force bool, rep *apply.Report) error {
	old := ""
	if prev.Os != nil && !force {
		old = prev.Os.Fw
	}
	sets := aclSets(n)
	if old != n.Os.Fw || old == "" {
		if err := l.loadFw(n, addrs); err != nil {
			return err
		}
		rep.Changed, rep.FirewallReloaded = true, true
	} else if len(sets) > 0 && !sameAddrs(addrs, e.AclAddrs()) {
		if err := l.Sys.ExecInput(compile.AclElements(sets, addrs), "nft", "-f", "-"); err != nil {
			return err
		}
		rep.Changed = true
	}
	if net := compile.UsbLanEnds(prev, n); net != "" {
		if err := e.Run([]string{"0 flow entries"}, "conntrack", "-D", "-s", net); err != nil {
			l.stepWarning(rep, "USB port: connections that are open now may go on although the rules changed: %v", err)
		}
	}
	if len(prev.Bridges) == 0 {
		return nil // nobody else can have a connection
	}
	for _, g := range tightened(old, n, e.AclAddrs(), addrs) {
		if err := e.Run([]string{"0 flow entries"}, "conntrack", "-D", "-s", g.Subnet); err != nil {
			l.stepWarning(rep, "%s: connections that are open now may go on although the rules changed: %v", g.Name, err)
		}
	}
	return nil
}

func aclSets(p *render.Plan) []render.AclSet {
	if p == nil || p.Acl == nil {
		return nil
	}
	return p.Acl.Sets
}

func (l *Linux) loadFw(p *render.Plan, addrs map[string][]string) error {
	text := p.Os.Fw
	if text == "" {
		text = compile.FwDelete // nothing of SegAP's to judge
	} else {
		text += compile.AclElements(aclSets(p), addrs)
	}
	if err := l.Sys.WriteFile(sgfwFile, []byte(text)); err != nil {
		return err
	}
	return l.Sys.Exec("nft", "-f", sgfwFile)
}

func sameAddrs(a, b map[string][]string) bool {
	for k, v := range a {
		if !slices.Equal(v, b[k]) {
			return false
		}
	}
	for k, v := range b {
		if len(v) > 0 && len(a[k]) == 0 {
			return false
		}
	}
	return true
}

// tightened are the networks whose rules changed: their own chains, or a set these name. Without the old text (a first
// start, or after a failure) all of them.
func tightened(old string, n *render.Plan, had, addrs map[string][]string) []render.GroupInfo {
	var out []render.GroupInfo
	for _, g := range n.Groups {
		z := render.ZoneName(g.ID)
		rules := chain(n.Os.Fw, "in_"+z) + chain(n.Os.Fw, "fw_"+z)
		is := old != "" && rules == chain(old, "in_"+z)+chain(old, "fw_"+z)
		if is && strings.Contains(rules, "@home4 goto no") {
			is = block(n.Os.Fw, "set home4") == block(old, "set home4")
		}
		for _, s := range aclSets(n) {
			if is && strings.Contains(rules, "@"+s.Name) {
				for _, ip := range had[s.Name] {
					is = is && slices.Contains(addrs[s.Name], ip)
				}
			}
		}
		if !is {
			out = append(out, g)
		}
	}
	return out
}

func chain(text, name string) string { return block(text, "chain "+name) }

// block is one chain or set of the table's text.
func block(text, head string) string {
	_, b, ok := strings.Cut(text, "\t"+head+" {\n")
	if !ok {
		return ""
	}
	b, _, _ = strings.Cut(b, "\n\t}\n")
	return b
}

// SetAcl puts new addresses into the client sets. A connection to an address that is gone from one ends.
func (l *Linux) SetAcl(e *apply.Engine, sets []render.AclSet, addrs map[string][]string) error {
	if err := l.Sys.ExecInput(compile.AclElements(sets, addrs), "nft", "-f", "-"); err != nil {
		return err
	}
	p := e.Applied()
	if p == nil || p.Os == nil {
		return nil
	}
	for _, g := range tightened(p.Os.Fw, p, e.AclAddrs(), addrs) {
		if err := e.Run([]string{"0 flow entries"}, "conntrack", "-D", "-s", g.Subnet); err != nil {
			l.Logf("%s: %v", g.Name, err)
		}
	}
	return nil
}

// tablesThere: p's tables are loaded (nil: not known which, so both). An nft that doesn't answer counts as "no".
func (l *Linux) tablesThere(p *render.Plan) bool {
	out, err := l.Sys.Query("nft", "list", "tables")
	if err != nil {
		return false
	}
	have := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		have[strings.TrimSpace(line)] = true
	}
	// Without a network there is only the first, which keeps routing closed.
	return have["table inet "+compile.FwTable] && (have["table inet segap"] || p != nil && p.Nft == "")
}

// needTables loads what is missing of p's tables, with their sets. An error: they aren't there, and no access point may be.
func (l *Linux) needTables(e *apply.Engine, p *render.Plan, addrs map[string][]string) error {
	if p.Os.Fw == "" || l.tablesThere(p) {
		return nil
	}
	l.Logf("SegAP's firewall tables are gone: loading them again")
	if err := l.loadFw(p, addrs); err != nil {
		return err
	}
	// The engine reloads the table of the plan in effect, and in the middle of an apply that is still the old one.
	was := e.Applied()
	e.SetApplied(p)
	err := e.ReloadNft()
	e.SetApplied(was)
	if err != nil {
		return err
	}
	if !l.tablesThere(p) {
		return errors.New("SegAP's firewall tables aren't there after they were loaded")
	}
	return nil
}

// ---------------------------------------------------------------- fixed neighbour entries

// neighbours are the entries by bridge: address -> MAC.
type neighbours map[string]map[string]string

// Leases makes each lease and fixed IP a permanent neighbour entry on its network's bridge, so that no device can take
// another one's incoming traffic with false ARP answers; the others SegAP made there go.
func (l *Linux) Leases(e *apply.Engine, n *render.Plan, elems map[string][]render.Elem) error {
	want := neighbours{}
	for _, s := range n.Sets {
		if !exists(l.Sys, s.Bridge) {
			continue
		}
		m := map[string]string{}
		for _, x := range append(slices.Clone(elems[s.Name]), s.Fixed...) { // the fixed ones count
			m[x.IP] = strings.ToLower(x.MAC)
		}
		want[s.Bridge] = m
	}
	l.watch.neigh = want
	return l.setNeighbours(want)
}

func (l *Linux) setNeighbours(want neighbours) error {
	out, err := l.Sys.Query("ip", "-j", "-4", "neigh", "show", "nud", "permanent")
	if err != nil {
		return err
	}
	var list []struct{ Dst, Dev, Lladdr string }
	if strings.TrimSpace(out) != "" {
		if err := json.Unmarshal([]byte(out), &list); err != nil {
			return fmt.Errorf("ip neigh: %w", err)
		}
	}
	have := neighbours{}
	for _, x := range list {
		if have[x.Dev] == nil {
			have[x.Dev] = map[string]string{}
		}
		have[x.Dev][x.Dst] = strings.ToLower(x.Lladdr)
	}
	var lines []string
	for br, m := range want {
		for ip, mac := range m {
			if have[br][ip] != mac {
				lines = append(lines, "neigh replace "+ip+" lladdr "+mac+" nud permanent dev "+br)
			}
		}
		for ip := range have[br] {
			if m[ip] == "" {
				lines = append(lines, "neigh del "+ip+" dev "+br)
			}
		}
	}
	if len(lines) == 0 {
		return nil
	}
	slices.Sort(lines)
	return l.Sys.ExecInput(strings.Join(lines, "\n")+"\n", "ip", "-4", "-batch", "-")
}

// ---------------------------------------------------------------- Wi-Fi

func pskFile(r render.OsRadio) string { return compile.PskFile(r.Ifname) }

// startedFile says what an access point's hostapd was last started with. The files alone don't: segapd may have ended
// between writing them and the start.
func startedFile(ifname string) string { return platform.RunDir + "/started-" + ifname }

func denyFile(r render.OsRadio) string { return compile.DenyFile(r.Ifname) }

// startedWith is a signature of everything hostapd reads only at its start, and of the radio.
func startedWith(p *render.Plan, r render.OsRadio) string {
	h := sha256.New()
	id := r.MAC
	if id == "" {
		id = r.Netdev
	}
	fmt.Fprintf(h, "%s %s %s\n", id, r.Ifname, r.Mode)
	for _, f := range p.Os.Files {
		if f.Unit == compile.ApUnit(r.Band) && f.Path != pskFile(r) && f.Path != denyFile(r) {
			fmt.Fprintf(h, "%s %d\n%s", f.Path, len(f.Text), f.Text)
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

// Wifi starts the access points whose settings changed, gives the others their new passwords, block list or transmit power, and stops
// the ones the plan doesn't have. Two radios are independent: one that doesn't start is tried again beside the other.
// (After an apply that failed half way nothing is started for safety's sake: startedFile tells what runs.)
func (l *Linux) Wifi(e *apply.Engine, prev, n *render.Plan, _ bool, rep *apply.Report) (map[string]bool, error) {
	want := map[string]render.OsRadio{}
	for _, r := range n.Os.Radios {
		want[r.Ifname] = r
	}
	for _, band := range []string{"2g", "5g"} {
		ifname := render.APIfname(band)
		if _, ok := want[ifname]; ok || !l.apThere(band) {
			continue
		}
		if err := l.stopAP(band); err != nil {
			return nil, err
		}
		rep.Changed = true
	}
	if len(want) == 0 {
		return nil, l.APs.SyncRules()
	}
	// No access point without the firewall.
	if err := l.needTables(e, n, e.AclAddrs()); err != nil {
		l.allDown()
		return nil, fmt.Errorf("the firewall can't be loaded, so no access point starts: %w", err)
	}
	var starts []render.OsRadio
	for _, r := range n.Os.Radios {
		restart, err := l.keepAP(n, r, rep)
		if err != nil {
			return nil, err
		}
		if restart {
			starts = append(starts, r)
		}
	}
	if len(starts) > 0 {
		// The access points that go on don't wait for the others, each of which can take 20 seconds: a network whose devices
		// are to be kept apart from now on gets its rules there first.
		if err := l.APs.SyncRules(); err != nil {
			return nil, err
		}
		if err := l.pinFirst(e, n); err != nil {
			return nil, err
		}
	}
	if len(starts) > 1 {
		// Two access points may change places, and a radio carries one.
		for _, r := range starts {
			if err := l.APs.Stop(r.Ifname); err != nil {
				return nil, err
			}
		}
	}
	reloaded, failed := map[string]bool{}, []string{}
	for _, r := range starts {
		rep.Changed = true
		rep.ReloadedRadios = append(rep.ReloadedRadios, r.Netdev)
		reloaded[r.Netdev] = true
		why, err := l.startAP(n, r)
		if err != nil {
			return nil, err
		}
		if why != nil {
			failed = append(failed, fmt.Sprintf("SegAP's %s access point doesn't start: %v", bandName[r.Band], why))
		}
	}
	if len(failed) > 0 {
		if l.step.watched && !slices.ContainsFunc(n.Os.Radios, func(r render.OsRadio) bool { return l.APs.State(r.Ifname).Up }) {
			return nil, errors.New(strings.Join(failed, "; "))
		}
		for _, f := range failed {
			l.stepWarning(rep, "%s. It is tried again", f)
		}
	}
	return reloaded, l.APs.SyncRules()
}

// pinFirst sets the routing of networks that are pinned to an uplink before an access point starts. The engine does it
// after the last one is up, which can take 20 seconds for each: until then the devices of one that may only use its own
// uplink would go out by any other.
func (l *Linux) pinFirst(e *apply.Engine, n *render.Plan) error {
	if len(n.Routes) == 0 {
		return nil
	}
	for _, r := range n.Routes {
		if err := l.Sys.Exec(append([]string{"ip", "route", "replace"}, r.Args()...)...); err != nil {
			return err
		}
	}
	for _, r := range n.Rules {
		if err := e.Run([]string{"File exists"}, append([]string{"ip", "rule", "add"}, r.Args()...)...); err != nil {
			return err
		}
	}
	return nil
}

var bandName = map[string]string{"2g": "2.4 GHz", "5g": "5 GHz"}

// apThere: there is, or was, an access point on band.
func (l *Linux) apThere(band string) bool {
	ifname := render.APIfname(band)
	if _, ok := l.tended[ifname]; ok || exists(l.Sys, ifname) {
		return true
	}
	for _, f := range []string{startedFile(ifname), compile.ApConf(band)} {
		if _, err := l.Sys.ReadFile(f); err == nil {
			return true
		}
	}
	return false
}

// allDown takes every access point off the air at once: something they need is missing.
func (l *Linux) allDown() {
	l.APs.Silence()
	if err := l.APs.StopAll(); err != nil {
		l.Logf("%v", err)
	}
	for band := range bandName {
		delete(l.tended, render.APIfname(band))
	}
}

func (l *Linux) stopAP(band string) error {
	ifname := render.APIfname(band)
	delete(l.tended, ifname)
	if err := l.APs.Stop(ifname); err != nil {
		return err
	}
	return l.dropFiles(band, nil)
}

// dropFiles removes the access point's files that p doesn't have (nil: all).
func (l *Linux) dropFiles(band string, p *render.Plan) error {
	ifname := render.APIfname(band)
	files := []string{compile.ApConf(band), compile.PskFile(ifname), compile.VlanFile(ifname), compile.DenyFile(ifname)}
	if p == nil {
		files = append(files, startedFile(ifname))
	}
	for _, f := range files {
		// (The block list is there, and empty, when nobody is blocked.)
		if p == nil || !slices.ContainsFunc(p.Os.Files, func(x render.OsFile) bool { return x.Path == f }) {
			if err := l.Sys.Remove(f); err != nil {
				return err
			}
		}
	}
	return nil
}

// keepAP does what can be done without a restart: passwords, blocked devices, transmit power, or taking over an access point that runs. It
// says whether hostapd has to be started again.
func (l *Linux) keepAP(n *render.Plan, r render.OsRadio, rep *apply.Report) (restart bool, err error) {
	sig, err := l.Sys.ReadFile(startedFile(r.Ifname))
	if err != nil && !system.IsNotExist(err) {
		return false, err
	}
	if strings.TrimSpace(string(sig)) != startedWith(n, r) {
		return true, nil
	}
	known, tended := l.tended[r.Ifname]
	changed, err := l.put(pskFile(r), fileOf(n, pskFile(r)))
	if err != nil {
		return false, err
	}
	blocked, err := l.put(denyFile(r), fileOf(n, denyFile(r)))
	if err != nil {
		return false, err
	}
	if !tended || l.APs.State(r.Ifname).Off {
		// Another segapd started it. (Its passwords are compared by package wifi, which also gives it the block list.)
		l.tended[r.Ifname] = r
		if !l.APs.Adopt(r) {
			l.Logf("%s isn't running: it is started", r.Ifname)
			return l.step.watched, nil // somebody waits for it; else package wifi does it by and by
		}
		return false, nil
	}
	if st := l.APs.State(r.Ifname); l.step.watched && !st.Up && !st.Loading {
		return true, nil // it waits for its next try, which can be half an hour away: somebody asked for it now
	}
	if changed {
		rep.Changed = true
		if err := l.APs.ReloadPasswords(r.Ifname); err != nil {
			// A withdrawn password must not go on working.
			l.Logf("%s: the new passwords weren't taken over (%v): starting it again", r.Ifname, err)
			return true, nil
		}
	}
	if blocked {
		rep.Changed = true
		if err := l.APs.ReloadBlocked(r.Ifname); err != nil {
			l.Logf("%s: the list of blocked devices wasn't taken over (%v): starting it again", r.Ifname, err)
			return true, nil
		}
	}
	if known.TxPower != r.TxPower {
		rep.Changed = true
		if err := l.APs.SetTxPower(r.Ifname, r.TxPower); err != nil {
			l.stepWarning(rep, "%s: its transmit power can't be set: %v", r.Ifname, err)
		}
	}
	l.tended[r.Ifname] = r
	return false, nil
}

// startAP writes the access point's files and starts it. why: it didn't start, and is tried again. An error: what ran
// before can't be stopped.
func (l *Linux) startAP(n *render.Plan, r render.OsRadio) (why, err error) {
	if err := l.Sys.Remove(startedFile(r.Ifname)); err != nil {
		return nil, err
	}
	for _, f := range n.Os.Files {
		if f.Unit == compile.ApUnit(r.Band) {
			if _, err := l.put(f.Path, f.Text); err != nil {
				return nil, err
			}
		}
	}
	if err := l.dropFiles(r.Band, n); err != nil {
		return nil, err
	}
	l.tended[r.Ifname] = r
	if l.step.unfit[r.Ifname] {
		why = fmt.Errorf("the Wi-Fi driver doesn't allow channel %d in this country", r.Channel)
	} else {
		why = l.APs.Start(r)
	}
	if why != nil {
		if err := l.APs.Stop(r.Ifname); err != nil {
			delete(l.tended, r.Ifname)
			return nil, err
		}
	}
	// Whatever ran with the old files is gone: from now on hostapd reads these.
	if err := l.Sys.WriteFile(startedFile(r.Ifname), []byte(startedWith(n, r)+"\n")); err != nil {
		delete(l.tended, r.Ifname)
		return nil, errors.Join(err, l.APs.Stop(r.Ifname))
	}
	if why != nil {
		l.APs.Adopt(r)
	}
	return why, nil
}

// ---------------------------------------------------------------- after

// After lets SegAP's packets through other firewalls, gives back what the plan no longer uses, and opens the guard's
// window.
func (l *Linux) After(e *apply.Engine, n *render.Plan, rep *apply.Report) error {
	if err := l.pass(n); err != nil {
		if l.step.watched && !l.step.lenient {
			return err
		}
		l.Logf("other firewalls: %v", err)
	}
	var pinned []string
	for _, r := range n.Routes {
		if r.Dev != "" && !ownDev(r.Dev) && !slices.Contains(pinned, r.Dev) {
			pinned = append(pinned, r.Dev)
		}
	}
	if err := host.LooseUplinks(l.Sys, pinned); err != nil {
		if l.step.watched {
			return err
		}
		l.Logf("uplinks: %v", err)
	}
	l.giveBack(n)
	l.run = l.step.d
	l.told, l.watch.broken = map[string]toldOf{}, pauses{}
	if len(l.step.unfit) > 0 {
		l.run.radios = "" // the next look at the radios makes a plan with what the driver allows
		l.watch.replan = "the Wi-Fi driver allows other channels than the country does"
	}
	rep.Warnings = append(rep.Warnings, l.step.warn...)
	l.openGuard(e.Cause == apply.CauseRestore, n)
	l.noteCountry()
	if n.Nft == "" {
		l.watch.neigh = nil // no network: the engine doesn't call Leases
	}
	l.done = true
	return nil
}

// pass lets the packets SegAP's firewall accepted through ufw, Docker and the like.
func (l *Linux) pass(p *render.Plan) error {
	w, err := host.Coexist(l.Sys, judged(p))
	if err != nil {
		var c *host.ConflictError
		if errors.As(err, &c) {
			l.coexist = []string{c.Error()}
		}
		return err
	}
	for _, x := range w {
		if !slices.Contains(l.coexist, x) {
			l.Logf("%s", x)
		}
	}
	l.coexist = w
	return nil
}

// judged are all interfaces table sgfw judges: the devices of its zones, and the USB port in the role LAN.
func judged(p *render.Plan) []string {
	var out []string
	if p.Os.UsbLan != "" {
		out = append(out, usbport.Dev)
	}
	for _, s := range p.Firewall {
		if s.Type != "zone" {
			continue
		}
		for _, o := range s.Opts {
			if o.Name == "device" {
				out = append(out, o.Values...)
			}
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// giveBack returns the radios SegAP doesn't use any more to NetworkManager. One that is only unplugged stays SegAP's:
// NetworkManager would else be the first to have it when it comes back.
func (l *Linux) giveBack(n *render.Plan) {
	held, err := host.HeldRadios(l.Sys)
	if err != nil {
		l.Logf("%v", err)
	}
	for _, mac := range held {
		used := slices.ContainsFunc(n.Os.Radios, func(r render.OsRadio) bool { return r.MAC == mac })
		there := slices.ContainsFunc(l.step.d.o.Radios, func(r platform.Radio) bool { return r.PermMAC == mac })
		if used || !there {
			continue
		}
		if err := l.patiently(n, func() error { return host.HoldRadio(l.Sys, mac, false) }); err != nil {
			l.Logf("the Wi-Fi radio %s can't be given back to the %s: %v", mac, config.DeviceWord, err)
			continue
		}
		delete(l.held, mac)
	}
}

// openGuard watches the device's own connections from now on. What was given to SegAP on purpose isn't one.
func (l *Linux) openGuard(undone bool, n *render.Plan) {
	if l.step.taking {
		if l.Guard.Resume() {
			l.Logf("the connection check goes on")
		}
		return
	}
	if !l.step.watched {
		return
	}
	r := l.step.before.Without(l.given(n)...)
	l.later = r.Empty()
	switch {
	case l.later:
		l.Guard.Close()
	case undone:
		l.Guard.OpenAfterUndo(r, l.step.window)
	default:
		l.Guard.Open(r, l.step.window)
	}
}

// given are the interfaces of the radios and boards SegAP has.
func (l *Linux) given(n *render.Plan) []string {
	var out []string
	for _, r := range n.Os.Radios {
		out = append(out, r.Netdev)
	}
	return append(out, l.boardIfaces()...)
}
