package apply

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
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
// before the confirm, the previous config comes back. Except on a router it is written before the change itself, with
// a deadline of 0: a change that was cut off in the middle is undone as well.
type Pending struct {
	Token       string  `json:"token"`
	BootID      string  `json:"bootId"`
	Deadline    float64 `json:"deadline"` // seconds since boot
	PrevRunning bool    `json:"prevRunning"`
	PrevExisted bool    `json:"prevExisted"`
	// Confirmed: the user keeps the change, but the backend's guard still watches the device's connection: only its
	// verdict undoes the change now, no deadline and no reboot.
	Confirmed bool `json:"confirmed,omitempty"`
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
	opt        Options
	suspended  map[string]string // the running plan's networks that can't run at the moment, and why
	guardLeft  int               // seconds until the guard's window closes (its last verdict)
	retry      retry
	waitUntil  float64 // the start at boot waits for Options.Ready until then (0: it doesn't)
}

// Options are what differs between the devices a controller runs on. The zero value is a router.
type Options struct {
	Backend     Backend                  // nil: OpenWrt
	TsPaths     ts.Paths                 // the zero value: ts.DefaultPaths
	NoTethering bool                     // there is no GL tethering to take a board from and to give it back to
	ForeignUsb  func(netdev string) bool // a board that is the device's own internet connection: left alone
	// Retry: a start that failed is tried again (RetryFirst, doubling up to RetryMax), and so is one the guard ended.
	// Off on a router, where only a person can change what made it fail.
	Retry bool
	// Ready: the device has its internet connection. The start at boot waits for it, at most BootWait (nil: no wait).
	Ready func() bool
}

// Timings of Options.Retry and Options.Ready, in seconds.
const (
	RetryFirst    = 30
	RetryMax      = 600
	GuardRetry    = 600 // after the guard ended a start
	GuardRetryMax = 3   // so many times
	BootWait      = 30
)

// retry is when a failed start is tried again (seconds since boot; 0: not).
type retry struct {
	at     float64
	wait   float64
	guards int     // starts the guard ended, in a row
	since  float64 // when SegAP started
}

// NewController wires a controller with the router defaults.
func NewController(s system.System, p Paths, logf func(string, ...any)) *Controller {
	return NewControllerWith(s, p, Options{}, logf)
}

// NewControllerWith wires a controller for another device.
func NewControllerWith(s system.System, p Paths, o Options, logf func(string, ...any)) *Controller {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	c := &Controller{Sys: s, Paths: p, Logf: logf, firstSeen: map[string]float64{}, opt: o}
	c.Engine = NewEngine(s, p, logf)
	c.Engine.OS = o.Backend
	c.Engine.backend() // set for good: PortAppeared asks for it beside everything else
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
		return c.Engine.backend().Collect(c.Engine)
	}
	c.NewToken = func() string {
		b := make([]byte, 16)
		_, _ = rand.Read(b)
		return hex.EncodeToString(b)
	}
	c.Usb = usb.New(s, p.Usb, logf)
	c.Usb.OnLinkMode = c.saveLinkMode
	c.Usb.NoTethering, c.Usb.Foreign = o.NoTethering, o.ForeignUsb
	if o.TsPaths.RunDir == "" {
		o.TsPaths = ts.DefaultPaths()
	}
	c.Ts = ts.New(s, o.TsPaths, logf)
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
		return nil, fmt.Errorf("can't read the "+config.DeviceWord+"'s settings: %w", err)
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
	return c.prepareParsed(cfg, nil, persist)
}

func (c *Controller) prepareParsed(cfg *config.Config, platform json.RawMessage, persist bool) (*config.Config, *render.Plan, []config.Problem, error) {
	cfg.Normalize()
	if _, err := c.collect(); err != nil {
		return nil, nil, nil, err
	}
	plan := c.renderWith(cfg, platform, persist)
	probs := append(config.Validate(cfg), plan.Problems...)
	return cfg, plan, probs, nil
}

