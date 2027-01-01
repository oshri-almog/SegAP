package apply

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// The USB links (P2): the controller runs the USB loop every 2 s, re-renders the firewall and the pinned
// networks' routes when the links change, and saves link edits. Links apply at once, without the
// apply/confirm/rollback of the Wi-Fi settings (as in the app): a board is never cut off by a rollback.

// usbPass runs the USB loop once; when the links changed, the firewall and routes follow.
func (c *Controller) usbPass() {
	var cfg *config.Config
	if c.running {
		cfg = c.cfg
	}
	res := c.Usb.Pass(c.active(cfg), c.running && cfg != nil)
	if len(res.AddLinks) > 0 {
		c.addLinksLocked(res.AddLinks)
	}
	if res.Changed && c.running {
		c.reapplyLocked("USB links changed")
	}
}

// reapplyLocked renders the running config again with the USB loop's current view and applies what differs
// (usually SegAP's nft table; fw4 only when a board's interface changed).
func (c *Controller) reapplyLocked(what string) {
	if c.si == nil || c.cfg == nil {
		return
	}
	c.si.Usb = c.Usb.Facts()
	plan := c.render(c.cfg, true)
	if len(plan.Problems) > 0 {
		c.Logf("%s: not applied: %s", what, problemsError(plan.Problems))
		return
	}
	rep, err := c.applyPlan(plan, CauseUpdate)
	if err != nil {
		c.Logf("%s: %v", what, err)
		return
	}
	c.logReport(what, rep)
}

// statusConfig is the config the status shows the links of: the running one, else the file's.
func (c *Controller) statusConfig() *config.Config {
	if c.running && c.cfg != nil {
		return c.cfg
	}
	data, err := c.Sys.ReadFile(c.Paths.ConfigFile)
	if err != nil {
		return nil
	}
	cfg, err := config.Parse(data)
	if err != nil {
		return nil
	}
	return cfg
}

// fileConfig is config.json, parsed.
func (c *Controller) fileConfig() (*config.Config, error) {
	data, err := c.loadConfigFile()
	if err != nil {
		return nil, err
	}
	return config.Parse(data)
}

// saveConfigLocked checks cfg (with this router), applies it if SegAP runs, and writes it as config.json. A
// failed apply puts the previous config back. Problems come back as such (nothing changes then).
func (c *Controller) saveConfigLocked(cfg *config.Config, what string) ([]config.Problem, []string, error) {
	cfg.Normalize()
	probs := config.Validate(cfg)
	var plan *render.Plan
	if c.running {
		if _, err := c.collect(); err != nil {
			return nil, nil, err
		}
		plan = c.render(cfg, true)
		probs = append(probs, plan.Problems...)
	}
	if len(probs) > 0 {
		return probs, nil, nil
	}
	var warnings []string
	if plan != nil {
		rep, err := c.applyPlan(plan, CauseUpdate)
		if err != nil {
			c.Logf("%s failed: %v; putting the previous config back", what, err)
			if old := c.cfg; old != nil {
				if rep2, err2 := c.applyPlan(c.render(old, true), CauseUpdate); err2 != nil {
					c.Logf("restore: %v", err2)
				} else {
					c.logReport("restored", rep2)
				}
			}
			return nil, nil, fmt.Errorf("%s failed: %w", what, err)
		}
		c.cfg = cfg
		c.logReport(what, rep)
		warnings = append(append(warnings, plan.Warnings...), rep.Warnings...)
	}
	if err := c.Sys.WriteFile(c.Paths.ConfigFile, cfg.Marshal()); err != nil {
		return nil, nil, err
	}
	if c.running {
		c.usbPass() // a new or changed link starts now
	}
	return nil, warnings, nil
}

var errPending error = &RemoteError{Code: "busy", Message: "new settings are waiting for confirmation: keep them or roll them back first"}

// LinkSaveParams are usb_link_save's input: the link (a usbLinks[] entry) and, if given, exactly the networks
// that may reach it.
type LinkSaveParams struct {
	Link      json.RawMessage `json:"link"`
	ReachFrom []string        `json:"reachFrom"`
}

