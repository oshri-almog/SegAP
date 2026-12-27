package mgmt

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

const (
	testToken = "TOKEN-q8Zx3vLm5Nc1Rt7Yb2Kp9Wd4Hs6Jf0Gu1Ae"
	testKey   = "tskey-auth-kSECRETKEY123-abcdefghijklmnopqrstuvwxyz"
)

// ---------------------------------------------------------------- a fake router

type fakeHost struct {
	mu        sync.Mutex
	cfg       []byte
	running   bool
	token     int
	confirmed []string
	watches   []int
	logins    map[string][2]string
	httpCalls []string
	relay     []usb.RelayBoard
	tsCalls   []string
	pingDelay time.Duration
	serials   []string
	engine    string
	pairs     []usb.PairPlan
	// status answers a call to that host with this HTTP status (default 200).
	status map[string]int
}

func newFakeHost() *fakeHost {
	return &fakeHost{cfg: []byte(`{"ssid":"SegAP","groups":[{"id":"g1","name":"Home","enabled":true},{"id":"g2","name":"Guest","enabled":true}],` +
		`"profiles":[{"id":"p1","name":"Default"},{"id":"p2","name":"Event"}],"activeProfile":"p1","location":{"lat":32.1,"lon":34.8}}`),
		running: true, logins: map[string][2]string{}, engine: "RUNNING"}
}

func (h *fakeHost) Device() Device {
	return Device{Name: "GL-MT1300", Model: "GL.iNet GL-MT1300", OS: "OpenWrt 22.03.4 r20123 / GL 4.3.31", Arch: "mipsel_24kc"}
}

func (h *fakeHost) ConfigRev() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return config.SHABytes(h.cfg)
}

func (h *fakeHost) Config() (json.RawMessage, string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return json.RawMessage(h.cfg), config.SHABytes(h.cfg), nil
}

func (h *fakeHost) save(data []byte) (*apply.RemoteResult, error) {
	if strings.Contains(string(data), "BAD") {
		return nil, &apply.RemoteError{Code: "invalid", Message: "The router refuses this config:\nHome: bad", Details: []string{"Home: bad"}}
	}
	h.cfg = data
	r := &apply.RemoteResult{Config: data, Rev: config.SHABytes(data), Applied: true}
	if h.running {
		h.token++
		r.Token = fmt.Sprintf("tok%d", h.token)
	}
	return r, nil
}

func (h *fakeHost) PutConfig(cfg json.RawMessage, baseRev string) (*apply.RemoteResult, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if rev := config.SHABytes(h.cfg); rev != baseRev {
		return nil, &apply.RemoteError{Code: "conflict", Message: "changed", Details: map[string]any{"config": json.RawMessage(h.cfg), "rev": rev}}
	}
	return h.save(cfg)
}

func (h *fakeHost) SelectProfile(id string) (*apply.RemoteResult, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c, _ := config.Parse(h.cfg)
	next, err := c.SelectProfile(id)
	if err != nil {
		return nil, &apply.RemoteError{Code: "invalid", Message: err.Error(), Details: []string{err.Error()}}
	}
	return h.save(next.Marshal())
}

func (h *fakeHost) SetNetworkEnabled(id string, on bool) (*apply.RemoteResult, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c, _ := config.Parse(h.cfg)
	if _, err := c.SetGroupEnabled(id, on); err != nil {
		return nil, &apply.RemoteError{Code: "invalid", Message: err.Error(), Details: []string{err.Error()}}
	}
	return h.save(c.Marshal())
}

// locked runs f with the host's lock held (the test reads what the agent's goroutines wrote).
func (h *fakeHost) locked(f func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	f()
}

func (h *fakeHost) parsed() *config.Config {
	h.mu.Lock()
	defer h.mu.Unlock()
	c, _ := config.Parse(h.cfg)
	return c
}

func (h *fakeHost) Confirm(token string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.confirmed = append(h.confirmed, token)
	return nil
}

func (h *fakeHost) Start() (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.running, h.engine = true, "RUNNING"
	return "RUNNING", nil
}

func (h *fakeHost) Stop() (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.running, h.engine = false, "STOPPED"
	return "STOPPED", nil
}

func (h *fakeHost) EngineState() (string, string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.engine, ""
}

func (h *fakeHost) Snapshot(watch bool) TelBody {
	cfg := h.parsed()
	return BuildTel(TelInputs{ConfigRev: h.ConfigRev(), Config: cfg, UptimeS: 100, MemMB: 120, FlashKB: 2400})
}

func (h *fakeHost) Watch(seconds int) {
	h.mu.Lock()
	h.watches = append(h.watches, seconds)
	h.mu.Unlock()
}

func (h *fakeHost) AppLog(lines int) []string {
	return []string{"line 1", "line 2", "line 3"}[3-min(lines, 3):]
}

func (h *fakeHost) SystemLog(kind string, lines int) (string, error) {
	if kind == "radio" {
		return "hostapd: segap-2g: STA aa:bb associated", nil
	}
	return "", errors.New("logread: not found")
}

func (h *fakeHost) Ping(target string, count, timeoutS int) (string, error) {
	h.mu.Lock()
	d := h.pingDelay
	h.mu.Unlock()
	time.Sleep(d)
	return fmt.Sprintf("PING %s (%s): 56 data bytes\n64 bytes from %s: seq=0 ttl=57 time=12.345 ms\n\n--- %s ping statistics ---\n"+
		"%d packets transmitted, %d packets received, 25%% packet loss\nround-trip min/avg/max = 10.100/12.300/14.500 ms\n",
		target, target, target, target, count, count-1), nil
}