// prepareChange is prepare for a config that replaces config.json: where uplinkLan has an effect (not on a router), a
// network that was closed stays closed when the new config doesn't say, with a warning. platform: the backend's settings
// that come with it (empty: the stored ones stay).
func (c *Controller) prepareChange(data []byte, platform json.RawMessage, persist bool) (*config.Config, *render.Plan, []config.Problem, error) {
	cfg, err := config.Parse(data)
	if err != nil {
		return nil, nil, nil, err
	}
	var kept []*config.Group
	if c.Engine.backend().Name() != "openwrt" {
		if cur, err := c.Sys.ReadFile(c.Paths.ConfigFile); err == nil {
			if old, err := config.Parse(cur); err == nil {
				kept = config.KeepClosed(old, cfg)
			}
		}
	}
	cfg, plan, probs, err := c.prepareParsed(cfg, platform, persist)
	if err != nil {
		return nil, nil, nil, err
	}
	for _, g := range kept {
		plan.Warnings = append(plan.Warnings, g.Name+": the new settings don't say whether it may reach the home network: it stays closed")
	}
	return cfg, plan, probs, nil
}

// render makes cfg's plan from the facts at hand: the backend adapts them, the renderer runs, the backend completes
// the plan. Nothing else may call the renderer.
func (c *Controller) render(cfg *config.Config, persist bool) *render.Plan {
	return c.renderWith(cfg, nil, persist)
}

// renderWith is render with settings of the backend that aren't stored yet (empty: the stored ones).
func (c *Controller) renderWith(cfg *config.Config, platform json.RawMessage, persist bool) *render.Plan {
	os := c.Engine.backend()
	si := *c.si
	si.Interfaces, si.Zones = append([]render.Iface{}, si.Interfaces...), append([]render.Zone{}, si.Zones...)
	si.Radios = append([]render.Radio{}, si.Radios...)
	si.Suspended, si.Platform = nil, platform
	os.AdaptSysInfo(cfg, &si)
	si.Ts = c.Ts.Facts(withoutSuspended(cfg, si.Suspended), persist)
	c.si.Ts = si.Ts
	plan := render.Render(cfg, &si)
	os.Compile(cfg, &si, plan)
	plan.Suspended = si.Suspended
	return plan
}

// withoutSuspended is cfg with its suspended networks switched off (cfg itself when there are none).
func withoutSuspended(cfg *config.Config, suspended map[string]string) *config.Config {
	if cfg == nil || len(suspended) == 0 {
		return cfg
	}
	out := *cfg
	out.Groups = append([]*config.Group{}, cfg.Groups...)
	for i, g := range out.Groups {
		if suspended[g.ID] != "" {
			off := *g
			off.Enabled = false
			out.Groups[i] = &off
		}
	}
	return &out
}

// active is the running config as the USB and Tailscale loops see it.
func (c *Controller) active(cfg *config.Config) *config.Config {
	return withoutSuspended(cfg, c.suspended)
}

// applyPlan is the engine's apply, after noting the option order of the radios SegAP starts to manage (so stop puts
// them back as they were, byte for byte).
func (c *Controller) applyPlan(p *render.Plan, cause Cause) (*Report, error) {
	c.Engine.Cause = cause
	c.Engine.NoteRadioOrder(p)
	rep, err := c.Engine.Apply(p)
	if err == nil {
		c.logSuspended(p.Suspended)
		c.suspended = p.Suspended
	}
	return rep, err
}

func (c *Controller) logSuspended(next map[string]string) {
	for id, why := range next {
		if c.suspended[id] != why {
			c.Logf("network %s is suspended: %s", id, why)
		}
	}
	for id := range c.suspended {
		if next[id] == "" {
			c.Logf("network %s is no longer suspended", id)
		}
	}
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
		sameBoot := p.BootID == c.BootID()
		switch {
		case p.Confirmed && sameBoot:
			c.Logf("the last change is kept; its connection check goes on")
		case p.Confirmed:
			c.clearPending() // the user kept it, and the device came up again
		case !sameBoot || c.Uptime() >= p.Deadline:
			c.Logf("the last apply was not confirmed: rolling back")
			if err := c.rollbackLocked(); err != nil {
				c.Logf("rollback: %v", err)
			}
			return
		default:
			c.Logf("an apply is waiting for confirm (%.0f s left)", p.Deadline-c.Uptime())
		}
	}
	if system.Exists(c.Sys, c.Paths.StoppedMarker) {
		c.Logf("stopped (start it from " + config.DeviceUI + " or with segapd ctl start)")
		return
	}
	// With a change pending in this boot there is no wait: it may be what broke the connection, and only the backend's
	// verdict on the running change (or its deadline) undoes it.
	if c.pending == nil && c.opt.Ready != nil && !c.opt.Ready() {
		c.Logf("waiting for the internet connection before starting (at most %d s)", BootWait)
		c.waitUntil = c.Uptime() + BootWait
		return
	}
	if err := c.startLocked(CauseStart); err != nil {
		c.Logf("start: %v", err)
	}
}

