package daemon

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const cfg = `{"ssid":"SegAP","channel":6,"bssid":"02:00:00:00:00:01","groups":[{"id":"g1","name":"Home","password":"password-g1",
"gateway":"192.168.10.1","prefix":24,"dhcpStart":"192.168.10.100","dhcpEnd":"192.168.10.200"}]}`

func TestSocketAPI(t *testing.T) {
	si, err := render.LoadSysInfo(filepath.Join("..", "..", "testdata", "golden", "one-group-2g", "sysinfo.json"))
	if err != nil {
		t.Fatal(err)
	}
	f := system.NewFake()
	f.SeedFromSysInfo(si)
	paths := apply.DefaultPaths()
	paths.RunDir = t.TempDir()
	paths.Socket = filepath.Join(t.TempDir(), "segapd.sock")
	log := NewLogBuf(100)
	log.Echo = false
	ctl := apply.NewController(f, paths, log.Logf)
	ctl.Collect = func() (*render.SysInfo, error) { return si, nil }
	ctl.Uptime = func() float64 { return 10 }
	ctl.BootID = func() string { return "b" }
	d := &Daemon{Ctl: ctl, Log: log, Path: paths.Socket}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error)
	go func() { done <- d.Run(ctx) }()
	defer func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	for i := 0; i < 100; i++ {
		if _, err = Call(paths.Socket, "ping", nil, time.Second); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, params string) (map[string]any, error) {
		t.Helper()
		var p json.RawMessage
		if params != "" {
			p = json.RawMessage(params)
		}
		res, err := Call(paths.Socket, method, p, 10*time.Second)
		if err != nil {
			return nil, err
		}
		var m map[string]any
		if err := json.Unmarshal(res, &m); err != nil {
			t.Fatalf("%s: %s", method, res)
		}
		return m, nil
	}
	st, err := call("status", "")
	if err != nil || st["running"] != true || st["state"] != "stopped" {
		t.Fatalf("%v %v", err, st)
	}
	v, err := call("validate", `{"config":`+cfg+`}`)
	if err != nil || v["ok"] != true {
		t.Fatalf("%v %v", err, v)
	}
	a, err := call("apply", `{"config":`+cfg+`,"rollbackS":60}`)
	if err != nil || a["ok"] != true || a["token"] == "" {
		t.Fatalf("%v %v", err, a)
	}
	st, _ = call("status", "")
	if st["state"] != "running" || st["pendingApply"] != true || len(st["groups"].([]any)) != 1 {
		t.Fatalf("%v", st)
	}
	if _, err := call("confirm", `{"token":"nope"}`); err == nil || !strings.Contains(err.Error(), "unknown token") {
		t.Fatal(err)
	}
	if c, err := call("confirm", `{"token":"`+a["token"].(string)+`"}`); err != nil || c["ok"] != true {
		t.Fatal(err)
	}
	g, err := call("config-get", "")
	if err != nil || g["applied"] != true || g["config"].(map[string]any)["ssid"] != "SegAP" {
		t.Fatalf("%v %v", err, g)
	}
	bad, err := call("apply", `{"config":{"ssid":"","groups":[]}}`)
	if err != nil || bad["ok"] != false || len(bad["problems"].([]any)) == 0 {
		t.Fatalf("%v %v", err, bad)
	}
	l, err := call("logs", `{"lines":2}`)
	if err != nil || len(l["lines"].([]any)) != 2 {
		t.Fatalf("%v %v", err, l)
	}
	if _, err := call("nope", ""); err == nil {
		t.Fatal("unknown method accepted")
	}
	if _, err := call("apply", `"x"`); err == nil {
		t.Fatal("bad params accepted")
	}
	if s, err := call("stop", ""); err != nil || s["ok"] != true || f.Files["/etc/segap/stopped"] == nil {
		t.Fatal(err)
	}
	// A second daemon refuses to start.
	if err := (&Daemon{Ctl: ctl, Log: log, Path: paths.Socket}).Run(context.Background()); err == nil {
		t.Fatal("second daemon started")
	}
	if _, err := Call(filepath.Join(t.TempDir(), "none.sock"), "status", nil, time.Second); err != ErrNotRunning {
		t.Fatal(err)
	}
}