func (h *fakeHost) RelayBoards() []usb.RelayBoard { return h.relay }

func (h *fakeHost) BoardLogin(serial string) (string, string) { return "admin", "board-pass" }

func (h *fakeHost) SetBoardLogin(serial, user, pass string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.logins[serial] = [2]string{user, pass}
	return nil
}

func (h *fakeHost) HTTP(method, host string, port int, path string, headers [][2]string, body []byte, timeout time.Duration) (*usb.Head, []byte, error) {
	h.mu.Lock()
	h.httpCalls = append(h.httpCalls, fmt.Sprintf("%s %s:%d%s %v %s", method, host, port, path, headers, body))
	h.mu.Unlock()
	if path == "/api/bin" {
		return &usb.Head{Code: 200, Header: map[string]string{"content-type": "application/octet-stream"}}, []byte{0, 1, 2}, nil
	}
	code := 200
	h.mu.Lock()
	if c, ok := h.status[host]; ok {
		code = c
	}
	h.mu.Unlock()
	// A 1.9 unit signs its answers (usb.ReadHead gives the names in lower case).
	return &usb.Head{Code: code, Header: map[string]string{"content-type": "application/json", "x-hlr-rsig": strings.Repeat("e", 64),
		"x-hlr-next": "112233445566778899aabbcc", "server": "HaLowRouter"}}, []byte(`{"ok":true}`), nil
}

func (h *fakeHost) PairBoard(serial string, plan usb.PairPlan) (*usb.PairOutcome, error) {
	h.mu.Lock()
	h.pairs = append(h.pairs, plan)
	h.mu.Unlock()
	if serial == "0E5EA100DDC4" {
		return nil, &usb.PairError{Code: "busy", Message: "wait until the board has finished: setting up the board"}
	}
	pass := "Gen3ratedPassw0rd"
	return &usb.PairOutcome{Serial: serial, Fw: "1.9.0", Board: "rc32", Mgmt: true,
		Pair:   json.RawMessage(`{"ok":true,"pub":"` + strings.Repeat("a", 64) + `","kid":"1cef34fc577dad9f","fm":"` + serial + `","proof":"` + strings.Repeat("b", 64) + `"}`),
		Config: usb.PairConfig{Keys: []string{"sys.auto_update", "sys.admin_pass"}, Applied: true, Reboot: true},
		Login:  &usb.PairLogin{User: "admin", Pass: pass}}, nil
}

func (h *fakeHost) TsAuthKey(group, key, hostname string, until time.Time) (string, error) {
	h.mu.Lock()
	h.tsCalls = append(h.tsCalls, strings.TrimSpace("authkey "+group+" "+hostname))
	h.mu.Unlock()
	switch group {
	case "g1":
		return "Running", nil
	case "g2":
		return "", &ts.LoginError{Code: "failed", Message: ts.Redact("Tailscale refused the login: invalid key "+key, key)}
	}
	return "", &OpError{Code: CodeInvalid, Message: "This router has no network " + group}
}

func (h *fakeHost) TsLogout(group string, until time.Time) (string, error) {
	h.mu.Lock()
	h.tsCalls = append(h.tsCalls, "logout "+group)
	h.mu.Unlock()
	return "nAbC123CNTRL", nil
}

func (h *fakeHost) BoardSerials() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string{}, h.serials...)
}

func (h *fakeHost) LinkOfSerial(serial string) string {
	if serial == "0E5EA100DD60" {
		return "u1"
	}
	return ""
}

// ---------------------------------------------------------------- a fake management server

type fakeServer struct {
	srv     *httptest.Server
	conns   chan *Conn
	mu      sync.Mutex
	enrolls []string
	refuse  bool
}

func newFakeServer(t *testing.T, withTLS bool) *fakeServer {
	fs := &fakeServer{conns: make(chan *Conn, 4)}
	mux := http.NewServeMux()
	mux.HandleFunc("/agent/v1/enroll", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		fs.mu.Lock()
		fs.enrolls = append(fs.enrolls, string(body))
		fs.mu.Unlock()
		if !strings.Contains(string(body), "K7Q2-M9XD-4H") {
			w.WriteHeader(403)
			_, _ = w.Write([]byte(`{"error":"forbidden","message":"bad code"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"deviceId":"dev-1","token":"` + testToken + `","serverName":"SegAP management"}`))
	})
	mux.HandleFunc("/agent/v1/ws", func(w http.ResponseWriter, r *http.Request) {
		fs.mu.Lock()
		refuse := fs.refuse
		fs.mu.Unlock()
		if refuse || r.Header.Get("Authorization") != "Bearer "+testToken {
			w.WriteHeader(401)
			return
		}
		if c := upgrade(w, r); c != nil {
			fs.conns <- c
		}
	})
	if withTLS {
		fs.srv = httptest.NewTLSServer(mux)
	} else {
		fs.srv = httptest.NewServer(mux)
	}
	t.Cleanup(fs.srv.Close)
	return fs
}

func (fs *fakeServer) next(t *testing.T) *Conn {
	t.Helper()
	select {
	case c := <-fs.conns:
		c.ReadTimeout = 10 * time.Second
		return c
	case <-time.After(10 * time.Second):
		t.Fatal("the agent did not connect")
	}
	return nil
}