// starting: SegAP is switched on, but its start waits for the connection or for its next try.
func (c *Controller) starting() bool { return c.waitUntil > 0 || c.retry.at > 0 }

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
	c.retry = retry{}
	return c.startLocked(CauseStart)
}

// startLocked starts SegAP with config.json; a failure is tried again later where Options.Retry says so.
func (c *Controller) startLocked(cause Cause) error {
	c.waitUntil, c.retry.at = 0, 0
	tried, err := c.startOnce(cause)
	if err != nil && !tried && cause == CauseRestore {
		// The change that is being undone is still on the air, and nobody would look after it.
		c.Logf("the previous config can't be started: %v; stopping", err)
		if serr := c.Engine.Stop(); serr != nil {
			c.Logf("stop: %v", serr)
		}
	}
	if err == nil {
		c.retry.wait, c.retry.since = 0, c.Uptime()
		return nil
	}
	if c.opt.Retry && !system.Exists(c.Sys, c.Paths.StoppedMarker) {
		c.retry.wait = min(max(2*c.retry.wait, RetryFirst), RetryMax)
		c.retry.at = c.Uptime() + c.retry.wait
		c.Logf("the start is tried again in %.0f s", c.retry.wait)
	}
	return err
}

// startOnce is one try. tried: it got as far as changing the device; a failure is undone then, and nothing of SegAP is left.
func (c *Controller) startOnce(cause Cause) (tried bool, err error) {
	data, err := c.loadConfigFile()
	if err != nil {
		return false, err
	}
	cfg, plan, probs, err := c.prepare(data, true)
	if err != nil {
		c.lastErr = err.Error()
		return false, err
	}
	if len(probs) > 0 {
		err = problemsError(probs)
		c.lastErr = err.Error()
		return false, err
	}
	_ = c.Sys.Remove(c.Paths.StoppedMarker)
	rep, err := c.applyPlan(plan, cause)
	if err != nil {
		// Undone: never an access point on the air without its addresses and rules (devices join and get nothing).
		c.Logf("start failed: %v; undoing it", err)
		if serr := c.Engine.Stop(); serr != nil {
			c.Logf("undo: %v", serr)
		}
		c.lastErr = err.Error()
		c.running = false
		return true, fmt.Errorf("start failed: %w", err)
	}
	c.cfg, c.running, c.lastErr = cfg, true, ""
	c.logReport("started", rep)
	return true, nil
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
	c.waitUntil, c.retry, c.suspended = 0, retry{}, nil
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
	// BaseRev is the revision (config-get's rev) the change started from: the apply is refused when config.json
	// changed since. "": not checked.
	BaseRev string `json:"baseRev,omitempty"`
	// Platform is the backend's own settings, changed and rolled back together with the config.
	Platform json.RawMessage `json:"platform,omitempty"`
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
	params.Platform = noNull(params.Platform)
	if c.pending != nil && (c.pending.Confirmed || len(params.Platform) > 0) {
		return nil, c.pendingError()
	}
	if params.BaseRev != "" {
		if cur, err := c.Sys.ReadFile(c.Paths.ConfigFile); err == nil && json.Valid(cur) && config.SHABytes(cur) != params.BaseRev {
			return nil, errConflict(cur)
		}
	}
	cfg, plan, probs, err := c.prepareChange(params.Config, params.Platform, true)
	if err != nil {
		return nil, err
	}
	if len(probs) > 0 {
		return &ApplyResult{OK: false, Problems: probs, Warnings: plan.Warnings}, nil
	}
	// What a rollback restores: the last confirmed state (an apply already waiting keeps its own).
	pend, token := c.pending, c.NewToken()
	undo := func() {}
	if pend == nil {
		pend = &Pending{PrevRunning: c.running || c.starting()}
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
		undo = func() {
			if err := c.Engine.backend().Restore(c.Engine); err != nil {
				c.Logf("restore: %v", err)
			}
			c.clearPending()
		}
		if err := c.checkpoint(*pend, token, params.Platform); err != nil {
			undo()
			return nil, err
		}
	}
	if err := c.Sys.WriteFile(c.Paths.ConfigFile, cfg.Marshal()); err != nil {
		undo()
		return nil, err
	}
	_ = c.Sys.Remove(c.Paths.StoppedMarker)
	c.waitUntil, c.retry = 0, retry{since: c.Uptime()}
	rep, err := c.applyPlan(plan, CauseApply)
	if err != nil {
		c.Logf("apply failed: %v; restoring the previous config", err)
		if rerr := c.restoreLocked(pend); rerr != nil {
			c.Logf("restore: %v", rerr)
		}
		return nil, fmt.Errorf("apply failed (the previous config is back): %w", err)
	}
	c.cfg, c.running, c.lastErr = cfg, true, ""
	c.logReport("applied", rep)
	res := &ApplyResult{OK: true, Token: token, Warnings: append(append([]string{}, plan.Warnings...), rep.Warnings...), Report: rep}
	secs := DefaultRollbackS
	if params.RollbackS != nil {
		secs = *params.RollbackS
	}
	next := *pend
	next.Token, next.BootID, next.Deadline = token, c.BootID(), c.Uptime()+float64(max(secs, 0))
	c.pending = &next
	if secs <= 0 {
		// Kept without a confirm; the backend's guard has its say all the same.
		if err := c.confirmLocked(); err != nil {
			return nil, err
		}
		return res, nil
	}
	if err := c.savePending(c.pending); err != nil {
		c.Logf("can't save the pending apply: %v", err)
	}
	return res, nil
}

