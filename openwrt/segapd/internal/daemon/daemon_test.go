package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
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

func TestUsbMethods(t *testing.T) {
	si, err := render.LoadSysInfo(filepath.Join("..", "..", "testdata", "golden", "one-group-2g", "sysinfo.json"))
	if err != nil {
		t.Fatal(err)
	}
	f := system.NewFake()
	f.SeedFromSysInfo(si)
	log := NewLogBuf(100)
	log.Echo = false
	ctl := apply.NewController(f, apply.DefaultPaths(), log.Logf)
	ctl.Collect = func() (*render.SysInfo, error) { return si, nil }
	d := &Daemon{Ctl: ctl, Log: log}
	handle := func(method, params string) (string, error) {
		res, err := d.Handle(Request{Method: method, Params: json.RawMessage(params)})
		data, _ := json.Marshal(res)
		return string(data), err
	}
	if out, err := handle("usb-status", ""); err != nil || !strings.Contains(out, `"links":[]`) || !strings.Contains(out, `"boards":[]`) {
		t.Fatalf("%s %v", out, err)
	}
	if out, err := handle("watch", `{"on":true,"seconds":30}`); err != nil || out != `{"ok":true,"watching":true}` {
		t.Fatalf("%s %v", out, err)
	}
	// The link editor's save: SegAP is stopped, so it is only saved.
	link := `{"link":{"id":"u1","name":"Board","serial":"2A84859D0F1E","mode":"RC32_ROUTER","gateway":"10.48.1.1","prefix":24,"peerIp":"10.48.1.2"}}`
	if out, err := handle("usb_link_save", link); err != nil || !strings.Contains(out, `"ok":true`) {
		t.Fatalf("%s %v", out, err)
	}
	if out, err := handle("usb_status", ""); err != nil || !strings.Contains(out, `"id":"u1"`) || !strings.Contains(out, `"state":"stopped"`) {
		t.Fatalf("%s %v", out, err)
	}
	for method, params := range map[string]string{
		"usb_direction":         `{"id":"u1","mode":"PHONE_ROUTER"}`, // the board isn't on USB
		"usb_enable_networking": `{"serial":"2A84859D0F1E"}`,
		"board_get":             `{"id":"u1","what":"status"}`, // SegAP is stopped
		"board_set":             `{"id":"u1","changes":{"usb":{"mode":"wan"}}}`,
		"board_fw":              `{"id":"u1","action":"install","version":"1.8.2"}`,
		"board_login":           `{"id":"u1","user":"admin","pass":"x","test":true}`,
		"board_password_reset":  `{"serial":"nope","password":"abcd"}`,
		"usb_move_subnet":       `{"id":"u9"}`,
	} {
		if _, err := handle(method, params); err == nil {
			t.Errorf("%s: no error", method)
		}
	}
	if out, err := handle("usb_link_delete", `{"id":"u1"}`); err != nil || !strings.Contains(out, `"ok":true`) {
		t.Fatalf("%s %v", out, err)
	}
	if _, err := handle("usb_nothing", ""); err == nil {
		t.Fatal("unknown method")
	}
}

