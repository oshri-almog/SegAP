// Package daemon is `segapd run`: the local API on a unix socket (newline-delimited JSON {method, params} ->
// {result} | {error}), the once-a-second maintenance tick, and the log buffer. Also the client side of the socket.
package daemon

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/remoteup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/upgrade"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Request is one line on the socket.
type Request struct {
	Method string          `json:"method"`
	Params json.RawMessage `json:"params,omitempty"`
}

// Response is the answer line.
type Response struct {
	Result json.RawMessage `json:"result,omitempty"`
	Error  string          `json:"error,omitempty"`
}

// LogBuf keeps the last lines of segapd's log (and copies them to stderr, which procd sends to syslog).
type LogBuf struct {
	mu    sync.Mutex
	lines []string
	max   int
	Echo  bool
}

// NewLogBuf keeps max lines.
func NewLogBuf(max int) *LogBuf { return &LogBuf{max: max, Echo: true} }

// Logf adds a line.
func (l *LogBuf) Logf(format string, a ...any) {
	line := time.Now().Format("2006-01-02 15:04:05") + " " + fmt.Sprintf(format, a...)
	l.mu.Lock()
	l.lines = append(l.lines, line)
	if len(l.lines) > l.max {
		l.lines = l.lines[len(l.lines)-l.max:]
	}
	l.mu.Unlock()
	if l.Echo {
		fmt.Fprintln(os.Stderr, line)
	}
}

// Last returns up to n lines.
func (l *LogBuf) Last(n int) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	if n <= 0 || n > len(l.lines) {
		n = len(l.lines)
	}
	return append([]string{}, l.lines[len(l.lines)-n:]...)
}

// Daemon serves the controller on the socket, and on 127.0.0.1:HTTPPort (httpd.go).
type Daemon struct {
	Ctl  *apply.Controller
	Log  *LogBuf
	Path string
	// HTTPPort is the local HTTP API's port on 127.0.0.1 (0: none); RunDir holds its token and port files.
	HTTPPort int
	RunDir   string
	// Mgmt is the management agent (P5); nil: none (the mgmt_* methods fail).
	Mgmt *mgmt.Agent
	// Release is the upgrade from a release (upgrade_release, upgrade_releases, upgrade_status).
	Release remoteup.Options
	// Extra answers a platform's own methods (ok: it did). It is asked before the release and .ipk handlers, so it can
	// also take those over.
	Extra func(method string, p json.RawMessage) (res any, ok bool, err error)
	// Alive is a sign of life for a service manager (nil: none is wanted): it runs after every maintenance tick, once a
	// second. The first tick comes after the start at boot, and a tick waits for an apply: cli.App.Alive covers those.
	Alive func()

	token string
}

// Handle runs one method. Names may use '-' or '_' (config-get = config_get, as the ubus object names it).
func (d *Daemon) Handle(req Request) (any, error) {
	p := req.Params
	switch strings.ReplaceAll(req.Method, "-", "_") {
	case "ping":
		return map[string]bool{"ok": true}, nil
	case "status":
		return d.Ctl.Status(), nil
	case "config_get":
		return d.Ctl.ConfigGet()
	case "validate":
		var in apply.ValidateParams
		if err := decode(p, &in); err != nil {
			return nil, err
		}
		return d.Ctl.ValidateChange(in)
	case "apply":
		var in apply.ApplyParams
		if err := decode(p, &in); err != nil {
			return nil, err
		}
		return d.Ctl.Apply(in)
	case "confirm":
		var in struct {
			Token string `json:"token"`
		}
		if err := decode(p, &in); err != nil {
			return nil, err
		}
		if err := d.Ctl.Confirm(in.Token); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, nil
	case "rollback":
		if err := d.Ctl.Rollback(); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, nil
	case "start":
		if err := d.Ctl.Start(); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, nil
	case "stop", "teardown":
		// stop: LuCI's Stop, kept across reboots. teardown: the service's stop (procd, package removal), which also
		// stops the router node (its login stays; it starts again with the daemon).
		err := d.Ctl.Stop(req.Method == "stop")
		if req.Method == "teardown" {
			d.Ctl.Ts.RouterShutdown()
		}
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, nil
	case "port_hotplug":
		// /etc/hotplug.d/net/30-segap through the local API: attach a VLAN port hostapd just created.
		var in struct {
			Action string `json:"action"`
			Device string `json:"device"`
		}
		if err := decode(p, &in); err != nil {
			return nil, err
		}
		if err := d.Ctl.PortHotplug(in.Action, in.Device); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, nil
	case "logs":
		var in struct {
			Lines int `json:"lines"`
		}
		if err := decode(p, &in); err != nil {
			return nil, err
		}
		if in.Lines == 0 {
			in.Lines = 200
		}
		return map[string][]string{"lines": d.Log.Last(in.Lines)}, nil
	default:
		m := strings.ReplaceAll(req.Method, "-", "_")
		if res, ok, err := d.handleUsb(m, p); ok {
			return res, err
		}
		if res, ok, err := d.handleTs(m, p); ok {
			return res, err
		}
		if res, ok, err := d.handleMgmt(m, p); ok {
			return res, err
		}
		if d.Extra != nil {
			if res, ok, err := d.Extra(m, p); ok {
				return res, err
			}
		}
		if res, ok, err := HandleRelease(d.Ctl.Sys, d.Release, m, p, false); ok {
			return res, err
		}
		if res, ok, err := HandleUpgrade(d.Ctl.Sys, upgrade.DefaultPaths(), m, p); ok {
			return res, err
		}
	}
	return nil, fmt.Errorf("unknown method %q", req.Method)
}

