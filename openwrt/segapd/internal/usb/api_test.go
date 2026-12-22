package usb

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// fakeBoard is a HaLowRouter board's API (net/http only in tests: segapd's own client is httpc.go).
type fakeBoard struct {
	t        *testing.T
	mu       sync.Mutex
	user     string
	pass     string
	newPass  string // set by POST /api/config sys.admin_pass, in effect after "the restart"
	status   []byte
	clients  []byte
	requests []string
	posted   []string
	chunked  bool
	srv      *httptest.Server
}

func newFakeBoard(t *testing.T) *fakeBoard {
	b := &fakeBoard{t: t, user: "admin", pass: "admin", status: fixture(t, "status.json"), clients: fixture(t, "clients-181.json")}
	b.srv = httptest.NewServer(http.HandlerFunc(b.serve))
	t.Cleanup(b.srv.Close)
	return b
}

func (b *fakeBoard) port() int {
	_, p, _ := net.SplitHostPort(b.srv.Listener.Addr().String())
	n, _ := strconv.Atoi(p)
	return n
}

func (b *fakeBoard) http() *HTTP {
	return &HTTP{Port: b.port(), Connect: time.Second, Read: 2 * time.Second, Dial: net.DialTimeout}
}

func (b *fakeBoard) restart() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.newPass != "" {
		b.pass, b.newPass = b.newPass, ""
	}
}

func (b *fakeBoard) serve(w http.ResponseWriter, r *http.Request) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.requests = append(b.requests, r.Method+" "+r.URL.RequestURI())
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte(b.user+":"+b.pass))
	if r.Header.Get("Authorization") != want {
		w.WriteHeader(401)
		return
	}
	if r.Method == "POST" && r.Header.Get("X-Requested-With") != "SegAP" {
		w.WriteHeader(403)
		io.WriteString(w, "CSRF check failed")
		return
	}
	if r.Header.Get("Cache-Control") != "no-cache" {
		b.t.Errorf("no Cache-Control: %v", r.Header)
	}
	send := func(code int, body []byte) {
		if b.chunked {
			w.WriteHeader(code)
			for len(body) > 0 {
				n := 100
				if n > len(body) {
					n = len(body)
				}
				w.Write(body[:n])
				w.(http.Flusher).Flush() // forces chunked encoding
				body = body[n:]
			}
			return
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(code)
		w.Write(body)
	}
	switch r.Method + " " + r.URL.Path {
	case "GET /api/status":
		send(200, b.status)
	case "GET /api/clients":
		send(200, b.clients)
	case "GET /api/config":
		send(200, []byte(`{"sys":{"hostname":"rc32-0f1e","admin_pass":""},"halow":{"mode":"sta","ssid":"HaLowRouter","pass":"fake-halow-pass","region":"US"}}`))
	case "POST /api/config":
		body, _ := io.ReadAll(r.Body)
		b.posted = append(b.posted, string(body))
		var o struct {
			Sys struct {
				AdminPass string `json:"admin_pass"`
			} `json:"sys"`
		}
		_ = json.Unmarshal(body, &o)
		if o.Sys.AdminPass != "" {
			b.newPass = o.Sys.AdminPass
		}
		send(200, []byte(`{"ok":true,"msg":"saved","reboot":true}`))
	case "POST /api/reboot":
		send(200, []byte(`{"ok":true,"msg":"rebooting"}`))
	case "GET /api/fwup":
		send(200, []byte(`{"installed":"1.8.1","state":"idle","latest":"1.8.2","newer":true}`))
	case "POST /api/fwup/check":
		send(200, []byte(`{"installed":"1.8.1","state":"checking"}`))
	case "POST /api/fwup/install":
		send(200, []byte(`{"installed":"1.8.1","state":"downloading","installing":"`+r.URL.Query().Get("version")+`"}`))
	case "GET /api/broken":
		send(200, []byte("<html>not json</html>"))
	default:
		send(500, []byte(`{"ok":false,"error":"no such page"}`))
	}
}

func newLogins() *Logins { return &Logins{Sys: system.NewFake(), File: "/etc/segap/rc32.json"} }