// LinkSaveResult is usb_link_save's answer.
type LinkSaveResult struct {
	OK       bool             `json:"ok"`
	ID       string           `json:"id,omitempty"`
	Problems []config.Problem `json:"problems,omitempty"`
	Warnings []string         `json:"warnings,omitempty"`
	Op       string           `json:"op,omitempty"` // the board is being told (a new address in uplink mode)
}

// UsbLinkSave adds or changes a link and applies it at once. Its direction can't change here while its board is
// plugged in (usb_direction tells the board first).
func (c *Controller) UsbLinkSave(p LinkSaveParams) (*LinkSaveResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending != nil {
		return nil, c.pendingError()
	}
	if len(p.Link) == 0 {
		return nil, errors.New("usb_link_save needs {link}")
	}
	link, err := config.ParseUsbLink(p.Link)
	if err != nil {
		return nil, err
	}
	if s := config.NormalizeSerial(link.Serial); s != "" {
		link.Serial = s
	}
	cfg, err := c.fileConfig()
	if err != nil {
		return nil, err
	}
	var old *config.UsbLink
	if o := cfg.UsbLink(link.ID); o != nil {
		old = o.Clone()
	}
	plugged := c.Usb.Plugged(link.Serial)
	if old != nil && old.Mode != link.Mode && plugged {
		return nil, errors.New("the direction changes with \"Switch direction\": the board is told first")
	}
	if cfg.Group(link.ID) != nil {
		return &LinkSaveResult{Problems: []config.Problem{{Path: "usbLinks", Message: link.Label() + ": internal id " + link.ID + " is used by a network"}}}, nil
	}
	cfg.SetUsbLink(link)
	if p.ReachFrom != nil {
		cfg.SetReachFrom(link.ID, p.ReachFrom)
	}
	probs, warnings, err := c.saveConfigLocked(cfg, "USB link "+link.ID+" saved")
	if err != nil {
		return nil, err
	}
	if len(probs) > 0 {
		return &LinkSaveResult{OK: false, ID: link.ID, Problems: probs}, nil
	}
	res := &LinkSaveResult{OK: true, ID: link.ID, Warnings: warnings}
	// A router-is-the-router link's addressing is written into its board: tell it (it restarts).
	if c.running && plugged && link.Enabled && link.IsPhoneRouter() && old != nil && old.IsPhoneRouter() && config.AddressingChanged(old, link) {
		if err := c.Usb.SetUp(link.Clone()); err != nil {
			res.Warnings = append(res.Warnings, err.Error())
		} else {
			res.Op = "Setting up the board with the new addresses"
		}
	}
	return res, nil
}

// UsbLinkDelete removes a link, and every network's and link's access to it.
func (c *Controller) UsbLinkDelete(id string) (*LinkSaveResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending != nil {
		return nil, c.pendingError()
	}
	cfg, err := c.fileConfig()
	if err != nil {
		return nil, err
	}
	if !cfg.RemoveUsbLink(id) {
		return nil, fmt.Errorf("there is no USB link %q", id)
	}
	probs, warnings, err := c.saveConfigLocked(cfg, "USB link "+id+" deleted")
	if err != nil {
		return nil, err
	}
	return &LinkSaveResult{OK: len(probs) == 0, ID: id, Problems: probs, Warnings: warnings}, nil
}

// saveLinkMode is the USB loop's callback once a board confirmed a new direction: the link is saved with it.
func (c *Controller) saveLinkMode(id, mode string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	cfg, err := c.fileConfig()
	if err != nil {
		return err
	}
	l := cfg.UsbLink(id)
	if l == nil {
		return fmt.Errorf("the USB link %s no longer exists", id)
	}
	l.Mode = mode
	probs, _, err := c.saveConfigLocked(cfg, "USB link "+id+" switched to "+mode)
	if err != nil {
		return err
	}
	if len(probs) > 0 {
		return problemsError(probs)
	}
	return nil
}