// checkpoint keeps the backend's settings, notes the change p as unconfirmed, and only then writes its new settings:
// from here on a power cut or a crash brings the old ones back. (A router notes a change once it runs, as it always
// did.)
func (c *Controller) checkpoint(p Pending, token string, platform json.RawMessage) error {
	os := c.Engine.backend()
	if err := os.Checkpoint(c.Engine, nil); err != nil {
		return err
	}
	if os.Name() != "openwrt" {
		p.Token, p.BootID = token, c.BootID()
		if err := c.savePending(&p); err != nil {
			return err
		}
	}
	if len(platform) == 0 {
		return nil
	}
	return os.Checkpoint(c.Engine, platform)
}

// noNull is data, empty when it is JSON's null.
func noNull(data json.RawMessage) json.RawMessage {
	if string(data) == "null" {
		return nil
	}
	return data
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
	return c.confirmLocked()
}

// ConfirmID keeps the applied config, named by Pending's id (a page that was loaded again doesn't have the token).
func (c *Controller) ConfirmID(id string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch {
	case c.pending != nil && id == PendingID(c.pending.Token):
		return c.confirmLocked()
	case id != "" && c.rolledBack != "" && id == PendingID(c.rolledBack):
		return errors.New("too late: that change was rolled back")
	case c.pending == nil:
		return nil
	}
	return errors.New("unknown change")
}

// confirmLocked ends the rollback's deadline. While the backend's guard still watches the connection, the change
// stays pending: its verdict can undo it (see judge).
func (c *Controller) confirmLocked() error {
	if c.pending.Confirmed {
		return nil
	}
	v := c.Engine.backend().Ensure(c.Engine, 0)
	c.guardLeft = v.Left
	switch {
	case v.Do == "rollback" || v.Do == "stop":
		c.judge(v)
		return errors.New("too late: that change was undone: " + v.Reason)
	case v.Guarded:
		next := *c.pending
		next.Confirmed = true
		if err := c.savePending(&next); err != nil {
			return err // still reversible: the deadline goes on
		}
		c.pending = &next
		c.Logf("apply confirmed; still checking the connection (%d s)", v.Left)
		return nil
	}
	c.clearPending()
	c.Logf("apply confirmed")
	return nil
}

// Pending is the change that can still be undone: an id for ConfirmID (never the token; "": none), the seconds until
// it is undone by itself or, once confirmed, until the connection check ends.
func (c *Controller) Pending() (id string, secondsLeft int, confirmed bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.pendingLocked()
}

