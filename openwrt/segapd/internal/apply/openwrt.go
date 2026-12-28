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
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// OpenWrt is the backend of a router: uci, fw4, netifd's `wifi`, the router's own dnsmasq, hostapd over ubus. The
// steps' methods come first, then what they are made of (methods of Engine, as the tests call them).
type OpenWrt struct {
	Sys system.System
	// radioTried are the radios whose setup failed and when they were last brought up again.
	radioTried map[string]radioRetry
	// aclFiles are the access policy's client sets' files as written.
	aclFiles map[string]string
}

// openWrt is the engine's OpenWrt backend and its state.
func (e *Engine) openWrt() *OpenWrt {
	if o, ok := e.backend().(*OpenWrt); ok {
		return o
	}
	return &OpenWrt{Sys: e.Sys}
}

func (*OpenWrt) Name() string { return "openwrt" }

func (*OpenWrt) Collect(e *Engine) (*render.SysInfo, error) {
	return system.CollectSysInfo(e.Sys, LoadRadioOrig(e.Sys, e.Paths.RadioOrigFile))
}

func (*OpenWrt) AdaptSysInfo(*config.Config, *render.SysInfo) {}

// Compile: the rendered sections are what a router runs. uplinkLan can't be switched off there.
func (*OpenWrt) Compile(c *config.Config, _ *render.SysInfo, p *render.Plan) {
	for _, g := range c.Groups {
		if g.Enabled && g.Internet && !g.MayReachUplinkLan(true) {
			p.Warnings = append(p.Warnings, g.Name+": \"May reach the home network\" is off, but a router can't keep a network away from "+
				"the networks behind its uplink: it reaches them")
		}
	}
}

// RefreshUplinks: the firewall's zones name the uplinks, so only the pinned networks' tables follow them.
func (o *OpenWrt) RefreshUplinks(si *render.SysInfo, pinned []string) bool {
	return len(pinned) > 0 && system.RefreshUplinks(o.Sys, si, pinned)
}

func (o *OpenWrt) RefreshRadios(si *render.SysInfo) bool { return system.RefreshRadios(o.Sys, si) }

func (*OpenWrt) Checkpoint(*Engine, json.RawMessage) error { return nil }

func (*OpenWrt) Restore(*Engine) error { return nil }

func (*OpenWrt) Before(*Engine, *render.Plan, *render.Plan) error { return nil }

// Observe reads the segap_* sections, the managed radios' options and the dnsmasq drop-in.
func (*OpenWrt) Observe(e *Engine, n, p *render.Plan) {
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
}

// DHCP writes the dnsmasq drop-in, then restarts dnsmasq (it reads its conf-dir only at start).
func (*OpenWrt) DHCP(e *Engine, prev, n *render.Plan, rep *Report) error {
	if prev.DnsmasqPath != n.DnsmasqPath || prev.Dnsmasq != n.Dnsmasq {
		rep.Changed = true
		if prev.DnsmasqPath != "" && prev.DnsmasqPath != n.DnsmasqPath {
			if err := e.Sys.Remove(prev.DnsmasqPath); err != nil {
				return err
			}
		}
		var err error
		if n.Dnsmasq == "" {
			err = e.Sys.Remove(n.DnsmasqPath)
		} else {
			err = e.Sys.WriteFile(n.DnsmasqPath, []byte(n.Dnsmasq))
		}
		if err != nil {
			return err
		}
		if err := e.Sys.Exec("/etc/init.d/dnsmasq", "restart"); err != nil {
			return err
		}
		rep.DnsmasqRestarted = true
	}
	return nil
}

// Firewall changes only SegAP's sections, then reloads fw4 (no ifup, unlike netifd). The access policy's client sets
// get their files first: fw4 reads them at its reload.
func (o *OpenWrt) Firewall(e *Engine, prev, n *render.Plan, addrs map[string][]string, force bool, rep *Report) error {
	var sets []render.AclSet
	if n.Acl != nil {
		sets = n.Acl.Sets
	}
	if err := o.writeAclFiles(e, sets, addrs); err != nil {
		return err
	}
	if prev.FirewallCanon() != n.FirewallCanon() || (force && len(n.Firewall) > 0) {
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
			return err
		}
		if err := e.Sys.Exec("fw4", "reload"); err != nil {
			return err
		}
		rep.FirewallReloaded = true
	} else if aclSig(addrs) != e.aclSig {
		// No reload (which reads the files): the client sets change in place.
		if err := e.aclLive(sets, addrs); err != nil {
			return err
		}
	}
	o.removeStaleAclFiles(e, sets)
	return nil
}

// SetAcl writes the sets' files, then changes the sets in place.
func (o *OpenWrt) SetAcl(e *Engine, sets []render.AclSet, addrs map[string][]string) error {
	if err := o.writeAclFiles(e, sets, addrs); err != nil {
		return err
	}
	return e.aclLive(sets, addrs)
}

func (*OpenWrt) Leases(*Engine, *render.Plan, map[string][]render.Elem) error { return nil }

