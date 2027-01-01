package apply

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// DefaultRollbackS is how long an apply waits for confirm before it is rolled back (LuCI's apply timeout).
const DefaultRollbackS = 60

// Pending is an apply waiting for confirm. It is kept on flash: if the router reboots (or the daemon dies)
// before the confirm, the previous config comes back.
type Pending struct {
	Token       string  `json:"token"`
	BootID      string  `json:"bootId"`
	Deadline    float64 `json:"deadline"` // seconds since boot
	PrevRunning bool    `json:"prevRunning"`
	PrevExisted bool    `json:"prevExisted"`
}

// Controller owns SegAP's state: the config files, the engine, the rollback timer.
type Controller struct {
	Sys    system.System
	Paths  Paths
	Engine *Engine
	Logf   func(format string, a ...any)
	// Uptime is seconds since boot (monotonic; routers often have no clock at boot).
	Uptime func() float64
	BootID func() string
	// Collect reads the router (system.CollectSysInfo by default).
	Collect  func() (*render.SysInfo, error)
	NewToken func() string
	// Usb is the USB loop (HaLow boards); it runs every 2 s from Tick.
	Usb *usb.Manager
	// Ts runs the networks' Tailscale nodes; it runs every second from Tick.
	Ts *ts.Manager

	mu         sync.Mutex
	running    bool
	cfg        *config.Config
	si         *render.SysInfo
	lastErr    string
	pending    *Pending
	rolledBack string
	firstSeen  map[string]float64
	tick       int
}

// NewController wires a controller with the router defaults.
func NewController(s system.System, p Paths, logf func(string, ...any)) *Controller {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	c := &Controller{Sys: s, Paths: p, Logf: logf, firstSeen: map[string]float64{}}
	c.Engine = NewEngine(s, p, logf)
	c.Uptime = func() float64 {
		data, err := s.ReadFile("/proc/uptime")
		if err != nil {
			return 0
		}
		f := strings.Fields(string(data))
		if len(f) == 0 {
			return 0
		}
		v, _ := strconv.ParseFloat(f[0], 64)
		return v
	}
	c.BootID = func() string {
		data, _ := s.ReadFile("/proc/sys/kernel/random/boot_id")
		return strings.TrimSpace(string(data))
	}
	c.Collect = func() (*render.SysInfo, error) {
		return system.CollectSysInfo(s, LoadRadioOrig(s, p.RadioOrigFile))
	}
	c.NewToken = func() string {
		b := make([]byte, 16)
		_, _ = rand.Read(b)
		return hex.EncodeToString(b)
	}
	c.Usb = usb.New(s, p.Usb, logf)
	c.Usb.OnLinkMode = c.saveLinkMode
	c.Ts = ts.New(s, ts.DefaultPaths(), logf)
	c.Ts.FileStorage = func() string {
		data, err := s.ReadFile(p.ConfigFile)
		if err != nil {
			return ""
		}
		cfg, err := config.Parse(data)
		if err != nil {
			return ""
		}
		return cfg.TailscaleStorage()
	}
	return c
}

// ---------------------------------------------------------------- config files

// loadConfigFile reads config.json, creating the default config (and staying stopped) when there is none.
func (c *Controller) loadConfigFile() ([]byte, error) {
	data, err := c.Sys.ReadFile(c.Paths.ConfigFile)
	if err == nil {
		return data, nil
	}
	if !system.IsNotExist(err) {
		return nil, err
	}
	data = config.Default().Marshal()
	if err := c.Sys.WriteFile(c.Paths.ConfigFile, data); err != nil {
		return nil, err
	}
	// A config nobody has applied yet doesn't start at boot.
	if err := c.Sys.WriteFile(c.Paths.StoppedMarker, []byte("default config\n")); err != nil {
		return nil, err
	}
	c.Logf("created the default config %s", c.Paths.ConfigFile)
	return data, nil
}

func (c *Controller) loadPending() *Pending {
	data, err := c.Sys.ReadFile(c.Paths.PendingFile)
	if err != nil {
		return nil
	}
	var p Pending
	if json.Unmarshal(data, &p) != nil || p.Token == "" {
		return nil
	}
	return &p
}