func (c *Controller) pendingLocked() (string, int, bool) {
	p := c.pending
	if p == nil {
		return "", 0, false
	}
	left := c.guardLeft
	if !p.Confirmed {
		left = int(math.Ceil(p.Deadline - c.Uptime()))
	}
	return PendingID(p.Token), max(left, 0), p.Confirmed
}

// PendingID is the name of the change with this confirm token, for whoever must not see the token itself (Pending,
// ConfirmID).
func PendingID(token string) string {
	h := sha256.Sum256([]byte("segap pending " + token))
	return hex.EncodeToString(h[:8])
}

// pendingError refuses a change while another one can still be undone.
func (c *Controller) pendingError() error {
	if _, left, confirmed := c.pendingLocked(); confirmed {
		return &RemoteError{Code: "busy", Message: fmt.Sprintf("Still checking the connection (%d s) after the last change: try again then", left)}
	}
	return errPending
}

// judge does what the backend's verdict asks.
func (c *Controller) judge(v Verdict) {
	c.guardLeft = v.Left
	switch v.Do {
	case "rerender":
		if _, err := c.collect(); err != nil {
			c.Logf("%v", err)
			return
		}
		c.reapplyLocked(v.Reason)
	case "rollback", "stop":
		if v.Do == "rollback" && c.pending != nil {
			c.Logf("%s: rolling back", v.Reason)
			if err := c.rollbackLocked(); err != nil {
				c.Logf("rollback: %v", err)
				c.lastErr = "The last change was undone: " + v.Reason + " (" + err.Error() + ")"
				return
			}
			c.lastErr = "The last change was undone: " + v.Reason
			return
		}
		// Nothing to go back to: SegAP stops and tries again later.
		c.Logf("%s: stopping", v.Reason)
		guards := c.retry.guards + 1
		_ = c.stopLocked(false, 0)
		c.lastErr = "SegAP stopped: " + v.Reason
		c.retry.guards = guards
		if c.opt.Retry && guards <= GuardRetryMax {
			c.retry.at = c.Uptime() + GuardRetry
			c.Logf("the start is tried again in %d s", GuardRetry)
		}
	default:
		if v.Guarded {
			return
		}
		if c.pending != nil && c.pending.Confirmed {
			c.clearPending()
			c.Logf("the connection holds: the change stays")
		}
		if c.retry.guards > 0 && c.Uptime()-c.retry.since > GuardRetry {
			c.retry.guards = 0
		}
	}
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
	err := c.restoreLocked(pend)
	if err == nil {
		c.Logf("rolled back to the previous config")
	}
	return err
}