type msg map[string]any

// read returns the next message of type typ (others are kept in seen).
func read(t *testing.T, c *Conn, typ string, seen *[]msg) msg {
	t.Helper()
	for {
		_, data, err := c.ReadMessage()
		if err != nil {
			t.Fatalf("waiting for %s: %v", typ, err)
		}
		var m msg
		if err := json.Unmarshal(data, &m); err != nil {
			t.Fatalf("not JSON: %s", data)
		}
		if seen != nil {
			*seen = append(*seen, m)
		}
		if m["t"] == typ {
			return m
		}
	}
}

var reqN int

// call sends a req and returns its res (other messages go to seen).
func call(t *testing.T, c *Conn, op string, args any, timeoutMs int, seen *[]msg) msg {
	t.Helper()
	reqN++
	id := fmt.Sprintf("r-%d", reqN)
	data, _ := json.Marshal(map[string]any{"t": "req", "id": id, "op": op, "args": args, "timeoutMs": timeoutMs})
	if err := c.WriteText(data); err != nil {
		t.Fatal(err)
	}
	for {
		m := read(t, c, "res", seen)
		if m["id"] == id {
			return m
		}
	}
}

func errCode(m msg) string {
	if e, ok := m["error"].(map[string]any); ok {
		return fmt.Sprint(e["code"])
	}
	return ""
}

// logCapture collects every log line (to check that no secret is ever logged).
type logCapture struct {
	mu    sync.Mutex
	lines []string
}

func (l *logCapture) logf(format string, a ...any) {
	l.mu.Lock()
	l.lines = append(l.lines, fmt.Sprintf(format, a...))
	l.mu.Unlock()
}

func (l *logCapture) text() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Join(l.lines, "\n")
}

func newAgent(h Host, logs *logCapture, d *Dialer) (*Agent, *system.Fake) {
	f := system.NewFake()
	return &Agent{Host: h, Sys: system.Logged{System: f, Logf: logs.logf}, Logf: logs.logf, Version: "0.4.0-1", Dialer: d,
		Paths: Paths{Settings: "/etc/segap/mgmt.json", Seq: "/etc/segap/mgmt-seq"}, Random: func() float64 { return 0 }}, f
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for i := 0; i < 500; i++ {
		if ok() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// ---------------------------------------------------------------- tests

func TestEnrollErrors(t *testing.T) {
	fs := newFakeServer(t, false)
	logs := &logCapture{}
	a, _ := newAgent(newFakeHost(), logs, &Dialer{Timeout: 5 * time.Second})
	if _, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "WRONG-CODE"}); err == nil || !strings.Contains(err.Error(), "doesn't accept this code") {
		t.Fatal(err)
	}
	if _, err := a.Enroll(EnrollParams{ServerURL: "", Code: "K7Q2-M9XD-4H"}); err == nil || !strings.Contains(err.Error(), "server's address") {
		t.Fatal(err)
	}
	if _, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "x"}); err == nil || !strings.Contains(err.Error(), "enrollment code") {
		t.Fatal(err)
	}
	if _, err := a.Enroll(EnrollParams{ServerURL: "http://127.0.0.1:1", Code: "K7Q2-M9XD-4H"}); err == nil || !strings.Contains(err.Error(), "Can't reach") {
		t.Fatal(err)
	}
	if st := a.Status(); st.Enrolled || st.Phase != PhaseOff {
		t.Fatalf("%+v", st)
	}
}

func TestAgentOverTLSWithALink(t *testing.T) {
	fs := newFakeServer(t, true)
	roots := fs.srv.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs
	logs := &logCapture{}
	h := newFakeHost()
	a, _ := newAgent(h, logs, &Dialer{Timeout: 5 * time.Second, TLS: &tls.Config{RootCAs: roots}})
	link := "segap://mgmt/enroll?u=" + strings.Replace(fs.srv.URL, "https://", "https%3A%2F%2F", 1) + "&c=K7Q2-M9XD-4H"
	res, err := a.Enroll(EnrollParams{Link: link})
	if err != nil || res.DeviceID != "dev-1" || res.ServerURL != fs.srv.URL {
		t.Fatal(res, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.Run(ctx)
	c := fs.next(t)
	if m := read(t, c, "hello", nil); m["configRev"] != h.ConfigRev() {
		t.Fatalf("%v", m)
	}
	cancel()
	// Unknown CA: refused with the TLS problem in the status.
	a2, _ := newAgent(h, logs, &Dialer{Timeout: 5 * time.Second, TLS: &tls.Config{}})
	if _, err := a2.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "K7Q2-M9XD-4H"}); err == nil || !strings.Contains(err.Error(), "secure connection") {
		t.Fatalf("%v", err)
	}
}