func (c *Controller) savePending(p *Pending) error {
	data, _ := json.Marshal(p)
	return c.Sys.WriteFile(c.Paths.PendingFile, data)
}

func (c *Controller) clearPending() {
	c.pending = nil
	_ = c.Sys.Remove(c.Paths.PendingFile)
}

func (c *Controller) collect() (*render.SysInfo, error) {
	si, err := c.Collect()
	if err != nil {
		return nil, fmt.Errorf("can't read the router's settings: %w", err)
	}
	si.Usb = c.Usb.Facts()
	c.si = si
	c.Engine.SetLeaseFile(si.Dnsmasq.LeaseFile)
	return si, nil
}

// prepare parses, normalizes, validates and renders a config. persist: the Tailscale nodes it adds get their
// slots for good (an apply; a validate only looks).
func (c *Controller) prepare(data []byte, persist bool) (*config.Config, *render.Plan, []config.Problem, error) {
	cfg, err := config.Parse(data)
	if err != nil {
		return nil, nil, nil, err
	}
	cfg.Normalize()
	si, err := c.collect()
	if err != nil {
		return nil, nil, nil, err
	}
	si.Ts = c.Ts.Facts(cfg, persist)
	plan := render.Render(cfg, si)
	probs := append(config.Validate(cfg), plan.Problems...)
	return cfg, plan, probs, nil
}

// applyPlan is the engine's apply, after noting the option order of the radios SegAP starts to manage (so stop puts
// them back as they were, byte for byte).
func (c *Controller) applyPlan(p *render.Plan) (*Report, error) {
	c.Engine.NoteRadioOrder(p)
	return c.Engine.Apply(p)
}

// ---------------------------------------------------------------- lifecycle

// Init runs when the daemon starts: an apply left unconfirmed by a reboot (or past its deadline) is rolled back;
// otherwise SegAP starts unless it was stopped by the user (or never applied).
func (c *Controller) Init() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, err := c.loadConfigFile(); err != nil {
		c.Logf("config: %v", err)
	}
	// What a previous segapd left of the USB links (a crash): the first pass sets them up again. Stopped: GL's
	// tethering is given back as well.
	_ = usb.Cleanup(c.Sys, c.Paths.Usb, system.Exists(c.Sys, c.Paths.StoppedMarker), c.Logf)
	// The Tailscale nodes of a previous segapd keep running and are taken over by the first pass, unless SegAP is
	// stopped.
	if system.Exists(c.Sys, c.Paths.StoppedMarker) {
		_ = ts.Cleanup(c.Sys, c.Ts.Paths, c.Logf)
	}
	if p := c.loadPending(); p != nil {
		c.pending = p
		if p.BootID != c.BootID() || c.Uptime() >= p.Deadline {
			c.Logf("the last apply was not confirmed: rolling back")
			if err := c.rollbackLocked(); err != nil {
				c.Logf("rollback: %v", err)
			}
			return
		}
		c.Logf("an apply is waiting for confirm (%.0f s left)", p.Deadline-c.Uptime())
	}
	if system.Exists(c.Sys, c.Paths.StoppedMarker) {
		c.Logf("stopped (start it from LuCI or with segapd ctl start)")
		return
	}
	if err := c.startLocked(); err != nil {
		c.Logf("start: %v", err)
	}
}

func problemsError(probs []config.Problem) error {
	var msgs []string
	for _, p := range probs {
		msgs = append(msgs, p.Message)
	}
	return errors.New("the config has problems: " + strings.Join(msgs, "; "))
}

// Start applies config.json.
func (c *Controller) Start() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.startLocked()
}