// handleTs runs the Tailscale methods (P3-SPEC.md "Status and API"); ok is false for any other method. The auth
// key of ts_auth_key is never logged.
func (d *Daemon) handleTs(method string, p json.RawMessage) (any, bool, error) {
	var in struct {
		ID      string `json:"id"`
		Key     string `json:"key"`
		Version string `json:"version"`
	}
	switch method {
	case "ts_info", "ts_install", "ts_login", "ts_logout", "ts_auth_key", "ts_exit_nodes", "ts_restart", "ts_gc":
	default:
		return nil, false, nil
	}
	if err := decode(p, &in); err != nil {
		return nil, true, err
	}
	c, t := d.Ctl, d.Ctl.Ts
	needID := func() error {
		if in.ID == "" {
			return fmt.Errorf("%s needs {id}", method)
		}
		return nil
	}
	switch method {
	case "ts_info":
		return c.TsInfo(), true, nil
	case "ts_install":
		res, err := okOr(c.TsInstall(in.Version))
		return res, true, err
	case "ts_gc":
		ids, err := c.TsGC()
		if err != nil {
			return nil, true, err
		}
		return map[string]any{"ok": true, "removed": ids}, true, nil
	}
	if err := needID(); err != nil {
		return nil, true, err
	}
	switch method {
	case "ts_login":
		res, err := okOr(t.Login(in.ID))
		return res, true, err
	case "ts_logout":
		res, err := okOr(t.Logout(in.ID))
		return res, true, err
	case "ts_auth_key":
		res, err := okOr(t.AuthKey(in.ID, in.Key))
		return res, true, err
	case "ts_restart":
		res, err := okOr(t.Restart(in.ID))
		return res, true, err
	case "ts_exit_nodes":
		list, err := t.ExitNodes(in.ID)
		if err != nil {
			return nil, true, err
		}
		return map[string]any{"nodes": list}, true, nil
	}
	return nil, false, nil
}

// handleMgmt runs the management agent's methods (P5); ok is false for any other method. The token the server gives
// at enrollment is never in an answer or the log.
func (d *Daemon) handleMgmt(method string, p json.RawMessage) (any, bool, error) {
	switch method {
	case "mgmt_status", "mgmt_enroll", "mgmt_connect", "mgmt_disconnect", "mgmt_remove":
	default:
		return nil, false, nil
	}
	if d.Mgmt == nil {
		return nil, true, errors.New("the management agent is not running")
	}
	switch method {
	case "mgmt_status":
		return d.Mgmt.Status(), true, nil
	case "mgmt_enroll":
		var in mgmt.EnrollParams
		if err := decode(p, &in); err != nil {
			return nil, true, err
		}
		res, err := d.Mgmt.Enroll(in)
		return res, true, err
	case "mgmt_connect", "mgmt_disconnect":
		res, err := okOr(d.Mgmt.SetEnabled(method == "mgmt_connect"))
		return res, true, err
	}
	res, err := okOr(d.Mgmt.Remove())
	return res, true, err
}

// HandleUpgrade runs upgrade {ipk} (checked, then started detached: the answer comes at once, the outcome in
// upgrade_status) and upgrade_status; ok is false for any other method. Also without the daemon.
func HandleUpgrade(s system.System, p upgrade.Paths, method string, params json.RawMessage) (any, bool, error) {
	switch method {
	case "upgrade":
		var in struct {
			IPK string `json:"ipk"`
		}
		if err := decode(params, &in); err != nil {
			return nil, true, err
		}
		pl, err := upgrade.Check(s, p, strings.TrimSpace(in.IPK))
		if err != nil {
			return nil, true, err
		}
		if err := upgrade.Start(s, p, pl); err != nil {
			return nil, true, err
		}
		return pl, true, nil
	case "upgrade_status":
		return upgrade.GetStatus(s, p), true, nil
	}
	return nil, false, nil
}