func TestAgentSession(t *testing.T) {
	fs := newFakeServer(t, false)
	logs := &logCapture{}
	h := newFakeHost()
	h.relay = []usb.RelayBoard{{LinkID: "u1", Serial: "0E5EA100DD60", Up: true, Peer: "192.168.4.1", OwnIP: "192.168.4.2",
		Subnet: "192.168.4.0/24", Remotes: []string{"192.168.150.0/24", "10.42.0.0/16"}}}
	a, f := newAgent(h, logs, &Dialer{Timeout: 5 * time.Second})
	res, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL + "/", Code: " K7Q2-M9XD-4H "})
	if err != nil || res.DeviceID != "dev-1" || res.ServerName != "SegAP management" {
		t.Fatal(res, err)
	}
	var enroll struct {
		Device map[string]any `json:"device"`
	}
	fs.mu.Lock()
	_ = json.Unmarshal([]byte(fs.enrolls[0]), &enroll)
	fs.mu.Unlock()
	if enroll.Device["platform"] != "openwrt" || enroll.Device["appCode"] != 0.0 || enroll.Device["model"] != "GL.iNet GL-MT1300" ||
		enroll.Device["os"] == nil || enroll.Device["arch"] != "mipsel_24kc" || enroll.Device["android"] != nil {
		t.Fatalf("enroll device %v", enroll.Device)
	}
	if !strings.Contains(string(f.Files["/etc/segap/mgmt.json"]), testToken) {
		t.Fatal("token not saved")
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.Run(ctx)
	c := fs.next(t)
	hello := read(t, c, "hello", nil)
	if dev := hello["device"].(map[string]any); dev["platform"] != "openwrt" || dev["os"] == nil || dev["arch"] != "mipsel_24kc" {
		t.Fatalf("hello %v", hello)
	}
	if st := a.Status(); st.Phase != PhaseConnecting {
		t.Fatalf("before welcome: %+v", st)
	}
	_ = c.WriteText([]byte(`{"t":"welcome","deviceId":"dev-1","name":"Depot router","time":1,"telemetry":{"intervalS":3600,"watchIntervalS":1,"location":false}}`))
	tel := read(t, c, "tel", nil)
	phone := tel["phone"].(map[string]any)
	if tel["seq"] != 1.0 || phone["battery"] != nil || tel["ts"] == nil || tel["router"] == nil {
		t.Fatalf("tel %v", tel)
	}
	if loc := phone["location"].(map[string]any); loc["source"] != "fixed" || loc["lat"] != 32.1 {
		t.Fatalf("location %v", loc)
	}
	waitFor(t, "connected", func() bool { return a.Status().Phase == PhaseConnected })
	if st := a.Status(); st.DeviceName != "Depot router" || !st.Enabled || st.ServerName != "SegAP management" {
		t.Fatalf("%+v", st)
	}

	var seen []msg
	// config.get
	r := call(t, c, "config.get", map[string]any{}, 5000, &seen)
	data := r["data"].(map[string]any)
	if r["ok"] != true || data["rev"] != h.ConfigRev() || data["config"].(map[string]any)["ssid"] != "SegAP" {
		t.Fatalf("config.get %v", r)
	}
	rev := data["rev"].(string)

	// config.put: conflict, invalid (problem strings), then saved, applied and confirmed after the server's pong.
	r = call(t, c, "config.put", map[string]any{"config": map[string]any{"ssid": "x"}, "baseRev": "old"}, 5000, &seen)
	if errCode(r) != "conflict" || r["error"].(map[string]any)["details"].(map[string]any)["rev"] != rev {
		t.Fatalf("conflict %v", r)
	}
	r = call(t, c, "config.put", map[string]any{"config": map[string]any{"ssid": "BAD"}, "baseRev": rev}, 5000, &seen)
	if d, ok := r["error"].(map[string]any)["details"].([]any); errCode(r) != "invalid" || !ok || d[0] != "Home: bad" {
		t.Fatalf("invalid %v", r)
	}
	r = call(t, c, "config.put", map[string]any{"config": "not an object", "baseRev": rev}, 5000, &seen)
	if errCode(r) != "invalid" {
		t.Fatalf("%v", r)
	}
	newCfg := map[string]any{"ssid": "Depot", "groups": []any{map[string]any{"id": "g1", "name": "Home", "enabled": true},
		map[string]any{"id": "g2", "name": "Guest", "enabled": true}}, "profiles": []any{map[string]any{"id": "p1"}, map[string]any{"id": "p2"}},
		"activeProfile": "p1"}
	r = call(t, c, "config.put", map[string]any{"config": newCfg, "baseRev": rev}, 5000, &seen)
	data = r["data"].(map[string]any)
	if r["ok"] != true || data["applied"] != true || data["rev"] != h.ConfigRev() || data["config"].(map[string]any)["ssid"] != "Depot" {
		t.Fatalf("config.put %v", r)
	}
	// The agent pings to prove the server is still there; the test server answers while it reads (the next call).
	call(t, c, "config.get", map[string]any{}, 5000, &seen)
	waitFor(t, "the confirmation", func() bool { h.mu.Lock(); defer h.mu.Unlock(); return len(h.confirmed) == 1 })
	h.locked(func() {
		if h.confirmed[0] != "tok1" {
			t.Fatal(h.confirmed)
		}
	})

	// profile.select, network.enable
	r = call(t, c, "profile.select", map[string]any{"id": "p2"}, 5000, &seen)
	if r["ok"] != true || h.parsed().ActiveProfile != "p2" || r["data"].(map[string]any)["rev"] != h.ConfigRev() {
		t.Fatalf("profile.select %v", r)
	}
	r = call(t, c, "profile.select", map[string]any{"id": "nope"}, 5000, &seen)
	if errCode(r) != "invalid" {
		t.Fatalf("%v", r)
	}
	r = call(t, c, "network.enable", map[string]any{"groupId": "g2", "on": false}, 5000, &seen)
	if r["ok"] != true || h.parsed().Group("g2").Enabled {
		t.Fatalf("network.enable %v", r)
	}
	r = call(t, c, "network.enable", map[string]any{"groupId": "g2"}, 5000, &seen)
	if errCode(r) != "invalid" {
		t.Fatalf("%v", r)
	}
	call(t, c, "config.get", map[string]any{}, 5000, &seen)
	waitFor(t, "3 confirmations", func() bool { h.mu.Lock(); defer h.mu.Unlock(); return len(h.confirmed) == 3 })

	// hotspot.stop / start (and the hotspot.state event the watcher sends)
	r = call(t, c, "hotspot.stop", map[string]any{}, 5000, &seen)
	if r["data"].(map[string]any)["state"] != "STOPPED" {
		t.Fatalf("%v", r)
	}
	evt := read(t, c, "evt", &seen)
	if evt["kind"] != "hotspot.state" || evt["data"].(map[string]any)["state"] != "STOPPED" {
		t.Fatalf("%v", evt)
	}
	r = call(t, c, "hotspot.start", map[string]any{}, 5000, &seen)
	if r["data"].(map[string]any)["state"] != "RUNNING" {
		t.Fatalf("%v", r)
	}

	// A change made on the router (LuCI): config.changed, with the new config.
	h.mu.Lock()
	h.cfg = []byte(`{"ssid":"FromLuCI","groups":[]}`)
	h.mu.Unlock()
	for {
		evt = read(t, c, "evt", &seen)
		if evt["kind"] == "config.changed" {
			break
		}
	}
	if d := evt["data"].(map[string]any); d["rev"] != h.ConfigRev() || d["config"].(map[string]any)["ssid"] != "FromLuCI" {
		t.Fatalf("%v", evt)
	}
	// A board plugged in.
	h.mu.Lock()
	h.serials = []string{"0E5EA100DD60"}
	h.mu.Unlock()
	for {
		evt = read(t, c, "evt", &seen)
		if evt["kind"] == "rc32.attached" {
			break
		}
	}
	if d := evt["data"].(map[string]any); d["serial"] != "0E5EA100DD60" || d["linkId"] != "u1" {
		t.Fatalf("%v", evt)
	}

	// status.get, watch.set
	r = call(t, c, "status.get", map[string]any{}, 5000, &seen)
	if d := r["data"].(map[string]any); d["phone"] == nil || d["time"] == nil || d["t"] != nil || d["seq"] != nil {
		t.Fatalf("status.get %v", r)
	}
	r = call(t, c, "watch.set", map[string]any{"seconds": 30}, 5000, &seen)
	until := r["data"].(map[string]any)["until"].(float64)
	if until < float64(time.Now().Add(25*time.Second).UnixMilli()) || !a.Status().Watched {
		t.Fatalf("watch %v", r)
	}
	// Watched: reports every watchIntervalS (1 s), marked as watched.
	if m := read(t, c, "tel", &seen); m["watch"] != true {
		t.Fatalf("%v", m)
	}
	if m := read(t, c, "tel", &seen); m["watch"] != true {
		t.Fatalf("%v", m)
	}
	r = call(t, c, "watch.set", map[string]any{"seconds": 301}, 5000, &seen)
	if errCode(r) != "invalid" {
		t.Fatalf("%v", r)
	}
	_ = call(t, c, "watch.set", map[string]any{"seconds": 0}, 5000, &seen)
	h.locked(func() {
		if h.watches[0] != 30 || h.watches[len(h.watches)-1] != 0 {
			t.Fatal(h.watches)
		}
	})

	// logs.get
	r = call(t, c, "logs.get", map[string]any{"kind": "app", "lines": 2}, 5000, &seen)
	if r["data"].(map[string]any)["text"] != "line 2\nline 3" {
		t.Fatalf("%v", r)
	}
	r = call(t, c, "logs.get", map[string]any{"kind": "radio"}, 5000, &seen)
	if !strings.Contains(r["data"].(map[string]any)["text"].(string), "hostapd") {
		t.Fatalf("%v", r)
	}
	if r = call(t, c, "logs.get", map[string]any{"kind": "usb"}, 5000, &seen); errCode(r) != "unavailable" {
		t.Fatalf("%v", r)
	}
	if r = call(t, c, "logs.get", map[string]any{"kind": "kernel"}, 5000, &seen); errCode(r) != "invalid" {
		t.Fatalf("%v", r)
	}
	if r = call(t, c, "logs.get", map[string]any{"kind": "app", "lines": 5000}, 5000, &seen); errCode(r) != "invalid" {
		t.Fatalf("%v", r)
	}

	// diag.ping
	r = call(t, c, "diag.ping", map[string]any{"target": "1.1.1.1", "count": 4}, 5000, &seen)
	if d := r["data"].(map[string]any); d["sent"] != 4.0 || d["received"] != 3.0 || d["lossPct"] != 25.0 || d["rttAvgMs"] != 12.3 {
		t.Fatalf("ping %v", r)
	}
	if r = call(t, c, "diag.ping", map[string]any{"target": "-f"}, 5000, &seen); errCode(r) != "invalid" {
		t.Fatalf("%v", r)
	}
	// A request that takes too long is answered "timeout", a little before the server gives up.
	h.locked(func() { h.pingDelay = 2 * time.Second })
	start := time.Now()
	if r = call(t, c, "diag.ping", map[string]any{"target": "1.1.1.1"}, 1200, &seen); errCode(r) != "timeout" || time.Since(start) > 1900*time.Millisecond {
		t.Fatalf("%v after %v", r, time.Since(start))
	}
	h.locked(func() { h.pingDelay = 0 })

	// node.http: the board by serial (its saved login), a unit on its HaLow network (no login), refusals.
	r = call(t, c, "node.http", map[string]any{"target": map[string]any{"serial": "0E:5E:A1:00:DD:60"}, "method": "GET", "path": "/api/status",
		"query": map[string]any{"watch": "1"}}, 5000, &seen)
	if d := r["data"].(map[string]any); r["ok"] != true || d["status"] != 200.0 || d["body"] != `{"ok":true}` {
		t.Fatalf("node.http %v", r)
	}
	var calls []string
	h.locked(func() { calls = append([]string{}, h.httpCalls...) })
	if c0 := calls[0]; !strings.HasPrefix(c0, "GET 192.168.4.1:80/api/status?watch=1 ") || !strings.Contains(c0, "Basic YWRtaW46Ym9hcmQtcGFzcw==") ||
		!strings.Contains(c0, "X-Requested-With SegAP") {
		t.Fatal(c0)
	}
	r = call(t, c, "node.http", map[string]any{"target": map[string]any{"ip": "192.168.150.9"}, "method": "POST", "path": "/api/config", "body": "{}"}, 5000, &seen)
	h.locked(func() { calls = append([]string{}, h.httpCalls...) })
	if r["ok"] != true || strings.Contains(calls[1], "Authorization") || !strings.Contains(calls[1], "Content-Type application/json") {
		t.Fatalf("%v %s", r, calls[1])
	}
	r = call(t, c, "node.http", map[string]any{"target": map[string]any{"ip": "10.42.0.7", "port": 8080}, "path": "/api/bin"}, 5000, &seen)
	if d := r["data"].(map[string]any); d["bodyB64"] != "AAEC" || d["body"] != nil {
		t.Fatalf("%v", r)
	}
	// The answer's X-HLR-* headers come back under their names (nothing else).
	r = call(t, c, "node.http", map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "path": "/api/status"}, 5000, &seen)
	if hd := r["data"].(map[string]any)["headers"].(map[string]any); len(hd) != 2 || hd["X-HLR-RSig"] != strings.Repeat("e", 64) ||
		hd["X-HLR-Next"] != "112233445566778899aabbcc" {
		t.Fatalf("%v", r)
	}
	// A signed request: X-HLR-Auth passed through, no Basic auth even to the board with a saved login.
	signed := "v1 kid=1cef34fc577dad9f nonce=00112233445566778899aabb sig=" + strings.Repeat("c", 64)
	r = call(t, c, "node.http", map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "method": "POST", "path": "/api/config",
		"query": map[string]any{"if_rev": "0123456789abcdef", "confirm_s": "120"}, "body": "{}", "contentType": "application/json",
		"headers": map[string]any{"x-hlr-auth": signed}}, 5000, &seen)
	h.locked(func() { calls = append([]string{}, h.httpCalls...) })
	if last := calls[len(calls)-1]; r["ok"] != true || strings.Contains(last, "Authorization") || !strings.Contains(last, "X-HLR-Auth "+signed) ||
		!strings.HasPrefix(last, "POST 192.168.4.1:80/api/config?confirm_s=120&if_rev=0123456789abcdef ") || !strings.Contains(last, "Accept-Encoding identity") {
		t.Fatalf("%v %s", r, last)
	}
	// The board's own address on another port: no saved login.
	call(t, c, "node.http", map[string]any{"target": map[string]any{"ip": "192.168.4.1", "port": 8080}, "path": "/api/status"}, 5000, &seen)
	h.locked(func() { calls = append([]string{}, h.httpCalls...) })
	if last := calls[len(calls)-1]; !strings.HasPrefix(last, "GET 192.168.4.1:8080/api/status ") || strings.Contains(last, "Authorization") {
		t.Fatal(last)
	}
	before := len(calls)
	for _, bad := range []struct {
		args map[string]any
		code string
	}{
		{map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "path": "/api/status", "headers": map[string]any{"Authorization": "Basic x"}}, "invalid"},
		{map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "path": "/api/status", "headers": map[string]any{"X-HLR-Auth": signed},
			"auth": map[string]any{"user": "admin", "pass": "x"}}, "invalid"},
		{map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "path": "/api/status", "headers": map[string]any{"X-HLR-Auth": signed + "\r\nX: 1"}}, "invalid"},
		{map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "method": "POST", "path": "/api/factory"}, "forbidden"},
		{map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "method": "POST", "path": "/api/usb/flashmode", "dangerous": false}, "forbidden"},
		{map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "method": "POST", "path": "/api/mgmt/unpair"}, "forbidden"},
		{map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "method": "POST", "path": "/api/factory", "dangerous": "yes"}, "invalid"},
		// Listed by the board or not routed: no target.
		{map[string]any{"target": map[string]any{"ip": "10.43.0.7"}, "path": "/api/status"}, "forbidden"},
	} {
		if r = call(t, c, "node.http", bad.args, 5000, &seen); errCode(r) != bad.code {
			t.Errorf("%v: %v", bad.args, r)
		}
	}
	h.locked(func() { calls = append([]string{}, h.httpCalls...) })
	if len(calls) != before {
		t.Fatalf("refused calls were sent: %v", calls[before:])
	}
	if r = call(t, c, "node.http", map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "method": "POST", "path": "/api/factory",
		"dangerous": true}, 5000, &seen); r["ok"] != true {
		t.Fatalf("%v", r)
	}

	// usb.pair: the board's answer goes back unchanged; refusals keep their code.
	pub := strings.Repeat("7b", 32)
	if r = call(t, c, "usb.pair", map[string]any{"serial": "0E5EA100DD60"}, 5000, &seen); errCode(r) != "invalid" {
		t.Fatalf("a timeout too short for the console: %v", r)
	}
	r = call(t, c, "usb.pair", map[string]any{"serial": "0e:5e:a1:00:dd:60", "serverPub": pub}, 60000, &seen)
	if d, _ := r["data"].(map[string]any); r["ok"] != true || d["mgmt"] != true || d["pair"].(map[string]any)["kid"] != "1cef34fc577dad9f" ||
		d["login"].(map[string]any)["pass"] != "Gen3ratedPassw0rd" {
		t.Fatalf("%v", r)
	}
	h.locked(func() {
		if p := h.pairs[0]; p.ServerPub != pub || !p.SetAdmin || !p.SetAP || p.AutoUpdate == nil || !*p.AutoUpdate {
			t.Fatalf("%+v", p)
		}
	})
	if r = call(t, c, "usb.pair", map[string]any{"serial": "0E5EA100DDC4"}, 60000, &seen); errCode(r) != "busy" {
		t.Fatalf("%v", r)
	}
	if r = call(t, c, "usb.pair", map[string]any{"serial": "0E5EA100DD60", "serverPub": strings.ToUpper(pub)}, 60000, &seen); errCode(r) != "invalid" {
		t.Fatalf("%v", r)
	}
	if strings.Contains(logs.text(), "Gen3ratedPassw0rd") {
		t.Fatal("a board password was logged")
	}
	for _, bad := range []struct {
		args map[string]any
		code string
	}{
		{map[string]any{"target": map[string]any{"ip": "8.8.8.8"}, "path": "/api/status"}, "forbidden"},
		{map[string]any{"target": map[string]any{"ip": "192.168.4.2"}, "path": "/api/status"}, "forbidden"},
		{map[string]any{"target": map[string]any{"ip": "10.9.9.9"}, "path": "/api/status"}, "forbidden"},
		{map[string]any{"target": map[string]any{"serial": "AAAAAAAAAAAA"}, "path": "/api/status"}, "unavailable"},
		{map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "path": "/api/../etc"}, "invalid"},
		{map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "path": "/cgi-bin/x"}, "invalid"},
		{map[string]any{"target": map[string]any{"serial": "0E5EA100DD60"}, "path": "/api/x", "method": "DELETE"}, "invalid"},
	} {
		if r = call(t, c, "node.http", bad.args, 5000, &seen); errCode(r) != bad.code {
			t.Errorf("%v: %v", bad.args, r)
		}
	}

	// rc32.login.set
	r = call(t, c, "rc32.login.set", map[string]any{"serial": "0e5ea100dd60", "user": "admin", "pass": "n3w-pass"}, 5000, &seen)
	h.locked(func() {
		if r["ok"] != true || h.logins["0E5EA100DD60"] != [2]string{"admin", "n3w-pass"} {
			t.Fatalf("%v %v", r, h.logins)
		}
	})
	if r = call(t, c, "rc32.login.set", map[string]any{"serial": "x", "pass": "p"}, 5000, &seen); errCode(r) != "invalid" {
		t.Fatalf("%v", r)
	}

	// ts.authkey (with the server's machine name, or one that isn't valid: ignored), ts.logout
	r = call(t, c, "ts.authkey", map[string]any{"group": "g1", "key": testKey}, 5000, &seen)
	if r["data"].(map[string]any)["state"] != "Running" {
		t.Fatalf("%v", r)
	}
	for name, want := range map[string]string{"segap-gl-mt1300-7c33-home": "authkey g1 segap-gl-mt1300-7c33-home", "Bad_Name": "authkey g1",
		"-x": "authkey g1", strings.Repeat("a", 64): "authkey g1"} {
		h.locked(func() { h.tsCalls = nil })
		r = call(t, c, "ts.authkey", map[string]any{"group": "g1", "key": testKey, "hostname": name}, 5000, &seen)
		h.locked(func() {
			if r["data"].(map[string]any)["state"] != "Running" || len(h.tsCalls) != 1 || h.tsCalls[0] != want {
				t.Fatalf("%s: %v %v", name, r, h.tsCalls)
			}
		})
	}
	r = call(t, c, "ts.authkey", map[string]any{"group": "g2", "key": testKey}, 5000, &seen)
	if errCode(r) != "failed" || strings.Contains(fmt.Sprint(r), "SECRETKEY") {
		t.Fatalf("%v", r)
	}
	if r = call(t, c, "ts.authkey", map[string]any{"group": "g1"}, 5000, &seen); errCode(r) != "invalid" {
		t.Fatalf("%v", r)
	}
	r = call(t, c, "ts.logout", map[string]any{"group": "g1"}, 5000, &seen)
	if d := r["data"].(map[string]any); d["state"] != "NeedsLogin" || d["nodeId"] != "nAbC123CNTRL" {
		t.Fatalf("%v", r)
	}

	// Unknown ops.
	if r = call(t, c, "phone.reboot", map[string]any{}, 5000, &seen); errCode(r) != "unknown_op" {
		t.Fatalf("%v", r)
	}

	// No report was ever malformed for the schema's required fields.
	for _, m := range seen {
		if m["t"] == "tel" {
			if _, ok := m["ts"].([]any); !ok {
				t.Fatalf("tel without ts: %v", m)
			}
		}
	}

	// The server removes the router: close 4001, no more attempts.
	_ = c.write(opClose, closePayload(4001, "revoked"))
	waitFor(t, "removed", func() bool { return a.Status().Phase == PhaseRemoved })
	if s := a.current(); s == nil || !s.Removed {
		t.Fatal("not saved as removed")
	}
	select {
	case <-fs.conns:
		t.Fatal("reconnected after being removed")
	case <-time.After(300 * time.Millisecond):
	}
	if txt := logs.text(); strings.Contains(txt, testToken) || strings.Contains(txt, "SECRETKEY") {
		t.Fatalf("a secret was logged:\n%s", txt)
	}
	if st, _ := json.Marshal(a.Status()); strings.Contains(string(st), testToken) {
		t.Fatal("token in the status")
	}
}