func (c *Controller) startLocked() error {
	data, err := c.loadConfigFile()
	if err != nil {
		return err
	}
	cfg, plan, probs, err := c.prepare(data, true)
	if err != nil {
		c.lastErr = err.Error()
		return err
	}
	if len(probs) > 0 {
		err := problemsError(probs)
		c.lastErr = err.Error()
		return err
	}
	_ = c.Sys.Remove(c.Paths.StoppedMarker)
	rep, err := c.applyPlan(plan)
	if err != nil {
		// Undone: never an access point on the air without its addresses and rules (devices join and get nothing).
		c.Logf("start failed: %v; undoing it", err)
		if serr := c.Engine.Stop(); serr != nil {
			c.Logf("undo: %v", serr)
		}
		c.lastErr = err.Error()
		c.running = false
		return fmt.Errorf("start failed: %w", err)
	}
	c.cfg, c.running, c.lastErr = cfg, true, ""
	c.logReport("started", rep)
	return nil
}

func (c *Controller) logReport(what string, rep *Report) {
	if rep == nil || !rep.Changed {
		c.Logf("%s (nothing to change)", what)
		return
	}
	var parts []string
	if len(rep.ReloadedRadios) > 0 {
		parts = append(parts, "reloaded "+strings.Join(rep.ReloadedRadios, ", "))
	}
	if rep.FirewallReloaded {
		parts = append(parts, "firewall reloaded")
	}
	if rep.DnsmasqRestarted {
		parts = append(parts, "dnsmasq restarted")
	}
	if len(parts) == 0 {
		parts = append(parts, "bridges, rules or routes updated")
	}
	c.Logf("%s: %s", what, strings.Join(parts, ", "))
}

// Stop removes everything SegAP set up. persist: stay stopped across reboots (LuCI's Stop); the service's own
// stop (procd, package removal) doesn't persist.
func (c *Controller) Stop(persist bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.stopLocked(persist, 0)
}

// HandBackDelay: a remote stop gives GL's tethering back this long after it (the USB pass does it), so its answer
// goes out before GL's Tailscale, which carries the management connection, restarts.
const HandBackDelay = 2 * time.Second

// stopLocked: GL's tethering is given back last (after handBack when it is > 0), after the Wi-Fi and firewall
// reloads, so nothing of SegAP's touches the network after the tethering comes up (its ifup restarts GL's
// Tailscale once).
func (c *Controller) stopLocked(persist bool, handBack time.Duration) error {
	c.clearPending()
	terr := c.Ts.Stop()
	uerr := c.Usb.StopLinks()
	err := c.Engine.Stop()
	if herr := c.Usb.HandBack(handBack); uerr == nil {
		uerr = herr
	}
	if err == nil {
		err = uerr
	}
	if err == nil {
		err = terr
	}
	c.running = false
	if persist {
		if werr := c.Sys.WriteFile(c.Paths.StoppedMarker, []byte("stopped\n")); werr != nil && err == nil {
			err = werr
		}
	}
	if err != nil {
		c.lastErr = err.Error()
		c.Logf("%v", err)
	} else {
		c.lastErr = ""
		c.Logf("stopped")
	}
	return err
}

// ---------------------------------------------------------------- apply / confirm / rollback

// ApplyParams are apply's input.
type ApplyParams struct {
	Config    json.RawMessage `json:"config"`
	RollbackS *int            `json:"rollbackS,omitempty"`
}

// ApplyResult is apply's answer.
type ApplyResult struct {
	OK       bool             `json:"ok"`
	Token    string           `json:"token,omitempty"`
	Problems []config.Problem `json:"problems,omitempty"`
	Warnings []string         `json:"warnings,omitempty"`
	Report   *Report          `json:"report,omitempty"`
}

// Apply saves the config (the current one becomes config.prev.json), applies it and arms the rollback: unless
// Confirm(token) comes within rollbackS seconds, the previous config comes back.
func (c *Controller) Apply(params ApplyParams) (*ApplyResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.applyLocked(params)
}