// HandleRelease runs upgrade_release {version, base?} (the upgrade from a release: checked, then fetched and started
// in the background; wait: until the fetch is over, for the CLI without the daemon), upgrade_releases (the published
// releases) and upgrade_status (the fetch and the runner); ok is false for any other method.
func HandleRelease(s system.System, o remoteup.Options, method string, params json.RawMessage, wait bool) (any, bool, error) {
	switch method {
	case "upgrade_release":
		var in struct {
			Version string `json:"version"`
			Base    string `json:"base"`
		}
		if err := decode(params, &in); err != nil {
			return nil, true, err
		}
		f, err := remoteup.Start(s, o, in.Version, in.Base)
		if err != nil {
			return nil, true, err
		}
		if wait {
			remoteup.Wait(s, o, 25*time.Minute)
			return remoteup.Status(s, o), true, nil
		}
		return f, true, nil
	case "upgrade_releases":
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		res, err := remoteup.Releases(ctx, s, o)
		return res, true, err
	case "upgrade_status":
		return remoteup.Status(s, o), true, nil
	}
	return nil, false, nil
}

// usbParams are the arguments of the USB methods (each uses some).
type usbParams struct {
	ID        string          `json:"id"`
	Serial    string          `json:"serial"`
	Mode      string          `json:"mode"`
	Link      json.RawMessage `json:"link"`
	ReachFrom []string        `json:"reachFrom"`
	What      string          `json:"what"`
	Changes   json.RawMessage `json:"changes"`
	Action    string          `json:"action"`
	Version   string          `json:"version"`
	User      string          `json:"user"`
	Pass      string          `json:"pass"`
	Password  string          `json:"password"`
	Test      bool            `json:"test"`
	On        *bool           `json:"on"`
	Seconds   int             `json:"seconds"`
	Line      string          `json:"line"`
}

var okResult = map[string]bool{"ok": true}

func okOr(err error) (any, error) {
	if err != nil {
		return nil, err
	}
	return okResult, nil
}

// handleUsb runs the USB methods (P2-SPEC.md "Local API additions"); ok is false for any other method.
func (d *Daemon) handleUsb(method string, p json.RawMessage) (any, bool, error) {
	var in usbParams
	switch method {
	case "usb_status", "usb_link_save", "usb_link_delete", "usb_direction", "usb_enable_networking", "usb_move_subnet",
		"board_get", "board_set", "board_reboot", "board_fw", "board_login", "board_password_reset", "watch",
		"usb_dhcp_event", "usb_hotplug", "usb_console":
	default:
		return nil, false, nil
	}
	if method != "usb_dhcp_event" {
		if err := decode(p, &in); err != nil {
			return nil, true, err
		}
	}
	c, u := d.Ctl, d.Ctl.Usb
	switch method {
	case "usb_status":
		return c.UsbStatus(), true, nil
	case "usb_link_save":
		res, err := c.UsbLinkSave(apply.LinkSaveParams{Link: in.Link, ReachFrom: in.ReachFrom})
		return res, true, err
	case "usb_link_delete":
		res, err := c.UsbLinkDelete(in.ID)
		return res, true, err
	case "usb_direction":
		res, err := okOr(c.UsbDirection(in.ID, in.Mode))
		return res, true, err
	case "usb_enable_networking":
		mode := in.Mode
		if mode == "" {
			mode = "RC32_ROUTER"
		}
		res, err := okOr(c.UsbEnableNetworking(in.Serial, mode))
		return res, true, err
	case "usb_move_subnet":
		res, err := okOr(c.UsbMoveSubnet(in.ID))
		return res, true, err
	case "board_get":
		res, err := u.BoardGet(in.ID, in.What)
		return res, true, err
	case "board_set":
		res, err := u.BoardSet(in.ID, in.Changes)
		return res, true, err
	case "board_reboot":
		res, err := u.BoardReboot(in.ID)
		return res, true, err
	case "board_fw":
		res, err := u.BoardFw(in.ID, in.Action, in.Version)
		return res, true, err
	case "board_login":
		serial := in.Serial
		if l := c.UsbStatusLink(in.ID); l != nil {
			serial = l.Serial
		}
		if serial == "" {
			return nil, true, errors.New("board_login needs {id} or {serial}")
		}
		res, err := okOr(u.BoardLogin(in.ID, serial, in.User, in.Pass, in.Test))
		return res, true, err
	case "board_password_reset":
		serial := in.Serial
		if l := c.UsbStatusLink(in.ID); l != nil && serial == "" {
			serial = l.Serial
		}
		res, err := okOr(c.BoardPasswordReset(serial, in.Password))
		return res, true, err
	case "watch":
		on := in.On == nil || *in.On
		u.Watch(on, in.Seconds)
		return map[string]any{"ok": true, "watching": on}, true, nil
	case "usb_dhcp_event":
		var ev usb.DhcpEvent
		if err := decode(p, &ev); err != nil {
			return nil, true, err
		}
		c.UsbDhcpEvent(ev)
		return okResult, true, nil
	case "usb_hotplug":
		c.UsbHotplug()
		return okResult, true, nil
	case "usb_console":
		res, err := u.ConsoleLine(in.Serial, in.Line)
		return res, true, err
	}
	return nil, false, nil
}