func TestBoardAPIAndLogins(t *testing.T) {
	b := newFakeBoard(t)
	logins := newLogins()
	api := &API{Host: "127.0.0.1", Serial: serialA, Logins: logins, HTTP: b.http()}
	raw, err := api.Get("/api/status")
	if err != nil {
		t.Fatal(err)
	}
	if st := ParseBoardStatus(raw); st == nil || st.Hostname != "rc32-0f1e" {
		t.Fatalf("%s", raw)
	}
	// Chunked answers too.
	b.chunked = true
	if raw, err := api.Get("/api/clients"); err != nil || ParseClients(raw) == nil || len(ParseClients(raw).Units) != 3 {
		t.Fatalf("%v %s", err, raw)
	}
	b.chunked = false

	// A new admin password: pending before the POST; until the board restarts the old one works (still pending);
	// then the old one is refused and the pending one is tried and kept.
	if err := logins.SetPending(serialA, "new-secret"); err != nil {
		t.Fatal(err)
	}
	if _, err := api.Post("/api/config", []byte(`{"sys":{"admin_pass":"new-secret"}}`)); err != nil {
		t.Fatal(err)
	}
	if l := logins.Get(serialA); l.Pass != "admin" || l.PendingPass != "new-secret" {
		t.Fatalf("%+v", l)
	}
	b.restart()
	if _, err := api.Get("/api/status"); err != nil {
		t.Fatal(err)
	}
	if l := logins.Get(serialA); l.Pass != "new-secret" || l.PendingPass != "" {
		t.Fatalf("%+v", l)
	}
	// The file is SegAP's (the fake records 0600 writes for /etc/segap through Real only; here: content).
	var saved map[string]Login
	if err := json.Unmarshal(logins.Sys.(*system.Fake).Files["/etc/segap/rc32.json"], &saved); err != nil || saved[serialA].Pass != "new-secret" {
		t.Fatalf("%v %+v", err, saved)
	}

	// Errors, in the UIs' words.
	b.pass = "something-else"
	if _, err := api.Get("/api/status"); !IsUnauthorized(err) || err.Error() != "Wrong board password" {
		t.Fatalf("%v", err)
	}
	b.pass = "new-secret"
	for path, want := range map[string]string{
		"/api/nothing": "no such page",
		"/api/broken":  "The board sent an answer SegAP doesn't understand",
	} {
		if _, err := api.Get(path); err == nil || err.Error() != want {
			t.Errorf("%s: %v", path, err)
		}
	}
	// No X-Requested-With (not segapd's client): the board's CSRF check answers 403.
	h := b.http()
	code, body, err := h.Do("POST", "127.0.0.1", "/api/reboot", [][2]string{{"Authorization", "Basic " + base64.StdEncoding.EncodeToString([]byte("admin:new-secret"))}, {"Cache-Control", "no-cache"}}, nil)
	if err != nil || code != 403 || string(body) != "CSRF check failed" {
		t.Fatalf("%d %s %v", code, body, err)
	}
	if e := (&APIError{Kind: "forbidden", Msg: "Admin access from the WAN is disabled"}); e.Error() != "The board refuses SegAP: Admin access from the WAN is disabled" {
		t.Fatal(e.Error())
	}
	// Nothing listening.
	b.srv.Close()
	if _, err := api.Get("/api/status"); err == nil || err.Error() != "Can't reach the board" {
		t.Fatalf("%v", err)
	}
}

func TestHTTPReadsTimeOut(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		c, err := ln.Accept()
		if err == nil {
			time.Sleep(2 * time.Second) // a board that never answers
			c.Close()
		}
	}()
	_, p, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(p)
	h := &HTTP{Port: port, Connect: time.Second, Read: 300 * time.Millisecond, Dial: net.DialTimeout}
	start := time.Now()
	if _, _, err := h.Do("GET", "127.0.0.1", "/api/status", nil, nil); err == nil || time.Since(start) > time.Second {
		t.Fatalf("%v after %v", err, time.Since(start))
	}
	if NewHTTP().Connect != 3*time.Second {
		t.Fatal("connect time-out")
	}
}

