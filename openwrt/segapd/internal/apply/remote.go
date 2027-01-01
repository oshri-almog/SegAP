package apply

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// Changes from the management server (P5, through the agent): config.put, profile.select and network.enable save
// config.json as LuCI's Save & Apply does. While SegAP runs, the new config is applied at once with the rollback
// armed: the agent confirms it once the server is still reachable after the change (see mgmt.Agent), else the
// router restores the previous config by itself. While SegAP is stopped, the config is only saved (checked against
// this router), as the app saves a config while its hotspot is off.

// RemoteError is a refusal with the agent protocol's error code (invalid, conflict, busy, failed) and its details.
type RemoteError struct {
	Code    string
	Message string
	Details any
}

func (e *RemoteError) Error() string { return e.Message }

// RemoteResult is the config a change left.
type RemoteResult struct {
	Config json.RawMessage // config.json as saved
	Rev    string          // its revision (SHA-256 of the file)
	// Applied: what runs matches it (always true while SegAP is stopped: nothing on the air differs).
	Applied bool
	// Token is the apply waiting for its confirmation ("" when nothing waits).
	Token string
}

func (c *Controller) errBusyPending() error {
	if c.pending != nil && c.pending.Confirmed {
		return c.pendingError()
	}
	return &RemoteError{Code: "busy", Message: "New settings are waiting for their confirmation on the " + config.DeviceWord + " (" + config.DeviceUI + "'s Save & Apply): keep them or roll them back first"}
}

// errConflict: the change was made from another revision than cur, which comes along.
func errConflict(cur []byte) error {
	return &RemoteError{Code: "conflict", Message: "The config on the " + config.DeviceWord + " changed since that revision",
		Details: map[string]any{"config": json.RawMessage(cur), "rev": config.SHABytes(cur)}}
}

func invalid(head string, problems []string) error {
	return &RemoteError{Code: "invalid", Message: head + ":\n" + strings.Join(problems, "\n"), Details: problems}
}

func problemMessages(probs []config.Problem) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, p := range probs {
		if !seen[p.Message] {
			seen[p.Message] = true
			out = append(out, p.Message)
		}
	}
	return out
}

// ConfigRev is config.json's revision: the SHA-256 of the file as segapd wrote it ("" when there is none yet).
func (c *Controller) ConfigRev() string {
	data, err := c.Sys.ReadFile(c.Paths.ConfigFile)
	if err != nil {
		return ""
	}
	return config.SHABytes(data)
}

// RemoteConfig is config.get: config.json (created with the defaults when there is none) and its revision.
func (c *Controller) RemoteConfig() (json.RawMessage, string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	data, err := c.loadConfigFile()
	if err != nil {
		return nil, "", err
	}
	if !json.Valid(data) {
		return nil, "", fmt.Errorf("%s is not valid JSON", c.Paths.ConfigFile)
	}
	return json.RawMessage(data), config.SHABytes(data), nil
}

// RemotePut is config.put: data replaces config.json if it still is revision baseRev.
func (c *Controller) RemotePut(data json.RawMessage, baseRev string, rollbackS int) (*RemoteResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending != nil {
		return nil, c.errBusyPending()
	}
	cur, err := c.loadConfigFile()
	if err != nil {
		return nil, err
	}
	// A config.json that is empty or damaged (a power cut while it was written) is no revision anyone could build on:
	// the server's configuration replaces it.
	if rev := config.SHABytes(cur); baseRev != rev && json.Valid(cur) {
		return nil, errConflict(cur)
	}
	cand, err := config.Parse(data)
	if err != nil {
		p := "The config can't be read: " + err.Error()
		return nil, &RemoteError{Code: "invalid", Message: p, Details: []string{p}}
	}
	return c.remoteSaveLocked(cur, cand, rollbackS)
}

// RemoteChange changes the saved config (profile.select, network.enable): change returns the new config and
// whether it differs; its error is the refusal's message.
func (c *Controller) RemoteChange(change func(*config.Config) (*config.Config, bool, error), rollbackS int) (*RemoteResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending != nil {
		return nil, c.errBusyPending()
	}
	cur, err := c.loadConfigFile()
	if err != nil {
		return nil, err
	}
	cfg, err := config.Parse(cur)
	if err != nil {
		return nil, err
	}
	next, changed, err := change(cfg)
	if err != nil {
		return nil, &RemoteError{Code: "invalid", Message: err.Error(), Details: []string{err.Error()}}
	}
	if !changed {
		return &RemoteResult{Config: cur, Rev: config.SHABytes(cur), Applied: c.appliedLocked(cur)}, nil
	}
	return c.remoteSaveLocked(cur, next, rollbackS)
}