func TestLocalHTTPAPI(t *testing.T) {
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
	free, _ := net.Listen("tcp4", "127.0.0.1:0")
	port := free.Addr().(*net.TCPAddr).Port
	free.Close()
	runDir := filepath.Join(t.TempDir(), "segapd")
	d := &Daemon{Ctl: ctl, Log: log, Path: paths.Socket, HTTPPort: port, RunDir: runDir}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error)
	go func() { done <- d.Run(ctx) }()
	tokenFile := filepath.Join(runDir, "token")
	var token []byte
	for i := 0; i < 100; i++ {
		if token, err = os.ReadFile(tokenFile); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	tok := strings.TrimSpace(string(token))
	if fi, _ := os.Stat(tokenFile); len(tok) != 32 || fi.Mode().Perm() != 0o600 {
		t.Fatalf("token %q %v", tok, fi.Mode())
	}
	if p, _ := os.ReadFile(filepath.Join(runDir, "port")); strings.TrimSpace(string(p)) != fmt.Sprint(port) {
		t.Fatalf("port file %q", p)
	}
	// raw sends one request and returns the status code and body.
	raw := func(req string) (int, string) {
		t.Helper()
		c, err := net.Dial("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		c.Write([]byte(req))
		data, _ := io.ReadAll(c)
		head, body, _ := strings.Cut(string(data), "\r\n\r\n")
		var code int
		fmt.Sscanf(head, "HTTP/1.1 %d", &code)
		return code, body
	}
	post := func(path, headers, body string) (int, string) {
		return raw(fmt.Sprintf("POST %s HTTP/1.1\r\nHost: 127.0.0.1\r\n%sContent-Length: %d\r\n\r\n%s", path, headers, len(body), body))
	}
	// The token in the body (what uclient-fetch sends), or in the header.
	if code, body := post("/ctl/status", "", `{"token":"`+tok+`","params":null}`); code != 200 || !strings.HasPrefix(body, `{"result":{"running":true`) {
		t.Fatalf("%d %s", code, body)
	}
	if code, body := post("/ctl/logs", "X-Segapd-Token: "+tok+"\r\n", `{"lines":3}`); code != 200 || !strings.Contains(body, `"lines":[`) {
		t.Fatalf("%d %s", code, body)
	}
	// A chunked body (libuclient sends POST data that way).
	chunked := `{"token":"` + tok + `","params":{"id":"u9","what":"status"}}`
	code, body := raw(fmt.Sprintf("POST /ctl/board_get HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n%x\r\n%s\r\n0\r\n\r\n", len(chunked), chunked))
	if code != 200 || !strings.Contains(body, `"error":"there is no USB link`) {
		t.Fatalf("a method's error comes back as such: %d %s", code, body)
	}
	if code, body := post("/ctl/port_hotplug", "", `{"token":"`+tok+`","params":{"action":"add","device":"segap-2g-v1"}}`); code != 200 || body != `{"result":{"ok":true}}` {
		t.Fatalf("%d %s", code, body)
	}
	// Refused without running anything.
	for name, c := range map[string]struct {
		code int
		req  string
	}{
		"no token":    {403, "POST /ctl/status HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}"},
		"wrong token": {403, "POST /ctl/status HTTP/1.1\r\nContent-Length: 31\r\n\r\n{\"token\":\"0123456789abcdef0123\"}"},
		"empty":       {403, "POST /ctl/status HTTP/1.1\r\n\r\n"},
		"other path":  {404, "POST /status HTTP/1.1\r\nX-Segapd-Token: " + tok + "\r\n\r\n"},
		"bad method":  {404, "POST /ctl/Status;rm HTTP/1.1\r\nX-Segapd-Token: " + tok + "\r\n\r\n"},
		"put":         {405, "PUT /ctl/status HTTP/1.1\r\nX-Segapd-Token: " + tok + "\r\n\r\n"},
		"bad params":  {400, "POST /ctl/apply HTTP/1.1\r\nX-Segapd-Token: " + tok + "\r\nContent-Length: 3\r\n\r\n{x}"},
		"garbage":     {400, "hello\r\n\r\n"},
		"too large":   {413, "POST /ctl/apply HTTP/1.1\r\nContent-Length: 99999999\r\n\r\n"},
	} {
		if code, body := raw(c.req); code != c.code {
			t.Errorf("%s: %d %s", name, code, body)
		}
	}
	if strings.Contains(strings.Join(log.Last(1000), "\n"), "apply") {
		t.Fatal("a refused request ran apply")
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(tokenFile); err == nil {
		t.Fatal("token file left after exit")
	}
	// Port 0: no local HTTP API at all.
	if (&Daemon{}).HTTPPort != 0 {
		t.Fatal("default")
	}
}

func TestTailscaleMethods(t *testing.T) {
	f := system.NewFake()
	paths := apply.DefaultPaths()
	log := NewLogBuf(100)
	log.Echo = false
	ctl := apply.NewController(f, paths, log.Logf)
	d := &Daemon{Ctl: ctl, Log: log}
	f.Files["/etc/segap/config.json"] = []byte(cfg)
	res, err := d.Handle(Request{Method: "ts_info"})
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(res)
	if !strings.Contains(string(data), `"pinned":"1.106.6"`) || !strings.Contains(string(data), `"nodeMB":36`) {
		t.Fatalf("ts_info: %s", data)
	}
	for _, c := range []struct{ method, params, err string }{
		{"ts_login", `{}`, "needs {id}"},
		{"ts_exit_nodes", `{"id":"g1"}`, "no Tailscale node running"},
		{"ts_auth_key", `{"id":"g1","key":"hello"}`, "not a Tailscale auth key"},
		{"ts-restart", `{"id":"g1"}`, "no Tailscale node running"},
		{"ts_install", `{"version":"1.2"}`, "not a Tailscale version"},
		{"ts_install", `{}`, "no SegAP storage"},
	} {
		_, err := d.Handle(Request{Method: c.method, Params: json.RawMessage(c.params)})
		if err == nil || !strings.Contains(err.Error(), c.err) {
			t.Errorf("%s %s: %v", c.method, c.params, err)
		}
	}
	res, err = d.Handle(Request{Method: "ts_gc"})
	if data, _ := json.Marshal(res); err != nil || string(data) != `{"ok":true,"removed":[]}` {
		t.Fatalf("ts_gc: %s %v", data, err)
	}
	// The auth key never reaches the log.
	_, _ = d.Handle(Request{Method: "ts_auth_key", Params: json.RawMessage(`{"id":"g1","key":"tskey-auth-secret123456"}`)})
	for _, l := range log.Last(100) {
		if strings.Contains(l, "secret123456") {
			t.Fatalf("logged: %s", l)
		}
	}
}

func TestMgmtMethods(t *testing.T) {
	f := system.NewFake()
	d := &Daemon{Log: NewLogBuf(10)}
	if _, err := d.Handle(Request{Method: "mgmt_status"}); err == nil {
		t.Fatal("no agent, no error")
	}
	const token = "TOKEN-never-shown-abcdefghijklmnop"
	f.Files["/etc/segap/mgmt.json"] = []byte(`{"serverUrl":"https://segap.tail1234.ts.net","deviceId":"dev-1","token":"` + token + `","enabled":true}`)
	d.Mgmt = &mgmt.Agent{Sys: f, Paths: mgmt.Paths{Settings: "/etc/segap/mgmt.json", Seq: "/etc/segap/mgmt-seq"}}
	res, err := d.Handle(Request{Method: "mgmt-status"})
	data, _ := json.Marshal(res)
	if err != nil || !strings.Contains(string(data), `"enrolled":true`) || !strings.Contains(string(data), `"deviceId":"dev-1"`) || strings.Contains(string(data), token) {
		t.Fatalf("%v %s", err, data)
	}
	if _, err := d.Handle(Request{Method: "mgmt_disconnect"}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(f.Files["/etc/segap/mgmt.json"]), `"enabled": false`) {
		t.Fatalf("%s", f.Files["/etc/segap/mgmt.json"])
	}
	if _, err := d.Handle(Request{Method: "mgmt_enroll", Params: json.RawMessage(`{"serverUrl":"","code":"x"}`)}); err == nil ||
		!strings.Contains(err.Error(), "server's address") {
		t.Fatal(err)
	}
	if _, err := d.Handle(Request{Method: "mgmt_remove"}); err != nil || f.Files["/etc/segap/mgmt.json"] != nil {
		t.Fatal(err)
	}
	res, _ = d.Handle(Request{Method: "mgmt_status"})
	if v := res.(mgmt.StatusView); v.Enrolled || v.Phase != mgmt.PhaseOff {
		t.Fatalf("%+v", v)
	}
	if _, err := d.Handle(Request{Method: "mgmt_connect"}); err == nil {
		t.Fatal("connect without an enrollment")
	}
}

// The local API never listens with Multipath TCP: GL's GL-AXT1800 kernel breaks plain TCP clients of an MPTCP
// listener, and fastcall.sh (BusyBox nc, uclient-fetch) is plain TCP.
func TestLocalAPIIsPlainTCP(t *testing.T) {
	lc := localListen()
	if lc.MultipathTCP() {
		t.Fatal("the local API would listen with Multipath TCP")
	}
}