func TestOfflineReportsAreBufferedThenBatched(t *testing.T) {
	fs := newFakeServer(t, false)
	logs := &logCapture{}
	h := newFakeHost()
	a, _ := newAgent(h, logs, &Dialer{Timeout: 5 * time.Second})
	if _, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "K7Q2-M9XD-4H"}); err != nil {
		t.Fatal(err)
	}
	a.Init()
	// Reports made while offline (no session): kept, one per 5-minute window.
	base := time.Now().Add(-time.Hour)
	for i := 0; i < 3; i++ {
		at := base.Add(time.Duration(i) * 10 * time.Minute)
		a.buf.Add([]byte(fmt.Sprintf(`{"t":"tel","seq":%d,"time":%d}`, i+1, at.UnixMilli())), at.UnixMilli(), int64(i+1))
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.Run(ctx)
	c := fs.next(t)
	read(t, c, "hello", nil)
	_ = c.WriteText([]byte(`{"t":"welcome","deviceId":"dev-1","name":"r","telemetry":{"intervalS":3600,"watchIntervalS":5}}`))
	b := read(t, c, "tel.batch", nil)
	if items := b["items"].([]any); len(items) != 3 || items[0].(map[string]any)["seq"] != 1.0 {
		t.Fatalf("%v", b)
	}
	if tel := read(t, c, "tel", nil); tel["seq"].(float64) < 1 {
		t.Fatalf("%v", tel)
	}
	waitFor(t, "an empty buffer", func() bool { return a.buf.Len() == 0 })
	// The server goes away: the agent waits (backoff from 2 s) and comes back.
	c.CloseNow()
	waitFor(t, "waiting", func() bool { st := a.Status(); return st.Phase == PhaseWaiting && st.RetryAt > 0 && st.Message != "" })
	c = fs.next(t)
	read(t, c, "hello", nil)
	// Switched off: disconnected, and no new connection.
	if err := a.SetEnabled(false); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "paused", func() bool { return a.Status().Phase == PhasePaused })
	if err := a.Remove(); err != nil {
		t.Fatal(err)
	}
	if st := a.Status(); st.Enrolled || st.Phase != PhaseOff {
		t.Fatalf("%+v", st)
	}
}