func (c *Controller) applyLocked(params ApplyParams) (*ApplyResult, error) {
	if len(params.Config) == 0 {
		return nil, errors.New("apply needs {config}")
	}
	cfg, plan, probs, err := c.prepare(params.Config, true)
	if err != nil {
		return nil, err
	}
	if len(probs) > 0 {
		return &ApplyResult{OK: false, Problems: probs, Warnings: plan.Warnings}, nil
	}
	// What a rollback restores: the last confirmed state (an apply already waiting keeps its own).
	pend := c.pending
	if pend == nil {
		pend = &Pending{PrevRunning: c.running}
		prev, err := c.Sys.ReadFile(c.Paths.ConfigFile)
		pend.PrevExisted = err == nil
		if pend.PrevExisted {
			err = c.Sys.WriteFile(c.Paths.PrevConfigFile, prev)
		} else {
			err = c.Sys.Remove(c.Paths.PrevConfigFile)
		}
		if err != nil {
			return nil, err
		}
	}
	if err := c.Sys.WriteFile(c.Paths.ConfigFile, cfg.Marshal()); err != nil {
		return nil, err
	}
	_ = c.Sys.Remove(c.Paths.StoppedMarker)
	rep, err := c.applyPlan(plan)
	if err != nil {
		c.Logf("apply failed: %v; restoring the previous config", err)
		c.clearPending()
		if rerr := c.restoreLocked(pend); rerr != nil {
			c.Logf("restore: %v", rerr)
		}
		return nil, fmt.Errorf("apply failed (the previous config is back): %w", err)
	}
	c.cfg, c.running, c.lastErr = cfg, true, ""
	c.logReport("applied", rep)
	res := &ApplyResult{OK: true, Token: c.NewToken(), Warnings: append(append([]string{}, plan.Warnings...), rep.Warnings...), Report: rep}
	secs := DefaultRollbackS
	if params.RollbackS != nil {
		secs = *params.RollbackS
	}
	if secs > 0 {
		next := *pend
		next.Token, next.BootID, next.Deadline = res.Token, c.BootID(), c.Uptime()+float64(secs)
		c.pending = &next
		if err := c.savePending(c.pending); err != nil {
			c.Logf("can't save the pending apply: %v", err)
		}
	} else {
		c.clearPending()
	}
	return res, nil
}

// Confirm keeps the applied config.
func (c *Controller) Confirm(token string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending == nil {
		if token != "" && token == c.rolledBack {
			return errors.New("too late: that change was rolled back")
		}
		return nil
	}
	if token != c.pending.Token {
		return errors.New("unknown token")
	}
	c.clearPending()
	c.Logf("apply confirmed")
	return nil
}

// Rollback restores the previous config now.
func (c *Controller) Rollback() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.rollbackLocked()
}

func (c *Controller) rollbackLocked() error {
	pend := c.pending
	if pend == nil {
		if _, err := c.Sys.ReadFile(c.Paths.PrevConfigFile); err != nil {
			return errors.New("there is no previous config")
		}
		pend = &Pending{PrevExisted: true, PrevRunning: true}
	}
	c.rolledBack = pend.Token
	c.clearPending()
	err := c.restoreLocked(pend)
	if err == nil {
		c.Logf("rolled back to the previous config")
	}
	return err
}

// restoreLocked brings back the config and state an apply replaced.
func (c *Controller) restoreLocked(p *Pending) error {
	if p.PrevExisted {
		data, err := c.Sys.ReadFile(c.Paths.PrevConfigFile)
		if err != nil {
			return err
		}
		if err := c.Sys.WriteFile(c.Paths.ConfigFile, data); err != nil {
			return err
		}
	}
	if !p.PrevRunning {
		err := c.Engine.Stop()
		c.running = false
		if werr := c.Sys.WriteFile(c.Paths.StoppedMarker, []byte("rolled back\n")); werr != nil && err == nil {
			err = werr
		}
		return err
	}
	if err := c.startLocked(); err != nil {
		// The previous config can't run any more; startLocked left the router clean.
		c.running = false
		return fmt.Errorf("the previous config doesn't start: %w", err)
	}
	return nil
}

// ---------------------------------------------------------------- read-only methods

// ConfigGetResult is config-get's answer.
type ConfigGetResult struct {
	Config  json.RawMessage `json:"config"`
	Applied bool            `json:"applied"`
}