func decode(p json.RawMessage, v any) error {
	if len(p) == 0 || string(p) == "null" {
		return nil
	}
	if err := json.Unmarshal(p, v); err != nil {
		return fmt.Errorf("bad params: %w", err)
	}
	return nil
}

// Run serves until ctx ends. The controller's Init (rollback of an unconfirmed apply, start at boot) runs once
// the socket is listening.
func (d *Daemon) Run(ctx context.Context) error {
	if c, err := net.DialTimeout("unix", d.Path, time.Second); err == nil {
		c.Close()
		return errors.New("segapd is already running")
	}
	_ = os.Remove(d.Path)
	if err := os.MkdirAll(dirOf(d.Path), 0o755); err != nil {
		return err
	}
	ln, err := net.Listen("unix", d.Path)
	if err != nil {
		return err
	}
	_ = os.Chmod(d.Path, 0o600)
	defer os.Remove(d.Path)
	_ = os.MkdirAll(d.Ctl.Paths.RunDir, 0o755)
	if d.HTTPPort > 0 {
		if d.RunDir == "" {
			d.RunDir = "/var/run/segapd"
		}
		hl, err := d.startHTTP()
		if err != nil {
			// The callers fall back to running segapd: slower, not broken.
			d.Log.Logf("local API on 127.0.0.1:%d: %v", d.HTTPPort, err)
		} else {
			defer d.stopHTTP()
			go func() {
				<-ctx.Done()
				hl.Close()
			}()
			go func() {
				for {
					conn, err := hl.Accept()
					if err != nil {
						if ctx.Err() != nil {
							return
						}
						var ne net.Error
						if errors.As(err, &ne) && ne.Timeout() {
							continue
						}
						d.Log.Logf("local API: %v", err)
						time.Sleep(100 * time.Millisecond)
						continue
					}
					go d.serveHTTP(conn)
				}
			}()
		}
	}

	d.Log.Logf("segapd running")
	go func() {
		if err := system.WatchLinks(ctx, d.Ctl.PortAppeared); err != nil {
			d.Log.Logf("watching for new Wi-Fi ports: %v (each still gets its settings a little later)", err)
		}
	}()
	d.Ctl.Init()
	if d.Mgmt != nil {
		go d.Mgmt.Run(ctx)
	}

	go func() {
		t := time.NewTicker(time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				d.Ctl.Tick()
				if d.Alive != nil {
					d.Alive()
				}
			}
		}
	}()
	go func() {
		<-ctx.Done()
		ln.Close()
	}()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				d.Log.Logf("segapd exiting")
				return nil
			}
			return err
		}
		go d.serve(conn)
	}
}

func (d *Daemon) serve(conn net.Conn) {
	defer conn.Close()
	r := bufio.NewReader(conn)
	for {
		line, err := r.ReadBytes('\n')
		if len(strings.TrimSpace(string(line))) > 0 {
			var req Request
			var resp Response
			if jerr := json.Unmarshal(line, &req); jerr != nil {
				resp.Error = "bad request: " + jerr.Error()
			} else if res, herr := d.Handle(req); herr != nil {
				resp.Error = herr.Error()
			} else if data, merr := json.Marshal(res); merr != nil {
				resp.Error = merr.Error()
			} else {
				resp.Result = data
			}
			out, _ := json.Marshal(resp)
			if _, werr := conn.Write(append(out, '\n')); werr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func dirOf(p string) string {
	if i := strings.LastIndexByte(p, '/'); i > 0 {
		return p[:i]
	}
	return "."
}

// ErrNotRunning means nothing answers on the socket.
var ErrNotRunning = errors.New("segapd is not running")

// Call sends one request to the daemon.
func Call(path, method string, params json.RawMessage, timeout time.Duration) (json.RawMessage, error) {
	conn, err := net.DialTimeout("unix", path, 2*time.Second)
	if err != nil {
		return nil, ErrNotRunning
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(timeout))
	data, _ := json.Marshal(Request{Method: method, Params: params})
	if _, err := conn.Write(append(data, '\n')); err != nil {
		return nil, err
	}
	line, err := bufio.NewReader(conn).ReadBytes('\n')
	if err != nil {
		return nil, fmt.Errorf("no answer from segapd: %w", err)
	}
	var resp Response
	if err := json.Unmarshal(line, &resp); err != nil {
		return nil, err
	}
	if resp.Error != "" {
		return nil, errors.New(resp.Error)
	}
	return resp.Result, nil
}