func linkProblems(cfg *config.Config, l *config.UsbLink) error {
	var msgs []string
	for _, p := range config.Validate(cfg) {
		if strings.HasPrefix(p.Path, "usbLinks") || strings.Contains(p.Message, l.Label()) || strings.Contains(p.Message, l.ID) {
			msgs = append(msgs, p.Message)
		}
	}
	if len(msgs) > 0 {
		return errors.New(strings.Join(msgs, "; "))
	}
	return nil
}

// UsbDirection tells link id's board to work in mode (PHONE_ROUTER | RC32_ROUTER), then saves the link with it.
// The same mode as the link's writes it into the board again ("set up the board").
func (c *Controller) UsbDirection(id, mode string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending != nil {
		return c.pendingError()
	}
	if mode != config.ModePhoneRouter && mode != config.ModeRC32Router {
		return fmt.Errorf("mode must be %s or %s", config.ModePhoneRouter, config.ModeRC32Router)
	}
	cfg, err := c.fileConfig()
	if err != nil {
		return err
	}
	l := cfg.UsbLink(id)
	if l == nil {
		return fmt.Errorf("there is no USB link %q", id)
	}
	if !c.Usb.Plugged(l.Serial) {
		return fmt.Errorf("the board of %s isn't on USB", l.Label())
	}
	if l.Mode == mode {
		return c.Usb.SetUp(l.Clone())
	}
	target := l.Clone()
	target.Mode = mode
	cfg.SetUsbLink(target)
	if err := linkProblems(cfg, target); err != nil {
		return err
	}
	if err := c.canSave(cfg); err != nil {
		return err
	}
	return c.Usb.Direction(target)
}

// canSave tries the file the config will be saved in, before a board is told anything: on a router whose flash is
// full the board would change its direction and the link would not.
func (c *Controller) canSave(cfg *config.Config) error {
	try := c.Paths.ConfigFile + ".try"
	err := c.Sys.WriteFile(try, cfg.Marshal())
	_ = c.Sys.Remove(try)
	_ = c.Sys.Remove(try + ".tmp")
	if err != nil {
		return fmt.Errorf("the "+config.DeviceWord+" can't save its settings, so the board was left as it is: %w", err)
	}
	return nil
}

// UsbEnableNetworking turns on USB networking of a board without it (USB id 1001), in mode, and adds a link for it
// once it is back (unless it has one).
func (c *Controller) UsbEnableNetworking(serial, mode string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := config.NormalizeSerial(serial)
	if s == "" {
		return fmt.Errorf("'%s' is not a board serial number", serial)
	}
	if !c.Usb.Plugged(s) {
		return errors.New("that board isn't on USB")
	}
	cfg, err := c.fileConfig()
	if err != nil {
		return err
	}
	existing := cfg.UsbLinkBySerial(s)
	if existing == nil && len(cfg.UsbLinks) >= config.MaxUsbLinks {
		return fmt.Errorf("at most %d USB links", config.MaxUsbLinks)
	}
	if existing != nil {
		existing = existing.Clone()
	}
	return c.Usb.EnableNetworking(s, existing, cfg.SuggestUsbLink(s, "", mode, c.routerSubnets()))
}

// routerSubnets are the router's own networks (to keep a suggested link subnet apart from them).
func (c *Controller) routerSubnets() []string {
	var out []string
	if c.si != nil {
		for _, i := range c.si.Interfaces {
			out = append(out, i.Addrs...)
		}
	}
	return out
}

// addLinksLocked adds the links promised by UsbEnableNetworking whose board is back with USB networking.
func (c *Controller) addLinksLocked(links []*config.UsbLink) {
	cfg, err := c.fileConfig()
	if err != nil {
		c.Logf("usb: %v", err)
		return
	}
	added := 0
	for _, l := range links {
		if cfg.UsbLinkBySerial(l.Serial) != nil || len(cfg.UsbLinks) >= config.MaxUsbLinks {
			continue
		}
		if cfg.IDTaken(l.ID) {
			l.ID = cfg.NextUsbLinkID()
		}
		cfg.SetUsbLink(l)
		if err := linkProblems(cfg, l); err != nil {
			c.Logf("usb: the link for board %s was not added: %v", l.Serial, err)
			cfg.RemoveUsbLink(l.ID)
			continue
		}
		added++
	}
	if added == 0 {
		return
	}
	if probs, _, err := c.saveConfigLocked(cfg, "USB link added"); err != nil || len(probs) > 0 {
		c.Logf("usb: links not added: %v %v", err, probs)
	}
}