// ConfigGet returns config.json and whether it is the one running.
func (c *Controller) ConfigGet() (*ConfigGetResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return ConfigGetLocal(c)
}

// ConfigGetLocal is config-get without the daemon's lock (also used when the daemon isn't running).
func ConfigGetLocal(c *Controller) (*ConfigGetResult, error) {
	data, err := c.loadConfigFile()
	if err != nil {
		return nil, err
	}
	if !json.Valid(data) {
		return nil, fmt.Errorf("%s is not valid JSON", c.Paths.ConfigFile)
	}
	applied := false
	if p := c.Engine.Applied(); c.running && p != nil {
		applied = p.ConfigSHA == config.SHABytes(data)
	}
	return &ConfigGetResult{Config: json.RawMessage(data), Applied: applied}, nil
}

// ValidateResult is validate's answer.
type ValidateResult struct {
	OK       bool             `json:"ok"`
	Problems []config.Problem `json:"problems"`
	Warnings []string         `json:"warnings,omitempty"`
}

// Validate checks a config (and how it fits this router) without applying it.
func (c *Controller) Validate(data json.RawMessage) (*ValidateResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(data) == 0 {
		return nil, errors.New("validate needs {config}")
	}
	_, plan, probs, err := c.prepare(data, false)
	if err != nil {
		return nil, err
	}
	if probs == nil {
		probs = []config.Problem{}
	}
	return &ValidateResult{OK: len(probs) == 0, Problems: probs, Warnings: plan.Warnings}, nil
}

// Status gathers the status.
func (c *Controller) Status() status.Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	p := c.Engine.Applied()
	in := status.Inputs{
		Running: true, Error: c.lastErr, Pending: c.pending != nil, SysInfo: c.si,
		APClients: map[string][]status.HostapdClient{}, Assoc: map[string]status.Assoc{}, FDB: map[string]string{},
		BridgeUp: map[string]bool{}, APUp: map[string]bool{}, Channels: map[string]int{}, Open: c.Engine.OpenBridges(),
	}
	switch {
	case c.running:
		in.State = "running"
	case c.lastErr != "":
		in.State = "error"
	default:
		in.State = "stopped"
	}
	scfg := c.statusConfig()
	us := c.Usb.Status(scfg)
	in.Usb = &us
	in.Ts = c.Ts.Nodes(scfg)
	info := c.Ts.Info(scfg, false)
	in.Tailscale = &info
	in.Acl = c.aclStatus(scfg, p)
	if !c.running || p == nil {
		return status.Build(in)
	}
	in.Plan, in.Applied = p, p.ConfigSHA
	needAssoc := false
	seen := map[string]bool{}
	for _, b := range p.Bands {
		out, err := c.Sys.Query("ubus", "call", "hostapd."+b.Ifname, "get_clients")
		if err != nil {
			continue
		}
		cl, err := status.ParseGetClients([]byte(out))
		if err != nil {
			continue
		}
		in.APUp[b.Band] = true
		in.APClients[b.Band] = cl
		for _, x := range cl {
			seen[x.MAC] = true
			if x.Signal == nil || x.TxRate == nil {
				needAssoc = true
			}
		}
		if info, err := c.Sys.Query("iwinfo", b.Ifname, "info"); err == nil {
			in.Channels[b.Band] = status.ParseIwinfoChannel(info)
		}
	}
	devs := map[string]bool{}
	if list, err := c.Sys.ListDir("/sys/class/net"); err == nil {
		for _, d := range list {
			devs[d] = true
		}
	}
	if needAssoc {
		for _, port := range p.Ports {
			if !devs[port.Name] {
				continue
			}
			if out, err := c.Sys.Query("iwinfo", port.Name, "assoclist"); err == nil {
				for mac, a := range status.ParseAssoclist(out) {
					in.Assoc[mac] = a
				}
			}
		}
	}
	if data, err := c.Sys.ReadFile(c.Engine.leaseFile); err == nil {
		in.Leases = system.ParseLeases(string(data))
	}
	for _, br := range p.Bridges {
		if data, err := c.Sys.ReadFile("/sys/class/net/" + br.Name + "/flags"); err == nil {
			v, _ := strconv.ParseInt(strings.TrimPrefix(strings.TrimSpace(string(data)), "0x"), 16, 64)
			in.BridgeUp[br.Name] = v&1 == 1
		}
		if data, err := c.Sys.ReadFile("/sys/class/net/" + br.Name + "/brforward"); err == nil {
			for _, f := range status.ParseBrforward(data) {
				if !f.Local {
					in.FDB[f.MAC] = br.Name
				}
			}
		}
	}
	now := c.Uptime()
	c.trackSeen(seen, now)
	in.FirstSeen = func(mac string) int64 { return int64(now - c.firstSeen[mac]) }
	return status.Build(in)
}