// Wifi writes the segap_* sections (and radio options), then runs `wifi reload` for the radios whose part changed.
// hostapd reads the password and VLAN lists when the radio starts: a radio whose lists were not as they should be
// starts again.
func (*OpenWrt) Wifi(e *Engine, prev, n *render.Plan, force bool, rep *Report) (map[string]bool, error) {
	staleFiles, err := e.writeWifiFiles(n)
	if err != nil {
		return nil, err
	}
	var changed []string
	radios := union(prev.Radios(), n.Radios())
	for _, r := range radios {
		if prev.RadioCanon(r) != n.RadioCanon(r) || force || staleFiles[r] {
			changed = append(changed, r)
		}
	}
	reloaded := map[string]bool{}
	if len(changed) > 0 {
		rep.Changed = true
		if err := e.wireless(n); err != nil {
			return nil, err
		}
		e.Hold(10 * time.Second)
		shared := map[string]bool{}
		for _, b := range append(append([]render.BandAP{}, prev.Bands...), n.Bands...) {
			if b.Shared {
				shared[b.Radio] = true
			}
		}
		failedBefore := e.hostapdFailures()
		for _, r := range changed {
			if err := e.Sys.Exec("wifi", "reload", r); err != nil {
				return nil, err
			}
			rep.ReloadedRadios = append(rep.ReloadedRadios, r)
			reloaded[r] = true
			if shared[r] {
				rep.Warnings = append(rep.Warnings, "Reloading "+r+" briefly drops the router's Wi-Fi uplink on it")
			}
		}
		warning, err := e.checkWifi(rep.ReloadedRadios, failedBefore)
		if err != nil {
			return nil, err
		}
		if warning != "" {
			e.Logf("%s", warning)
			rep.Warnings = append(rep.Warnings, warning)
		}
	}
	return reloaded, nil
}

func (*OpenWrt) After(*Engine, *render.Plan, *Report) error { return nil }

// joined is one error for several, as the engine's Stop words it.
func joined(errs []string) error {
	if len(errs) == 0 {
		return nil
	}
	return errors.New(strings.Join(errs, "; "))
}

// StopWifi removes SegAP's access points and gives the radios their own settings back.
func (*OpenWrt) StopWifi(e *Engine) error {
	var errs []string
	fail := func(err error) {
		if err != nil {
			errs = append(errs, err.Error())
		}
	}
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
	return joined(errs)
}

func (*OpenWrt) StopDHCP(e *Engine) error {
	var errs []string
	fail := func(err error) {
		if err != nil {
			errs = append(errs, err.Error())
		}
	}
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
	return joined(errs)
}

func (*OpenWrt) StopFirewall(e *Engine) error {
	if names := ownSections(e.uciNow("firewall")); len(names) > 0 {
		var b strings.Builder
		for _, n := range names {
			b.WriteString("delete firewall." + n + "\n")
		}
		b.WriteString("commit firewall\n")
		if err := e.uciBatch(b.String()); err != nil {
			return err
		}
		return e.Sys.Exec("fw4", "reload")
	}
	return nil
}

// StopLast removes the files hostapd and fw4 read.
func (o *OpenWrt) StopLast(e *Engine) error {
	e.removeWifiFiles(nil)
	_ = e.Sys.Remove(render.WifiDir)
	// The access policy's client sets' files (their fw4 sections went with the others).
	if names, err := e.Sys.ListDir(render.AclDir); err == nil {
		for _, name := range names {
			_ = e.Sys.Remove(render.AclDir + "/" + name)
		}
	}
	_ = e.Sys.Remove(render.AclDir)
	o.aclFiles = nil
	return nil
}

// Ensure: a radio whose setup failed is brought up again (every 10 s).
func (*OpenWrt) Ensure(e *Engine, tick int) Verdict {
	if tick > 0 && tick%10 == 0 {
		e.EnsureWifi()
	}
	return Verdict{}
}

// Clients are the stations of SegAP's access points alone, by band (they are asked every few seconds).
func (*OpenWrt) Clients(e *Engine, p *render.Plan) map[string][]status.HostapdClient {
	out := map[string][]status.HostapdClient{}
	for _, b := range p.Bands {
		text, err := e.Sys.Query("ubus", "call", "hostapd."+b.Ifname, "get_clients")
		if err != nil {
			continue
		}
		cl, err := status.ParseGetClients([]byte(text))
		if err != nil {
			continue
		}
		out[b.Band] = cl
	}
	return out
}