// directionChanges: which side of a USB link is the router changes only through usb_direction, which switches the
// board over its console first (the app refuses it from the server too).
func directionChanges(cur, cand *config.Config) []string {
	var out []string
	for _, l := range cand.UsbLinks {
		if o := cur.UsbLink(l.ID); o != nil && o.Mode != l.Mode {
			out = append(out, l.Label()+": change the direction on the "+config.DeviceWord+" ("+config.DeviceUI+", HaLow (USB), Switch direction): the board is switched first")
		}
	}
	return out
}

func (c *Controller) remoteSaveLocked(cur []byte, cand *config.Config, rollbackS int) (*RemoteResult, error) {
	if old, err := config.Parse(cur); err == nil {
		if probs := directionChanges(old, cand); len(probs) > 0 {
			return nil, invalid("The "+config.DeviceWord+" refuses this config", probs)
		}
	}
	data := cand.Marshal()
	res := &RemoteResult{}
	// A start that waits for its next try counts as running: it would take the new config without a way back.
	if c.running || c.starting() {
		ar, err := c.applyLocked(ApplyParams{Config: data, RollbackS: &rollbackS})
		if err != nil {
			return nil, &RemoteError{Code: "failed", Message: err.Error()}
		}
		if !ar.OK {
			return nil, invalid("The "+config.DeviceWord+" refuses this config", problemMessages(ar.Problems))
		}
		res.Token = ar.Token
	} else {
		cfg, _, probs, err := c.prepareChange(data, nil, false)
		if err != nil {
			return nil, &RemoteError{Code: "failed", Message: err.Error()}
		}
		if len(probs) > 0 {
			return nil, invalid("The "+config.DeviceWord+" refuses this config", problemMessages(probs))
		}
		if err := c.Sys.WriteFile(c.Paths.ConfigFile, cfg.Marshal()); err != nil {
			return nil, &RemoteError{Code: "failed", Message: err.Error()}
		}
		c.Logf("config saved from the management server (SegAP is stopped: not applied)")
	}
	saved, err := c.Sys.ReadFile(c.Paths.ConfigFile)
	if err != nil {
		return nil, err
	}
	res.Config, res.Rev, res.Applied = saved, config.SHABytes(saved), c.appliedLocked(saved)
	return res, nil
}

func (c *Controller) appliedLocked(data []byte) bool {
	if !c.running {
		return true
	}
	p := c.Engine.Applied()
	return p != nil && p.ConfigSHA == config.SHABytes(data)
}

// RemoteStart is hotspot.start: SegAP starts with config.json, or a running SegAP applies it (what changed).
func (c *Controller) RemoteStart() (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending != nil {
		return "", c.errBusyPending()
	}
	data, err := c.loadConfigFile()
	if err != nil {
		return "", err
	}
	_, _, probs, err := c.prepare(data, false)
	if err != nil {
		return "", &RemoteError{Code: "failed", Message: err.Error()}
	}
	if len(probs) > 0 {
		return "", invalid("Fix before starting", problemMessages(probs))
	}
	if err := c.startLocked(CauseStart); err != nil {
		return "", &RemoteError{Code: "failed", Message: err.Error(), Details: map[string]string{"state": "FAILED"}}
	}
	return "RUNNING", nil
}

// RemoteStop is hotspot.stop: SegAP stops (and stays stopped across reboots, as LuCI's Stop).
func (c *Controller) RemoteStop() (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending != nil {
		return "", c.errBusyPending()
	}
	if err := c.stopLocked(true, HandBackDelay); err != nil {
		return "", &RemoteError{Code: "failed", Message: err.Error(), Details: map[string]string{"state": "FAILED"}}
	}
	return "STOPPED", nil
}

// EngineState is SegAP's state in the protocol's words (RUNNING, STOPPED, FAILED) and the error, if any.
func (c *Controller) EngineState() (string, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch {
	case c.running:
		return "RUNNING", ""
	case c.lastErr != "":
		return "FAILED", c.lastErr
	}
	return "STOPPED", ""
}

// CurrentConfig is the config SegAP runs, else the file's (nil when there is none).
func (c *Controller) CurrentConfig() *config.Config { return c.tsConfig() }

// Radios are the router's radios as last read (read now when nothing was read yet).
func (c *Controller) Radios() []render.Radio {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.si == nil {
		if _, err := c.collect(); err != nil {
			return nil
		}
	}
	return append([]render.Radio{}, c.si.Radios...)
}

// Interfaces are the device's network interfaces as last read (read now when nothing was read yet). Except on a router,
// Tick keeps them current, also while SegAP is stopped.
func (c *Controller) Interfaces() []render.Iface {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.si == nil {
		if _, err := c.collect(); err != nil {
			return nil
		}
	}
	return append([]render.Iface{}, c.si.Interfaces...)
}