// restoreLocked brings back the config and state an apply replaced, and ends the pending change. pending.json goes only
// when the files are back: cut off before that, the next start does it again.
func (c *Controller) restoreLocked(p *Pending) error {
	c.pending = nil
	if err := c.Engine.backend().Restore(c.Engine); err != nil {
		c.Logf("restore: %v", err)
	}
	if p.PrevExisted {
		data, err := c.Sys.ReadFile(c.Paths.PrevConfigFile)
		if err == nil {
			err = c.Sys.WriteFile(c.Paths.ConfigFile, data)
		}
		if err != nil {
			c.clearPending()
			return err
		}
	}
	if !p.PrevRunning {
		err := c.Engine.Stop()
		c.running, c.suspended = false, nil
		c.waitUntil, c.retry = 0, retry{}
		if werr := c.Sys.WriteFile(c.Paths.StoppedMarker, []byte("rolled back\n")); werr != nil && err == nil {
			err = werr
		}
		c.clearPending()
		return err
	}
	c.clearPending()
	if err := c.startLocked(CauseRestore); err != nil {
		// The previous config can't run any more; startLocked left the device clean.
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
	// Rev is the config's revision, for apply's baseRev.
	Rev string `json:"rev"`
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
	return &ConfigGetResult{Config: json.RawMessage(data), Applied: applied, Rev: config.SHABytes(data)}, nil
}

// ValidateResult is validate's answer.
type ValidateResult struct {
	OK       bool             `json:"ok"`
	Problems []config.Problem `json:"problems"`
	Warnings []string         `json:"warnings,omitempty"`
}

// ValidateParams are validate's input.
type ValidateParams struct {
	Config json.RawMessage `json:"config"`
	// Platform are the backend's settings the config would be applied with (ApplyParams.Platform); empty: the stored
	// ones.
	Platform json.RawMessage `json:"platform,omitempty"`
}

// Validate checks a config (and how it fits this router) without applying it.
func (c *Controller) Validate(data json.RawMessage) (*ValidateResult, error) {
	return c.ValidateChange(ValidateParams{Config: data})
}

// ValidateChange checks what Apply would be given. Nothing is written.
func (c *Controller) ValidateChange(params ValidateParams) (*ValidateResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(params.Config) == 0 {
		return nil, errors.New("validate needs {config}")
	}
	_, plan, probs, err := c.prepareChange(params.Config, noNull(params.Platform), false)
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
		FDB: map[string]string{}, BridgeUp: map[string]bool{}, Open: c.Engine.OpenBridges(),
	}
	if os := c.Engine.backend().Name(); os != "openwrt" {
		in.Platform = os
		if id, left, confirmed := c.pendingLocked(); id != "" {
			in.PendingInfo = &status.Pending{ID: id, SecondsLeft: left, Confirmed: confirmed}
		}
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
	in.Plan, in.Applied, in.Suspended = p, p.ConfigSHA, c.suspended
	sta := c.Engine.backend().Stations(c.Engine, p)
	in.APClients, in.Assoc, in.APUp, in.Channels = sta.Clients, sta.Assoc, sta.Up, sta.Channel
	in.Warnings, in.Told = sta.Warnings, sta.Told
	seen := map[string]bool{}
	for _, cl := range sta.Clients {
		for _, x := range cl {
			seen[x.MAC] = true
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
// VLAN ports and connected-time tracking (5 s); SegAP's nft table still loaded and its radios set up (10 s);
// radios switched on or off (30 s); a start that waits; what the backend's guard says.
func (c *Controller) Tick() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.tick++
	if c.pending != nil && !c.pending.Confirmed && (c.Uptime() >= c.pending.Deadline || c.pending.BootID != c.BootID()) {
		c.Logf("not confirmed within the rollback time: rolling back")
		if err := c.rollbackLocked(); err != nil {
			c.Logf("rollback: %v", err)
		}
		return
	}
	if !c.running {
		c.laterStart()
	}
	if !c.running {
		c.refreshStopped()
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
	}
	v := c.Engine.backend().Ensure(c.Engine, c.tick)
	if c.judge(v); v.Do != "" {
		return
	}
	if c.tick%30 == 0 && c.si != nil && c.Engine.backend().RefreshRadios(c.si) {
		c.reapplyLocked("a radio was switched on or off")
	}
}

// laterStart is the start that waits: at boot for the internet connection, after a failure for its next try.
func (c *Controller) laterStart() {
	// SegAP doesn't run: no guard watches a confirmed change. It stays reversible until the first new try of a start
	// that failed (after a restart of segapd); later ones are after the guard's window.
	if c.pending != nil && c.pending.Confirmed && (c.retry.at == 0 || c.retry.wait > RetryFirst) {
		c.clearPending()
	}
	now := c.Uptime()
	switch {
	case c.waitUntil > 0 && (now >= c.waitUntil || c.opt.Ready()):
	case c.retry.at > 0 && now >= c.retry.at:
	default:
		return
	}
	if err := c.startLocked(CauseStart); err != nil {
		c.Logf("start: %v", err)
	}
}

// refreshStopped keeps the facts current while SegAP is stopped, for the status and the management server. (A router is
// asked for each report instead.)
func (c *Controller) refreshStopped() {
	os := c.Engine.backend()
	if c.si == nil || os.Name() == "openwrt" {
		return
	}
	if c.tick%10 == 0 {
		os.RefreshUplinks(c.si, nil)
	}
	if c.tick%30 == 0 {
		os.RefreshRadios(c.si)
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
	if c.Engine.backend().RefreshUplinks(c.si, names) {
		c.reapplyLocked("uplink change")
	}
}

func (c *Controller) trackClients() {
	p := c.Engine.Applied()
	if p == nil {
		return
	}
	os := c.Engine.backend()
	var clients map[string][]status.HostapdClient
	if o, ok := os.(interface {
		Clients(*Engine, *render.Plan) map[string][]status.HostapdClient
	}); ok {
		clients = o.Clients(c.Engine, p)
	} else {
		clients = os.Stations(c.Engine, p).Clients
	}
	seen := map[string]bool{}
	for _, cl := range clients {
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