func TestA401AtTheUpgradeMeansRemoved(t *testing.T) {
	fs := newFakeServer(t, false)
	logs := &logCapture{}
	a, _ := newAgent(newFakeHost(), logs, &Dialer{Timeout: 5 * time.Second})
	if _, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "K7Q2-M9XD-4H"}); err != nil {
		t.Fatal(err)
	}
	fs.mu.Lock()
	fs.refuse = true
	fs.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.Run(ctx)
	waitFor(t, "removed", func() bool { return a.Status().Phase == PhaseRemoved })
	if st := a.Status(); st.Message != RemovedMessage || !st.Removed {
		t.Fatalf("%+v", st)
	}
	// Enrolling again starts over.
	fs.mu.Lock()
	fs.refuse = false
	fs.mu.Unlock()
	if _, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "K7Q2-M9XD-4H"}); err != nil {
		t.Fatal(err)
	}
	c := fs.next(t)
	read(t, c, "hello", nil)
}

func TestAChangeIsNotConfirmedWithoutTheServer(t *testing.T) {
	h := newFakeHost()
	a, _ := newAgent(h, &logCapture{}, nil)
	a.Init()
	c, srv := net.Pipe()
	defer srv.Close()
	ses := &session{conn: NewConn(c, nil, true)}
	go func() { _, _ = io.Copy(io.Discard, srv) }()
	a.armConfirm(ses, "tok9", true)
	if !a.confirmPending() {
		t.Fatal("not pending")
	}
	a.onPong([]byte("something else"))
	if len(h.confirmed) != 0 {
		t.Fatal("confirmed by another pong")
	}
	// Past the rollback time, a new connection's welcome no longer confirms (the router rolled it back).
	a.Now = func() time.Time { return time.Now().Add(2 * time.Minute) }
	a.confirmNow("welcome")
	if len(h.confirmed) != 0 || a.confirmPending() {
		t.Fatal("confirmed too late")
	}
}