// UsbMoveSubnet moves link id's board (it is the router) to a free 192.168.K.0/24 (K in 170-249).
func (c *Controller) UsbMoveSubnet(id string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	cfg, err := c.fileConfig()
	if err != nil {
		return err
	}
	l := cfg.UsbLink(id)
	switch {
	case l == nil:
		return fmt.Errorf("there is no USB link %q", id)
	case l.IsPhoneRouter():
		return errors.New("only a board that is the router has its own subnet")
	case !c.Usb.Plugged(l.Serial):
		return fmt.Errorf("the board of %s isn't on USB", l.Label())
	}
	k, err := c.Usb.FreeOctet(id)
	if err != nil {
		return err
	}
	return c.Usb.MoveSubnet(l.Clone(), k)
}

// BoardPasswordReset sets a board's admin password over its console and keeps it as SegAP's login.
func (c *Controller) BoardPasswordReset(serial, password string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := config.NormalizeSerial(serial)
	if s == "" {
		return fmt.Errorf("'%s' is not a board serial number", serial)
	}
	key := s
	if cfg, err := c.fileConfig(); err == nil {
		if l := cfg.UsbLinkBySerial(s); l != nil {
			key = l.ID
		}
	}
	return c.Usb.ResetPassword(s, key, password)
}

// UsbDhcpEvent takes a DHCP client's event; a new or lost lease is applied at once.
func (c *Controller) UsbDhcpEvent(ev usb.DhcpEvent) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.Usb.Dhcp(ev) {
		c.usbPass()
	}
}

// UsbHotplug: something was plugged in or out (/etc/hotplug.d/usb/32-segap): a pass now, so GL's tethering is
// taken back at once.
func (c *Controller) UsbHotplug() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.usbPass()
}

// UsbStatus is usb_status.
func (c *Controller) UsbStatus() usb.Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.Usb.Status(c.statusConfig())
}

// UsbStatusLink is link id of the file's config (nil if none).
func (c *Controller) UsbStatusLink(id string) *config.UsbLink {
	if id == "" {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if cfg := c.statusConfig(); cfg != nil {
		return cfg.UsbLink(id)
	}
	return nil
}

// PortHotplug attaches a VLAN port hostapd just created to its group's bridge (the net hotplug script, through
// the local API; `segapd hotplug` does the same without the daemon). Its filter doesn't wait for the lock: an apply
// holds it until the Wi-Fi of every radio is up.
func (c *Controller) PortHotplug(action, dev string) error {
	if action != "add" || !strings.HasPrefix(dev, "segap-") || !strings.Contains(dev, "-v") {
		return nil
	}
	c.PortAppeared(dev)
	c.mu.Lock()
	defer c.mu.Unlock()
	p := c.Engine.Applied()
	if p == nil {
		return nil
	}
	for _, port := range p.Ports {
		if port.Name != dev {
			continue
		}
		if !system.Exists(c.Sys, "/sys/class/net/"+port.Bridge) {
			return nil // not set up (stopped): attached when SegAP starts
		}
		return c.Engine.attach(port)
	}
	return nil
}

// PortAppeared puts the filter on a port the kernel has just announced (system.WatchLinks); the hotplug script's call
// attaches it. What goes wrong here is tried again there, and shown then.
func (c *Controller) PortAppeared(dev string) {
	if k := c.Engine.keeper(); k != nil {
		k.PortAppeared(dev)
		return
	}
	if err := FilterNewPort(c.Sys, c.Paths.PortsFile, dev); err != nil && !errors.Is(err, system.ErrNoTc) {
		c.Logf("%s: filter: %v", dev, err)
	}
}