// Stations asks hostapd, and iwinfo for the channels and for what an older hostapd doesn't report.
func (o *OpenWrt) Stations(e *Engine, p *render.Plan) Stations {
	st := Stations{Clients: o.Clients(e, p), Assoc: map[string]status.Assoc{}, Up: map[string]bool{}, Channel: map[string]int{}}
	needAssoc := false
	for _, b := range p.Bands {
		cl, up := st.Clients[b.Band]
		if !up {
			continue
		}
		st.Up[b.Band] = true
		for _, x := range cl {
			if x.Signal == nil || x.TxRate == nil {
				needAssoc = true
			}
		}
		if info, err := e.Sys.Query("iwinfo", b.Ifname, "info"); err == nil {
			st.Channel[b.Band] = status.ParseIwinfoChannel(info)
		}
	}
	if !needAssoc {
		return st
	}
	devs := e.presentDevs()
	for _, port := range p.Ports {
		if !devs[port.Name] {
			continue
		}
		if out, err := e.Sys.Query("iwinfo", port.Name, "assoclist"); err == nil {
			for mac, a := range status.ParseAssoclist(out) {
				st.Assoc[mac] = a
			}
		}
	}
	return st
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

// ---------------------------------------------------------------- UCI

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

// uciNow is a UCI config as it is now.
func (e *Engine) uciNow(cfg string) []*system.UCISection {
	out, err := e.Sys.Query("uci", "-q", "show", cfg)
	if err != nil {
		return nil
	}
	return system.ParseUCIShow(out)
}

// uciGet is one UCI value ("" when unset).
func (e *Engine) uciGet(key string) string {
	out, err := e.Sys.Query("uci", "-q", "get", key)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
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

// ---------------------------------------------------------------- the access policy's client sets in fw4

func aclFileText(ips []string) string {
	if len(ips) == 0 {
		return ""
	}
	return strings.Join(ips, "\n") + "\n"
}

// writeAclFiles writes the sets' files whose addresses changed.
func (o *OpenWrt) writeAclFiles(e *Engine, sets []render.AclSet, addrs map[string][]string) error {
	if o.aclFiles == nil {
		o.aclFiles = map[string]string{}
	}
	for _, s := range sets {
		text := aclFileText(addrs[s.Name])
		if old, ok := o.aclFiles[s.File]; ok && old == text {
			continue
		}
		if err := e.Sys.WriteFile(s.File, []byte(text)); err != nil {
			return err
		}
		o.aclFiles[s.File] = text
	}
	return nil
}

// removeStaleAclFiles removes the files of sets the plan no longer has.
func (o *OpenWrt) removeStaleAclFiles(e *Engine, sets []render.AclSet) {
	want := map[string]bool{}
	for _, s := range sets {
		want[s.File] = true
	}
	names, err := e.Sys.ListDir(render.AclDir)
	if err != nil {
		return
	}
	for _, name := range names {
		f := path.Join(render.AclDir, name)
		if !want[f] {
			_ = e.Sys.Remove(f)
			delete(o.aclFiles, f)
		}
	}
}

// aclNft is the nft transaction that gives the sets their addresses.
func aclNft(sets []render.AclSet, addrs map[string][]string) string {
	var b strings.Builder
	for _, s := range sets {
		b.WriteString("flush set inet fw4 " + s.Name + "\n")
		if ips := addrs[s.Name]; len(ips) > 0 {
			fmt.Fprintf(&b, "add element inet fw4 %s { %s }\n", s.Name, strings.Join(ips, ", "))
		}
	}
	return b.String()
}

// aclLive puts the addresses in fw4's sets in one transaction. A set fw4 doesn't have (it wasn't reloaded yet, or
// its reload failed) is left out: its file is read at fw4's next reload.
func (e *Engine) aclLive(sets []render.AclSet, addrs map[string][]string) error {
	if len(sets) == 0 {
		return nil
	}
	err := e.Sys.ExecInput(aclNft(sets, addrs), "nft", "-f", "-")
	if err == nil || !strings.Contains(err.Error(), "No such file") {
		return err
	}
	for _, s := range sets {
		err := e.Sys.ExecInput(aclNft([]render.AclSet{s}, addrs), "nft", "-f", "-")
		if err != nil && !strings.Contains(err.Error(), "No such file") {
			return err
		}
		if err != nil {
			e.Logf("access policy: fw4 has no set %s yet (it is filled at fw4's next reload)", s.Name)
		}
	}
	return nil
}

// ---------------------------------------------------------------- Wi-Fi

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
	if e.backend().Name() != "openwrt" || len(n.RadioOrig) == 0 || e.Paths.RadioOrderFile == "" {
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

// ---------------------------------------------------------------- hostapd and netifd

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
		tried := e.openWrt().radioTried
		for r := range tried {
			if !slices.Contains(bad, r) && !slices.Contains(w.pending, r) {
				delete(tried, r)
			}
		}
		e.retryRadios(bad, now())
	}
}

func (e *Engine) retryRadios(radios []string, now time.Time) {
	o := e.openWrt()
	sort.Strings(radios)
	for _, r := range radios {
		gap := radioRetryMin
		if t, ok := o.radioTried[r]; ok {
			if now.Sub(t.at) < t.gap {
				continue
			}
			gap = min(2*t.gap, radioRetryMax)
		}
		if o.radioTried == nil {
			o.radioTried = map[string]radioRetry{}
		}
		o.radioTried[r] = radioRetry{now, gap}
		e.Logf("the setup of %s failed: bringing it up again", r)
		if err := e.Sys.Exec("wifi", "up", r); err != nil {
			e.Logf("wifi up %s: %v", r, err)
		}
	}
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

// ---------------------------------------------------------------- DHCP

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