func TestParseBoardAnswers(t *testing.T) {
	st := ParseBoardStatus(fixture(t, "status.json"))
	if st == nil || st.Fw != "1.8.1" || st.Hostname != "rc32-0f1e" || st.Usb.Mode != "lan" || st.Usb.LanDefault != "192.168.172.1" ||
		st.Usb.WanAdmin == nil || !*st.Usb.WanAdmin || st.Halow.Mode != "sta" || st.Halow.RSSI == nil || *st.Halow.RSSI != -61 ||
		st.Regions != nil || len(st.HalowModes) != 5 || st.Paused() || !st.SupportsUplinkMode() {
		t.Fatalf("%+v", st)
	}
	// "Fill from the board": networks that are up, never its USB LAN (the link itself).
	if got := st.LanSubnets(); len(got) != 0 {
		t.Fatalf("%v", got)
	}
	st.Lans = append(st.Lans, BoardLan{Iface: "halow", Up: true, IP: "192.168.150.1", Mask: "255.255.255.0"}, BoardLan{Iface: "wifi", Up: true, IP: "192.168.4.1", Mask: "255.255.255.128"})
	if got := strings.Join(st.LanSubnets(), ","); got != "192.168.150.0/24,192.168.4.0/25" {
		t.Fatal(got)
	}
	// Not HaLowRouter's: no sys.fw or no usb object; odd types don't make it unreadable.
	for _, bad := range []string{`{"ok":true}`, `{"sys":{"fw":"1.5.0"}}`, `{"sys":{},"usb":{}}`, `garbage`} {
		if ParseBoardStatus([]byte(bad)) != nil {
			t.Errorf("%s parsed", bad)
		}
	}
	if s := ParseBoardStatus([]byte(`{"sys":{"fw":"1.6.0","uptime":"long"},"usb":{"mode":"wan","paused":"maintenance"}}`)); s == nil || !s.Paused() || s.SupportsUplinkMode() {
		t.Fatalf("%+v", s)
	}

	c := ParseClients(fixture(t, "clients-181.json"))
	if c == nil || len(c.Units) != 3 || len(c.Devices) != 4 {
		t.Fatalf("%+v", c)
	}
	u := c.Units[0]
	if !u.Self || !u.HasIfs || *u.Battery != 93 || u.GPS.State != "fix" || *u.GPS.Sats != 9 || *u.UptimeS != 3725 ||
		fmt.Sprint(u.Ifs) != "[{halow sta true} {usb lan true} {eth lan false}]" || *u.UpRSSI != -61 {
		t.Fatalf("%+v", u)
	}
	if old := c.Units[2]; old.HasIfs || old.Battery != nil || old.GPS != nil {
		t.Fatalf("1.7 unit: %+v", old)
	}
	if d := c.Devices[3]; d.Host != "sensor" || d.Router || d.Active {
		t.Fatalf("%+v", d)
	}
	if !c.Devices[0].Router {
		t.Fatal("kind router")
	}
}

func TestMergeDevices(t *testing.T) {
	c := ParseClients(fixture(t, "clients-181.json"))
	ago := func(s int64) *int64 { return &s }
	other := &Clients{Devices: []Device{
		{MAC: "02:1a:7d:30:44:10", Unit: "halow-ap-0060", Active: true, Local: true, LastSeenS: ago(2)}, // fresher, from its own unit
		{MAC: "02:1A:7D:30:44:11", Unit: "rc32-other", Active: true, LastSeenS: ago(1)},                 // the inactive one is active here
		{MAC: "02:00:00:00:00:99", Unit: "rc32-other", Active: true},
	}}
	got := MergeDevices([]struct {
		ID      string
		Clients *Clients
	}{{"u1", c}, {"u2", other}}, []string{"02:00:5e:10:20:30"})
	var keys []string
	for _, d := range got {
		keys = append(keys, d.LinkID+" "+strings.ToLower(d.MAC))
	}
	if strings.Join(keys, "|") != "u1 0e:5e:a1:00:00:60|u2 02:1a:7d:30:44:10|u2 02:1a:7d:30:44:11|u2 02:00:00:00:00:99" {
		t.Fatalf("%v", keys)
	}
}
