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

// Daemon serves the controller on the socket.
type Daemon struct {
	Ctl  *apply.Controller
	Log  *LogBuf
	Path string
}

// Handle runs one method.
func (d *Daemon) Handle(req Request) (any, error) {
	p := req.Params
	switch req.Method {
	case "ping":
		return map[string]bool{"ok": true}, nil
	case "status":
		return d.Ctl.Status(), nil
	case "config-get":
		return d.Ctl.ConfigGet()
	case "validate":
		var in struct {
			Config json.RawMessage `json:"config"`
		}
		if err := decode(p, &in); err != nil {
			return nil, err
		}
		return d.Ctl.Validate(in.Config)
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
		// stop: LuCI's Stop, kept across reboots. teardown: the service's stop (procd, package removal).
		if err := d.Ctl.Stop(req.Method == "stop"); err != nil {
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
	}
	return nil, fmt.Errorf("unknown method %q", req.Method)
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

	d.Log.Logf("segapd running")
	d.Ctl.Init()

	go func() {
		t := time.NewTicker(time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				d.Ctl.Tick()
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