func (c *Controller) trackSeen(seen map[string]bool, now float64) {
	for mac := range seen {
		if _, ok := c.firstSeen[mac]; !ok {
			c.firstSeen[mac] = now
		}
	}
	for mac := range c.firstSeen {
		if !seen[mac] {
			delete(c.firstSeen, mac)
		}
	}
}

// ---------------------------------------------------------------- periodic work

// Tick runs once a second: the rollback deadline; leases into the anti-spoof sets (2 s); pinned uplinks, missed
// VLAN ports and connected-time tracking (5 s); SegAP's nft table still loaded and its radios set up (10 s); radios switched on or off (30 s).
func (c *Controller) Tick() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.tick++
	if c.pending != nil && (c.Uptime() >= c.pending.Deadline || c.pending.BootID != c.BootID()) {
		c.Logf("not confirmed within the rollback time: rolling back")
		if err := c.rollbackLocked(); err != nil {
			c.Logf("rollback: %v", err)
		}
		return
	}
	if c.tick%2 == 0 {
		c.usbPass()
	}
	// The router node (the management connection's Tailscale, P5b) first: at boot it starts before the networks'.
	c.Ts.RouterPass(func() string {
		if cfg := c.statusConfig(); cfg != nil {
			return cfg.TailscaleStorage()
		}
		return ""
	})
	c.tsPass()
	if !c.running || c.cfg == nil {
		return
	}
	if c.tick%2 == 0 {
		if err := c.Engine.SyncLeases(false); err != nil {
			c.Logf("anti-spoof sets: %v", err)
		}
	}
	if c.tick%5 == 0 {
		c.refreshUplinks()
		c.Engine.EnsurePorts()
		c.trackClients()
	}
	if c.tick%10 == 0 {
		c.Engine.EnsureNft()
		c.Engine.EnsureWifi()
	}
	if c.tick%30 == 0 && c.si != nil && system.RefreshRadios(c.Sys, c.si) {
		c.reapplyLocked("a radio was switched on or off")
	}
}

// refreshUplinks follows the pinned groups' uplinks (gateway changes, up/down) and updates their tables.
func (c *Controller) refreshUplinks() {
	if c.si == nil {
		return
	}
	var names []string
	for _, g := range c.cfg.Groups {
		u := g.UplinkName()
		if g.Enabled && u != "auto" && !strings.HasPrefix(u, "usb:") && !contains(names, u) {
			names = append(names, u)
		}
	}
	if len(names) == 0 || !system.RefreshUplinks(c.Sys, c.si, names) {
		return
	}
	c.reapplyLocked("uplink change")
}

func (c *Controller) trackClients() {
	p := c.Engine.Applied()
	if p == nil {
		return
	}
	seen := map[string]bool{}
	for _, b := range p.Bands {
		out, err := c.Sys.Query("ubus", "call", "hostapd."+b.Ifname, "get_clients")
		if err != nil {
			continue
		}
		cl, _ := status.ParseGetClients([]byte(out))
		for _, x := range cl {
			seen[x.MAC] = true
		}
	}
	c.trackSeen(seen, c.Uptime())
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// Running reports whether SegAP is set up.
func (c *Controller) Running() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.running
}

// PendingToken is the token of the apply waiting for confirm ("" if none).
func (c *Controller) PendingToken() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending == nil {
		return ""
	}
	return c.pending.Token
}
