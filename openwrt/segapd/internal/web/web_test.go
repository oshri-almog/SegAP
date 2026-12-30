package web

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/roothelper"
)

func zip(s string) []byte {
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	_, _ = w.Write([]byte(s))
	_ = w.Close()
	return b.Bytes()
}

func setupBody(code, password string) string {
	return js(map[string]string{"code": code, "password": password})
}

func (x *site) newCode() string {
	x.t.Helper()
	code, err := newCode(x.c, x.etc)
	if err != nil {
		x.t.Fatal(err)
	}
	return code
}

func TestSetup(t *testing.T) {
	x := newSite(t)
	x.k.state, x.k.password, x.k.n = roothelper.StateNone, "", 0
	if s := x.state(""); s != "setup" {
		t.Fatal(s)
	}
	if a := x.post("/api/setup", setupBody("", pw1), ""); a.status != 403 || a.code() != "no_code" {
		t.Errorf("without a code: %d %s", a.status, a.text)
	}
	if a := x.post("/api/login", `{"password":""}`, ""); a.status == 200 || a.code() != "no_password" {
		t.Errorf("login without a password: %d %s", a.status, a.text)
	}
	code := x.newCode()
	if data, err := os.ReadFile(setupFile(x.etc)); err != nil || strings.Contains(string(data), code) || strings.Contains(string(data), strings.ReplaceAll(code, "-", "")) {
		t.Errorf("the code itself is stored: %s %v", data, err)
	}
	if fi, _ := os.Stat(setupFile(x.etc)); fi.Mode().Perm() != 0o600 {
		t.Error(fi.Mode())
	}
	// A password that can't be used costs no try.
	for i := 0; i < 6; i++ {
		if a := x.post("/api/setup", setupBody("WRONG", "short"), ""); a.status != 400 || a.code() != "bad_password" {
			t.Fatalf("%d %s", a.status, a.text)
		}
	}
	for i := 1; i < codeTries; i++ {
		if a := x.post("/api/setup", setupBody("0000-0000-00", pw1), ""); a.status != 403 || a.code() != "wrong_code" || a.body["triesLeft"] != float64(codeTries-i) {
			t.Fatalf("try %d: %d %s", i, a.status, a.text)
		}
	}
	if a := x.post("/api/setup", setupBody("0000-0000-00", pw1), ""); a.code() != "no_code" {
		t.Errorf("the last try: %s", a.text)
	}
	if a := x.post("/api/setup", setupBody(code, pw1), ""); a.code() != "no_code" {
		t.Errorf("the right code after five wrong ones: %s", a.text)
	}
	// 30 minutes, and only in the same boot.
	code = x.newCode()
	x.c.later(codeTime + 1)
	if a := x.post("/api/setup", setupBody(code, pw1), ""); a.code() != "no_code" {
		t.Errorf("an old code: %s", a.text)
	}
	code = x.newCode()
	x.c.boot = "b2"
	if a := x.post("/api/setup", setupBody(code, pw1), ""); a.code() != "no_code" {
		t.Errorf("a code of before the reboot: %s", a.text)
	}
	// A second code ends the first.
	first := x.newCode()
	code = x.newCode()
	if a := x.post("/api/setup", setupBody(first, pw1), ""); a.code() != "wrong_code" {
		t.Errorf("the code of before: %s", a.text)
	}
	// Without the helper nothing is set, and the code stays.
	x.k.down = true
	x.s.account.begun = time.Time{}
	if a := x.post("/api/setup", setupBody(code, pw1), ""); a.status != 503 || a.code() != "helper" {
		t.Errorf("no helper: %d %s", a.status, a.text)
	}
	x.k.down = false
	if x.k.sets != 0 {
		t.Fatal("a password was set")
	}
	x.c.later(codeTime - 5)
	// As people type it.
	a := x.post("/api/setup", setupBody(" "+strings.ToLower(strings.ReplaceAll(code, "-", " ")), pw1), "")
	if a.status != 200 || a.cookie == nil || a.body["state"] != "ok" || x.k.password != pw1 {
		t.Fatalf("%d %s", a.status, a.text)
	}
	if x.state(a.cookie.Value) != "ok" || x.state("") != "login" {
		t.Error("the session")
	}
	x.k.sets = 0
	if a := x.post("/api/setup", setupBody(code, pw2), ""); a.status != 403 || a.code() != "already_set" {
		t.Errorf("again: %d %s", a.status, a.text)
	}
	code = x.newCode()
	if a := x.post("/api/setup", setupBody(code, pw2), ""); a.code() != "already_set" || x.k.sets != 0 {
		t.Errorf("a new code changes a password that is there: %s", a.text)
	}
	if l := x.logs(); strings.Contains(l, pw1) || strings.Contains(l, "short") || strings.Contains(l, code) {
		t.Error("a password or a code is in the log")
	}
}

// Somebody sets a password on the device in the same moment.
func TestARaceForThePassword(t *testing.T) {
	x := newSite(t)
	c := x.login(pw1)
	x.k.raced = true
	if a := x.post("/api/password", `{"current":"`+pw1+`","new":"`+pw2+`"}`, c); a.status != 403 || a.code() != "changed" {
		t.Errorf("a change: %d %s", a.status, a.text)
	}
	x = newSite(t)
	x.k.state, x.k.password, x.k.n, x.k.raced = roothelper.StateNone, "", 0, true
	if a := x.post("/api/setup", setupBody(x.newCode(), pw1), ""); a.status != 403 || a.code() != "already_set" {
		t.Errorf("the first one: %d %s", a.status, a.text)
	}
}

// Another program holds the lock of the password files. The helper finds out after half a minute that it has to give up.
func TestTheHelperIsBusy(t *testing.T) {
	x := newSite(t)
	x.k.state, x.k.password, x.k.n = roothelper.StateNone, "", 0
	code := x.newCode()
	x.c.later(codeTime - 40)
	x.k.busy = func() { x.c.later(30) }
	for i := range codeTries + 1 { // neither a try nor the time is used up
		if a := x.post("/api/setup", setupBody(code, pw1), ""); a.status != 423 || a.code() != "busy" || !strings.Contains(a.text, "Try again") || a.cookie != nil {
			t.Fatalf("setup %d: %d %s", i, a.status, a.text)
		}
	}
	x.k.busy = nil
	a := x.post("/api/setup", setupBody(code, pw1), "")
	if a.status != 200 || a.cookie == nil {
		t.Fatalf("the code after that: %d %s", a.status, a.text)
	}
	c := a.cookie.Value
	x.k.busy = func() {}
	if a := x.post("/api/password", `{"current":"`+pw1+`","new":"`+pw2+`"}`, c); a.status != 423 || a.code() != "busy" {
		t.Errorf("a change: %d %s", a.status, a.text)
	}
	if x.state(c) != "ok" || x.k.password != pw1 {
		t.Error("the session, or the password, after a change that didn't happen")
	}
	// While the helper waits, it answers nobody else.
	hold := make(chan struct{})
	x.k.mu.Lock()
	x.k.busy, x.k.hold = nil, hold
	x.k.mu.Unlock()
	done := make(chan answer)
	go func() { done <- x.post("/api/password", `{"current":"`+pw1+`","new":"`+pw2+`"}`, c) }()
	time.Sleep(stateAge) // the last report is too old then
	if a := x.do(x.req("GET", "/api/session", "", c)); a.status != 423 || a.code() != "busy" {
		t.Errorf("another request meanwhile: %d %s", a.status, a.text)
	}
	x.k.mu.Lock()
	x.k.hold = nil
	x.k.mu.Unlock()
	close(hold)
	if a := <-done; a.status != 200 || x.k.password != pw2 {
		t.Errorf("the change: %d %s", a.status, a.text)
	}
}

// TestSetupLog: until the first password is set, nothing slows a stranger down. The log must not fill up.
func TestSetupLog(t *testing.T) {
	x := newSite(t)
	x.k.state, x.k.password, x.k.n = roothelper.StateNone, "", 0
	for i := 0; i < 30; i++ {
		if a := x.post("/api/setup", setupBody("0000-0000-00", pw1), ""); a.code() != "no_code" {
			t.Fatal(a.text)
		}
	}
	if n := strings.Count(x.logs(), "setup code from 127.0.0.1"); n < 1 || n > 3 {
		t.Errorf("%d lines", n)
	}
}

func TestSetupTwoAtOnce(t *testing.T) {
	x := newSite(t)
	x.k.state, x.k.password, x.k.n = roothelper.StateNone, "", 0
	code := x.newCode()
	var wg sync.WaitGroup
	got := make([]answer, 6)
	for i := range got {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got[i] = x.post("/api/setup", setupBody(code, fmt.Sprintf("password-of-%d-x", i)), "")
		}()
	}
	wg.Wait()
	won := -1
	for i, a := range got {
		if a.status == 200 {
			if won >= 0 {
				t.Fatal("two setups went through")
			}
			won = i
		} else if a.cookie != nil || a.status == 500 {
			t.Errorf("%d %s", a.status, a.text)
		}
	}
	if won < 0 || x.k.password != fmt.Sprintf("password-of-%d-x", won) || x.k.sets != 1 {
		t.Errorf("winner %d, %d set", won, x.k.sets)
	}
}

func TestLogin(t *testing.T) {
	x := newSite(t)
	if a := x.do(x.req("GET", "/api/session", "", "")); a.status != 200 || a.body["state"] != "login" || a.body["version"] != "1.2.3" || len(a.body) != 2 {
		t.Errorf("before the login: %s", a.text)
	}
	a := x.post("/api/login", `{"password":"nope"}`, "")
	if a.status != 403 || a.code() != "wrong_password" || a.body["triesLeft"] != 4.0 || a.cookie != nil {
		t.Errorf("%d %s", a.status, a.text)
	}
	x.k.wait = 16
	if a := x.post("/api/login", js(map[string]string{"password": pw1}), ""); a.status != 429 || a.code() != "wait" || a.body["waitS"] != 16.0 || a.head.Get("Retry-After") != "16" {
		t.Errorf("%d %s", a.status, a.text)
	}
	x.k.wait = 0
	a = x.post("/api/login", js(map[string]string{"password": pw1}), "")
	if a.status != 200 || a.body["state"] != "ok" || a.body["hostname"] != "MyPi" || a.body["fingerprint"] != x.s.print {
		t.Fatalf("%d %s", a.status, a.text)
	}
	c := a.head.Get("Set-Cookie")
	for _, w := range []string{"__Host-segap=", "Path=/", "Secure", "HttpOnly", "SameSite=Strict"} {
		if !strings.Contains(c, w) {
			t.Errorf("no %s in %s", w, c)
		}
	}
	if strings.Contains(strings.ToLower(c), "domain") || len(a.cookie.Value) != 43 {
		t.Error(c)
	}
	if x.k.from[0] != "127.0.0.1" {
		t.Errorf("counted for %q", x.k.from[0])
	}
	data, err := os.ReadFile(filepath.Join(x.run, "webui-sessions.json"))
	if err != nil || strings.Contains(string(data), a.cookie.Value) || !strings.Contains(string(data), hashOf(a.cookie.Value)) {
		t.Errorf("the stored sessions: %s %v", data, err)
	}
	// Logging in again ends the session of before.
	b := x.post("/api/login", js(map[string]string{"password": pw1}), a.cookie.Value)
	if b.status != 200 || b.cookie.Value == a.cookie.Value || x.state(a.cookie.Value) != "login" || x.state(b.cookie.Value) != "ok" {
		t.Error("the session of before is still good")
	}
	for _, body := range []string{``, `[]`, `{`, `{"password":5}`, `{"password":"x","user":"root"}`, `{"password":"x"} x`, `null x`} {
		if a := x.post("/api/login", body, ""); a.status != 400 || a.cookie != nil {
			t.Errorf("%q: %d %s", body, a.status, a.text)
		}
	}
	if l := x.logs(); strings.Contains(l, pw1) || strings.Contains(l, "nope") {
		t.Error("a password is in the log")
	}
}

func TestNoHelper(t *testing.T) {
	x := newSite(t)
	c := x.login(pw1)
	x.k.down = true
	x.s.account.mu.Lock()
	x.s.account.begun = time.Now().Add(-time.Hour)
	x.s.account.mu.Unlock()
	for _, a := range []answer{x.do(x.req("GET", "/api/session", "", c)), x.post("/api/rpc/status", `{}`, c), x.post("/api/login", js(map[string]string{"password": pw1}), ""),
		x.post("/api/keep", `{"id":"abc123"}`, c), x.post("/api/password", js(map[string]string{"current": pw1, "new": pw2}), c), x.post("/api/setup", setupBody("x", pw1), "")} {
		if a.status != 503 || a.code() != "helper" || !strings.Contains(a.text, "segap-root") {
			t.Errorf("%d %s", a.status, a.text)
		}
	}
	if len(x.calls()) != 0 {
		t.Error("a method ran")
	}
	x.k.down = false
	x.k.state = roothelper.StateMissing
	x.s.account.begun = time.Time{}
	if a := x.do(x.req("GET", "/api/session", "", c)); a.status != 503 || a.code() != "missing" {
		t.Errorf("no account: %d %s", a.status, a.text)
	}
}

func TestPasswordChange(t *testing.T) {
	x := newSite(t)
	mine, other := x.login(pw1), x.login(pw1)
	if a := x.post("/api/password", js(map[string]string{"current": pw1, "new": pw2}), ""); a.status != 401 {
		t.Errorf("without a login: %d", a.status)
	}
	if a := x.post("/api/password", js(map[string]string{"current": "wrong", "new": pw2}), mine); a.status != 403 || a.code() != "wrong_password" {
		t.Errorf("%d %s", a.status, a.text)
	}
	if a := x.post("/api/password", js(map[string]string{"current": "", "new": pw2}), mine); a.status != 400 || a.code() != "old_password" {
		t.Errorf("%d %s", a.status, a.text)
	}
	if a := x.post("/api/password", js(map[string]string{"current": pw1, "new": "short"}), mine); a.status != 400 || a.code() != "bad_password" {
		t.Errorf("%d %s", a.status, a.text)
	}
	if x.state(mine) != "ok" || x.state(other) != "ok" {
		t.Fatal("a refused change ended a session")
	}
	a := x.post("/api/password", js(map[string]string{"current": pw1, "new": pw2}), mine)
	if a.status != 200 || a.cookie == nil || x.state(a.cookie.Value) != "ok" {
		t.Fatalf("%d %s", a.status, a.text)
	}
	if x.state(mine) != "login" || x.state(other) != "login" {
		t.Error("a session of before the change is still good")
	}
	// Changed on the device: every session ends, within the time a report may be old.
	x.k.change(pw1)
	x.s.account.mu.Lock()
	x.s.account.begun = x.s.account.begun.Add(-stateAge)
	x.s.account.mu.Unlock()
	if x.state(a.cookie.Value) != "login" {
		t.Error("a change on the device didn't end the session")
	}
	if l := x.logs(); strings.Contains(l, pw1) || strings.Contains(l, pw2) {
		t.Error("a password is in the log")
	}
}

// TestOldReport: a request that asked the helper just before a change comes to the sessions after it. It isn't let in, and
// it doesn't log out whoever changed the password.
func TestOldReport(t *testing.T) {
	x := newSite(t)
	before, err := x.s.sessions.add("r1", 1)
	if err != nil {
		t.Fatal(err)
	}
	after, _ := x.s.sessions.add("r1", 2)
	if x.s.sessions.use(after, "r1", 1) || !x.s.sessions.use(after, "r1", 2) {
		t.Error("the new session")
	}
	if x.s.sessions.use(before, "r1", 2) || x.s.sessions.use(before, "r1", 1) {
		t.Error("the one of before the change is good again")
	}
}

func TestSessions(t *testing.T) {
	x := newSite(t)
	a := x.login(pw1)
	if out := x.post("/api/logout", `{}`, a); out.status != 200 || out.cookie == nil || out.cookie.MaxAge >= 0 {
		t.Errorf("%d %s", out.status, out.text)
	}
	if s := x.state(a); s != "login" {
		t.Errorf("a stolen cookie after the logout: %s", s)
	}
	if got := x.post("/api/rpc/status", `{}`, a); got.status != 401 || got.code() != "login" {
		t.Errorf("%d", got.status)
	}
	for _, c := range []string{"x", hashOf(a), strings.Repeat("A", 43), `"`} {
		if s := x.state(c); s != "login" {
			t.Errorf("%q: %s", c, s)
		}
	}
	// 12 hours without a request, 7 days in all.
	b := x.login(pw1)
	x.c.later(idleLimit - 10)
	if x.state(b) != "ok" {
		t.Error("ended too early")
	}
	x.c.later(idleLimit + 10)
	if x.state(b) != "login" {
		t.Error("idle for 12 hours and still good")
	}
	c := x.login(pw1)
	for i := 0; i < 14; i++ {
		x.c.later(idleLimit - 10)
		if s := x.state(c); (s == "ok") != (float64(i+1)*(idleLimit-10) < ageLimit) {
			t.Errorf("after %d half days: %s", i+1, s)
		}
	}
	x.c.later(idleLimit - 10)
	if x.state(c) != "login" {
		t.Error("older than 7 days")
	}
	// A restart of segapd ends nothing, a reboot everything.
	d := x.login(pw1)
	x.start()
	if x.state(d) != "ok" {
		t.Error("lost in a restart")
	}
	x.c.boot = "b2"
	x.start()
	if x.state(d) != "login" {
		t.Error("still there after a reboot")
	}
	first := x.login(pw1)
	for i := 0; i < maxSessions; i++ {
		x.login(pw1)
	}
	if x.state(first) != "login" || len(x.s.sessions.list) != maxSessions {
		t.Errorf("%d sessions", len(x.s.sessions.list))
	}
}

func TestHost(t *testing.T) {
	n := &names{tailnet: []string{"mypi-1.tail1234.ts.net", "mypi-1"}}
	for _, x := range []struct {
		host, local string
		ok          bool
	}{
		{"192.168.1.5", "192.168.1.5", true},
		{"192.168.1.5:8443", "192.168.1.5", true},
		{"192.168.1.5:443", "192.168.1.5", true}, // a redirect
		{"192.168.1.6:8443", "192.168.1.5", false},
		{"192.168.1.5:x", "192.168.1.5", false},
		{"192.168.1.5:99999", "192.168.1.5", false},
		{"mypi", "192.168.1.5", true},
		{"MYPI:8443", "192.168.1.5", true},
		{"MyPi.Local:8443", "192.168.1.5", true},
		{"mypi.local.:8443", "192.168.1.5", true},
		{"mypi.local.evil.example", "192.168.1.5", false},
		{"evil.example", "192.168.1.5", false},
		{"evil.example:8443", "192.168.1.5", false},
		{"mypi.evil.example:8443", "192.168.1.5", false},
		{"localhost:8443", "192.168.1.5", false},
		{"127.0.0.1:8443", "192.168.1.5", false},
		{"", "192.168.1.5", false},
		{":8443", "192.168.1.5", false},
		{".", "192.168.1.5", false},
		{"192.168.1.5@evil.example", "192.168.1.5", false},
		{"mypi/..", "192.168.1.5", false},
		{"MyPi-1.Tail1234.ts.net:8443", "100.64.0.5", true},
		{"mypi-1", "100.64.0.5", true},
		{"mypi-2.tail1234.ts.net", "100.64.0.5", false},
		{"[fd00::5]:8443", "fd00::5", true},
		{"[FD00:0:0::5]", "fd00::5", true},
		{"[fd00::6]:8443", "fd00::5", false},
		{"fd00::5", "fd00::5", false},
		{"[fd00::5", "fd00::5", false},
		{"[mypi]", "fd00::5", false},
		{"[fe80::5]:8443", "fe80::5%eth0", true},
		{"[::ffff:192.168.1.5]:8443", "192.168.1.5", true},
	} {
		if ok := n.right(x.host, x.local, "MyPi"); ok != x.ok {
			t.Errorf("%q at %s: %v", x.host, x.local, ok)
		}
	}
	x := newSite(t)
	c := x.login(pw1)
	for _, path := range []string{"/", "/api/session", "/assets/index-DCXsGHnH.js"} {
		r := x.req("GET", path, "", c)
		r.Host = "rebind.example:8443"
		if a := x.do(r); a.status != 421 || strings.Contains(a.text, "app") || strings.Contains(strings.ToLower(a.text), "mypi") {
			t.Errorf("%s: %d %s", path, a.status, a.text)
		}
	}
	r := x.req("POST", "/api/rpc/status", "{}", c)
	r.Host = "rebind.example"
	r.Header.Set("Origin", "https://rebind.example")
	if a := x.do(r); a.status != 421 || len(x.calls()) != 0 {
		t.Errorf("%d", a.status)
	}
	if got := tailnetNames([]byte(`{"BackendState":"Running","Self":{"DNSName":"MyPi-1.tail1234.ts.net."}}`)); len(got) != 2 || got[0] != "mypi-1.tail1234.ts.net" || got[1] != "mypi-1" {
		t.Errorf("%v", got)
	}
	for _, s := range []string{``, `{}`, `{"BackendState":"NeedsLogin"}`, `{"BackendState":"Running","Self":{"DNSName":""}}`, `{"BackendState":"Running","Self":{"DNSName":"a b"}}`} {
		if got := tailnetNames([]byte(s)); got != nil {
			t.Errorf("%s: %v", s, got)
		}
	}
}

func TestCrossSite(t *testing.T) {
	x := newSite(t)
	c := x.login(pw1)
	paths := map[string]string{"/api/rpc/stop": `{}`, "/api/logout": `{}`, "/api/keep": `{"id":"abc123"}`, "/api/login": js(map[string]string{"password": pw1}),
		"/api/password": js(map[string]string{"current": pw1, "new": pw2}), "/api/setup": setupBody("x", pw2)}
	for name, x1 := range map[string]struct {
		change func(h http.Header)
		status int
	}{
		"other origin":         {func(h http.Header) { h.Set("Origin", "https://evil.example") }, 403},
		"null origin":          {func(h http.Header) { h.Set("Origin", "null") }, 403},
		"http origin":          {func(h http.Header) { h.Set("Origin", "http://"+x.addr) }, 403},
		"other port":           {func(h http.Header) { h.Set("Origin", "https://127.0.0.1:1") }, 403},
		"two origins":          {func(h http.Header) { h.Add("Origin", "https://evil.example") }, 403},
		"cross-site":           {func(h http.Header) { h.Set("Sec-Fetch-Site", "cross-site") }, 403},
		"same-site":            {func(h http.Header) { h.Set("Sec-Fetch-Site", "same-site") }, 403},
		"none":                 {func(h http.Header) { h.Set("Sec-Fetch-Site", "none") }, 403},
		"no x-requested-with":  {func(h http.Header) { h.Del("X-Requested-With") }, 403},
		"other requested-with": {func(h http.Header) { h.Set("X-Requested-With", "XMLHttpRequest") }, 403},
		"a form":               {func(h http.Header) { h.Set("Content-Type", "application/x-www-form-urlencoded") }, 415},
		"plain text":           {func(h http.Header) { h.Set("Content-Type", "text/plain") }, 415},
		"no type":              {func(h http.Header) { h.Del("Content-Type") }, 415},
		"other charset":        {func(h http.Header) { h.Set("Content-Type", "application/json; charset=utf-16") }, 415},
	} {
		for path, body := range paths {
			r := x.req("POST", path, body, c)
			x1.change(r.Header)
			if a := x.do(r); a.status != x1.status || a.cookie != nil {
				t.Errorf("%s %s: %d %s", name, path, a.status, a.text)
			}
		}
	}
	if len(x.calls()) != 0 || x.k.sets != 0 || x.state(c) != "ok" {
		t.Error("one of them did something")
	}
	r := x.req("GET", "/api/session", "", c)
	r.Header.Set("Sec-Fetch-Site", "cross-site")
	if a := x.do(r); a.status != 403 {
		t.Errorf("%d", a.status)
	}
	// Without the browser's headers (curl), and with a charset.
	r = x.req("POST", "/api/rpc/status", "{}", c)
	r.Header.Del("Origin")
	r.Header.Del("Sec-Fetch-Site")
	r.Header.Set("Content-Type", "application/json; charset=UTF-8")
	if a := x.do(r); a.status != 200 {
		t.Errorf("%d %s", a.status, a.text)
	}
	for _, m := range []string{"GET", "PUT", "DELETE", "OPTIONS", "HEAD"} {
		if a := x.do(x.req(m, "/api/rpc/stop", "", c)); a.status != 405 || a.head.Get("Allow") != "POST" {
			t.Errorf("%s: %d", m, a.status)
		}
	}
	if a := x.post("/api/session", `{}`, c); a.status != 405 {
		t.Errorf("%d", a.status)
	}
	if c := x.calls(); len(c) != 2 || c[0] != "status" || c[1] != "config_get" { // the gate looks for the passwords
		t.Errorf("%v", c)
	}
}

func TestCalls(t *testing.T) {
	x := newSite(t)
	for _, m := range []string{"status", "config_get", "secret_get", "confirm"} {
		if a := x.post("/api/rpc/"+m, `{}`, ""); a.status != 401 {
			t.Errorf("%s without a login: %d", m, a.status)
		}
	}
	c := x.login(pw1)
	for _, m := range []string{"confirm", "usb_console", "teardown", "upgrade", "port_hotplug", "", "status/", "config-get", "STATUS", "%2e%2e/session", "status%00"} {
		if a := x.post("/api/rpc/"+m, `{}`, c); a.status != 403 || a.code() != "not_allowed" {
			t.Errorf("%q: %d %s", m, a.status, a.text)
		}
	}
	if a := x.post("/api/rpc/status", `{"verbose":true}`, c); a.status != 400 || a.code() != "invalid" {
		t.Errorf("%d %s", a.status, a.text)
	}
	if a := x.post("/api/rpc/upgrade_release", `{"version":"1.0.0-1","base":"https://evil.example"}`, c); a.status != 400 {
		t.Errorf("%d %s", a.status, a.text)
	}
	if len(x.calls()) != 0 {
		t.Fatalf("%v", x.calls())
	}
	if a := x.post("/api/rpc/status", ``, c); a.status != 200 || a.body["method"] != "status" || a.head.Get("Cache-Control") != "no-store" || a.head.Get("Content-Type") != "application/json" {
		t.Errorf("%d %s", a.status, a.text)
	}
	if a := x.post("/api/keep", `{"id":"abc123"}`, c); a.status != 200 || a.body["ok"] != true {
		t.Errorf("%d %s", a.status, a.text)
	}
	if a := x.post("/api/keep", `{"id":"abc124"}`, c); a.status != 400 {
		t.Errorf("%d %s", a.status, a.text)
	}
	if a := x.post("/api/keep", `{"token":"abc123"}`, c); a.status != 400 {
		t.Errorf("%d %s", a.status, a.text)
	}
	const conf = `{"groups":[{"id":"g1","name":"Home","password":"home-pass-1234"}]}`
	x.handle = func(m string, p json.RawMessage) (any, error) {
		switch m {
		case "config_get":
			return json.RawMessage(`{"config":` + conf + `,"rev":"r2","applied":true}`), nil
		case "stop":
			return nil, &apply.RemoteError{Code: "busy", Message: "home-pass-1234 is busy"}
		}
		return nil, fmt.Errorf("unknown method %q", m)
	}
	a := x.post("/api/rpc/apply", `{"config":`+conf+`,"baseRev":"r1"}`, c)
	if d, _ := a.body["details"].(map[string]any); a.status != 409 || a.code() != "conflict" || d["rev"] != "r2" || strings.Contains(a.text, "home-pass") {
		t.Errorf("%d %s", a.status, a.text)
	}
	if a := x.post("/api/rpc/stop", ``, c); a.status != 423 || a.code() != "busy" || strings.Contains(a.text, "home-pass") {
		t.Errorf("%d %s", a.status, a.text)
	}
	if a := x.post("/api/rpc/usb_port_get", ``, c); a.status != 404 || a.code() != "unknown_method" {
		t.Errorf("%d %s", a.status, a.text)
	}
	if strings.Contains(x.bodies.String(), "home-pass") {
		t.Error("a Wi-Fi password was answered")
	}
}

func TestBodies(t *testing.T) {
	x := newSite(t)
	c := x.login(pw1)
	big := `{"config":{"ssid":"` + strings.Repeat("a", maxCall) + `"}}`
	if a := x.post("/api/rpc/validate", big, c); a.status != 413 || a.code() != "too_large" {
		t.Errorf("%d %s", a.status, a.text)
	}
	r := x.req("POST", "/api/rpc/validate", "", c)
	r.Body, r.ContentLength = io.NopCloser(strings.NewReader(big)), -1 // chunked: nothing says how long it is
	if a := x.do(r); a.status != 413 {
		t.Errorf("chunked: %d %s", a.status, a.text)
	}
	if a := x.post("/api/login", `{"password":"`+strings.Repeat("a", maxForm)+`"}`, ""); a.status != 413 {
		t.Errorf("%d", a.status)
	}
	if len(x.calls()) != 0 {
		t.Error("it was called")
	}
	// A long head.
	r = x.req("GET", "/", "", "")
	r.Header.Set("X-Long", strings.Repeat("a", 64<<10))
	res, err := insecure.Do(r)
	if err == nil {
		res.Body.Close()
		if res.StatusCode != 431 {
			t.Errorf("a long head: %d", res.StatusCode)
		}
	}
}

func TestSlowClients(t *testing.T) {
	x := newSite(t, func(s *http.Server) { s.ReadHeaderTimeout, s.ReadTimeout = 300*time.Millisecond, 600*time.Millisecond })
	c := x.login(pw1)
	ended := func(what string, conn net.Conn) {
		t.Helper()
		start := time.Now()
		_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		_, err := io.Copy(io.Discard, conn)
		if ne, ok := err.(net.Error); ok && ne.Timeout() || time.Since(start) > 5*time.Second {
			t.Errorf("%s holds the server", what)
		}
		conn.Close()
	}
	raw, err := net.Dial("tcp", x.addr)
	if err != nil {
		t.Fatal(err)
	}
	ended("a connection that says nothing", raw)
	dial := func() *tls.Conn {
		conn, err := tls.Dial("tcp", x.addr, &tls.Config{InsecureSkipVerify: true})
		if err != nil {
			t.Fatal(err)
		}
		return conn
	}
	conn := dial()
	fmt.Fprintf(conn, "GET / HTTP/1.1\r\nHost: %s\r\nX-A: ", x.addr)
	ended("half a head", conn)
	conn = dial()
	fmt.Fprintf(conn, "POST /api/rpc/status HTTP/1.1\r\nHost: %s\r\nCookie: %s=%s\r\nContent-Type: application/json\r\nX-Requested-With: segap-ui\r\nContent-Length: 100\r\n\r\n{", x.addr, cookieName, c)
	ended("half a body", conn)
	if len(x.calls()) != 0 {
		t.Error("called with half a body")
	}
	// A call may take longer than the reading of a request may.
	x.mu.Lock()
	x.handle = func(string, json.RawMessage) (any, error) {
		time.Sleep(1500 * time.Millisecond)
		return map[string]bool{"ok": true}, nil
	}
	x.mu.Unlock()
	if a := x.post("/api/rpc/start", `{}`, c); a.status != 200 {
		t.Errorf("a long call: %d %s", a.status, a.text)
	}
}

func TestTLS(t *testing.T) {
	x := newSite(t)
	if _, err := tls.Dial("tcp", x.addr, &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS10, MaxVersion: tls.VersionTLS11}); err == nil {
		t.Error("TLS 1.1 is taken")
	}
	conn, err := tls.Dial("tcp", x.addr, &tls.Config{InsecureSkipVerify: true, MaxVersion: tls.VersionTLS12, NextProtos: []string{"h2", "http/1.1"}})
	if err != nil {
		t.Fatal(err)
	}
	st := conn.ConnectionState()
	if st.NegotiatedProtocol != "http/1.1" {
		t.Errorf("%q", st.NegotiatedProtocol)
	}
	cert := st.PeerCertificates[0]
	conn.Close()
	sum := sha256.Sum256(cert.Raw)
	print, err := Fingerprint(x.etc)
	if err != nil || strings.ToLower(strings.ReplaceAll(print, ":", "")) != hex.EncodeToString(sum[:]) || len(print) != 95 {
		t.Errorf("%s %v", print, err)
	}
	if err := cert.VerifyHostname("mypi.local"); err != nil {
		t.Error(err)
	}
	if cert.NotAfter.Sub(cert.NotBefore) < 10*365*24*time.Hour || time.Now().Before(cert.NotBefore) || cert.PublicKeyAlgorithm != x509.ECDSA || cert.IsCA {
		t.Errorf("%v %v %v", cert.NotBefore, cert.NotAfter, cert.PublicKeyAlgorithm)
	}
	path := certFile(x.etc)
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("%v %v", fi.Mode(), err)
	}
	if di, _ := os.Stat(filepath.Dir(path)); di.Mode().Perm() != 0o700 {
		t.Error(di.Mode())
	}
	x.start()
	if x.s.print != print {
		t.Error("a new certificate after a restart")
	}
	// A damaged one is made anew; one that can't be read for another reason is not touched.
	if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Fingerprint(x.etc); err == nil {
		t.Error("a damaged one has a fingerprint")
	}
	x.start()
	if x.s.print == print {
		t.Error("the same certificate")
	}
	data, _ := os.ReadFile(path)
	if b, rest := pem.Decode(data); b == nil || b.Type != "CERTIFICATE" || !bytes.Contains(rest, []byte("PRIVATE KEY")) {
		t.Error("the file")
	}
	_ = os.Remove(path)
	if err := os.Symlink("/etc/hostname", path); err != nil {
		t.Fatal(err)
	}
	if _, _, err := certificate(x.etc, "mypi", func() []netip.Addr { return nil }); err == nil {
		t.Error("it followed a link")
	}
	if _, err := Fingerprint(t.TempDir()); err == nil || !strings.Contains(err.Error(), "first runs") {
		t.Errorf("%v", err)
	}
}

func TestPlainHTTP(t *testing.T) {
	x := newSite(t)
	conn, err := net.Dial("tcp", x.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fmt.Fprintf(conn, "POST /api/login HTTP/1.1\r\nHost: %s\r\nContent-Length: 0\r\n\r\n", x.addr)
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	line, _ := bufio.NewReader(conn).ReadString('\n')
	if !strings.Contains(line, " 400 ") {
		t.Errorf("%q", line)
	}
	if strings.Contains(x.logs(), "TLS") {
		t.Error("strangers write in the log")
	}
}

func TestStatic(t *testing.T) {
	x := newSite(t)
	get := func(path string, head ...string) answer {
		r := x.req("GET", path, "", "")
		for i := 0; i < len(head); i += 2 {
			r.Header.Set(head[i], head[i+1])
		}
		return x.do(r)
	}
	for _, p := range []string{"/", "/index.html", "/networks", "/a/b/c?x=1", "/etc/passwd", "/..%2f..%2fetc/passwd", "/favicon.ico", "/index.html.gz", "/%00"} {
		a := get(p)
		if a.status != 200 || a.text != "<!doctype html>the app" || a.head.Get("Cache-Control") != "no-cache" || a.head.Get("Content-Type") != "text/html; charset=utf-8" {
			t.Errorf("%s: %d %s %v", p, a.status, a.text, a.head)
		}
	}
	for _, p := range []string{"/api", "/api/", "/api/x", "/api/session/", "//api/x", "/x/../api/x", "/api/../api/rpc", "/assets", "/assets/", "/assets/x.js", "/assets/index-DCXsGHnH.jz", "/assets/../assets/x"} {
		if a := get(p); a.status != 404 || strings.Contains(a.text, "the app") || a.head.Get("Cache-Control") != "no-store" {
			t.Errorf("%s: %d %s", p, a.status, a.text)
		}
	}
	a := get("/assets/index-DCXsGHnH.js")
	if a.status != 200 || a.text != "the script" || !strings.Contains(a.head.Get("Cache-Control"), "immutable") || !strings.HasPrefix(a.head.Get("Content-Type"), "text/javascript") {
		t.Errorf("%d %s %v", a.status, a.text, a.head)
	}
	if a := get("/assets/plain.css"); a.text != "the style" || a.head.Get("Cache-Control") != "no-cache" || a.head.Get("Content-Encoding") != "" {
		t.Errorf("%s %v", a.text, a.head)
	}
	a = get("/", "Accept-Encoding", "br, gzip;q=0.8")
	if r, err := gzip.NewReader(strings.NewReader(a.text)); err != nil || a.head.Get("Content-Encoding") != "gzip" {
		t.Errorf("%v %v", err, a.head)
	} else if text, _ := io.ReadAll(r); string(text) != "<!doctype html>the app" {
		t.Errorf("%s", text)
	}
	if a := get("/", "Accept-Encoding", "gzip;q=0"); a.head.Get("Content-Encoding") != "" {
		t.Error("gzip for one who doesn't take it")
	}
	if b := get("/", "If-None-Match", a.head.Get("ETag")); b.status != 304 || b.text != "" {
		t.Errorf("%d %s", b.status, b.text)
	}
	if a := x.do(x.req("HEAD", "/", "", "")); a.status != 200 || a.text != "" {
		t.Errorf("%d", a.status)
	}
	if a := x.post("/", "{}", ""); a.status != 405 {
		t.Errorf("%d", a.status)
	}
	if csp := a.head.Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self';") || !strings.Contains(csp, "frame-ancestors 'none'") || !strings.Contains(csp, "default-src 'none'") {
		t.Error(csp)
	}
	x.s.files = guiFiles()
	if x.s.files == nil {
		if a := get("/networks"); a.status != 200 || !strings.Contains(a.text, "isn't built in") {
			t.Errorf("%d %s", a.status, a.text)
		}
	}
}

func TestSetupCodeAndPort(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "segap")
	code, err := SetupCode(dir)
	if err != nil || len(code) != 12 || code[4] != '-' {
		t.Fatalf("%q %v", code, err)
	}
	if again, _ := SetupCode(dir); again == code {
		t.Error("the same code twice")
	}
	if p := Port(dir); p != 8443 {
		t.Error(p)
	}
	for text, want := range map[string]int{`{"port":9443}`: 9443, `{"port":0}`: 8443, `{"port":70000}`: 8443, `x`: 8443} {
		if err := os.WriteFile(filepath.Join(dir, "webui.json"), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		if p := Port(dir); p != want {
			t.Errorf("%s: %d", text, p)
		}
	}
}

// An answer that is clear before the body is read reaches a client that sends the body later and wants the connection
// closed. (Without readRest the server is gone when the body comes.)
func TestAnEarlyAnswerArrives(t *testing.T) {
	x := newSite(t)
	const asJSON = "Content-Type: application/json\r\nX-Requested-With: segap-ui\r\n"
	type early struct {
		what, line, head string
		status           int
	}
	list := []early{
		{"no login", "POST /api/rpc/status", asJSON, 401},
		{"no login for a password", "POST /api/password", asJSON, 401},
		{"no login for keep", "POST /api/keep", asJSON, 401},
		{"another site", "POST /api/login", asJSON + "Origin: https://192.0.2.1\r\n", 403},
		{"not from the page", "POST /api/login", "Content-Type: application/json\r\n", 403},
		{"not JSON", "POST /api/login", "Content-Type: text/plain\r\nX-Requested-With: segap-ui\r\n", 415},
		{"no such address", "POST /api/x", asJSON, 404},
		{"another method", "PUT /api/login", asJSON, 405},
		{"another method for the session", "POST /api/session", asJSON, 405},
		{"the page", "POST /", "", 405},
		{"another host", "POST /api/login", asJSON, 421},
	}
	send := func(e early, length int) (net.Conn, *bufio.Reader) {
		t.Helper()
		conn, err := tls.Dial("tcp", x.addr, &tls.Config{InsecureSkipVerify: true})
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
		host := x.addr
		if e.status == 421 {
			host = "example.org"
		}
		fmt.Fprintf(conn, "%s HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n%sContent-Length: %d\r\n\r\n", e.line, host, e.head, length)
		return conn, bufio.NewReader(conn)
	}
	var wait sync.WaitGroup
	for _, e := range list {
		wait.Add(1)
		go func() {
			defer wait.Done()
			conn, r := send(e, 40)
			defer conn.Close()
			for range 2 {
				time.Sleep(200 * time.Millisecond)
				if _, err := io.WriteString(conn, strings.Repeat(" ", 20)); err != nil {
					t.Errorf("%s: the body: %v", e.what, err)
					return
				}
			}
			res, err := http.ReadResponse(r, nil)
			if err != nil {
				t.Errorf("%s: %v", e.what, err)
				return
			}
			defer res.Body.Close()
			if data, err := io.ReadAll(res.Body); err != nil || res.StatusCode != e.status || len(data) == 0 {
				t.Errorf("%s: %d %q %v", e.what, res.StatusCode, data, err)
			}
		}()
	}
	// Strangers who send nothing, or far more than anybody needs: they get their answer soon, and are gone.
	for _, length := range []int{100, 10 << 20} {
		wait.Add(1)
		go func() {
			defer wait.Done()
			begun := time.Now()
			conn, r := send(list[0], length)
			defer conn.Close()
			if length > maxRest {
				go func() { _, _ = io.WriteString(conn, strings.Repeat(" ", length)) }()
			}
			res, err := http.ReadResponse(r, nil)
			if err != nil || res.StatusCode != 401 {
				t.Errorf("%d bytes promised: %v %v", length, res, err)
				return
			}
			_, _ = io.Copy(io.Discard, r)
			if d := time.Since(begun); d > restTime+3*time.Second {
				t.Errorf("%d bytes promised: held for %s", length, d)
			}
		}()
	}
	wait.Wait()
	if len(x.calls()) != 0 {
		t.Error("something was called")
	}
	// A connection that stays open is good for the next request, also after an early answer.
	var reused bool
	for range 3 {
		r := x.req("POST", "/api/rpc/status", `{"a":1}`, "")
		r = r.WithContext(httptrace.WithClientTrace(r.Context(), &httptrace.ClientTrace{GotConn: func(i httptrace.GotConnInfo) { reused = i.Reused }}))
		if a := x.do(r); a.status != 401 {
			t.Error(a.status)
		}
	}
	if !reused {
		t.Error("each request takes a connection of its own")
	}
}

// What a stranger does with a body that nobody wants must not hold a connection, and the next request must stay whole.
func TestTheRestOfABody(t *testing.T) {
	x := newSite(t)
	dial := func() (net.Conn, *bufio.Reader) {
		t.Helper()
		conn, err := tls.Dial("tcp", x.addr, &tls.Config{InsecureSkipVerify: true})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close() })
		_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
		return conn, bufio.NewReader(conn)
	}
	head := func(more string) string {
		return "POST /api/rpc/status HTTP/1.1\r\nHost: " + x.addr + "\r\nContent-Type: application/json\r\nX-Requested-With: segap-ui\r\n" + more + "\r\n"
	}
	refused := func(what string, r *bufio.Reader) {
		t.Helper()
		res, err := http.ReadResponse(r, nil)
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		if data, err := io.ReadAll(res.Body); err != nil || res.StatusCode != 401 || len(data) == 0 {
			t.Fatalf("%s: %d %q %v", what, res.StatusCode, data, err)
		}
	}

	// Several requests in one piece on one connection: with a length, in chunks, and without a body.
	conn, r := dial()
	const chunks = "3\r\n{}\n\r\n0\r\n\r\n"
	fmt.Fprint(conn, head("Content-Length: 2\r\n")+"{}"+head("Transfer-Encoding: chunked\r\n")+chunks+head("Content-Length: 0\r\n")+head("Content-Length: 2\r\n")+"{}")
	for i := range 4 {
		refused(fmt.Sprintf("request %d", i+1), r)
	}

	// A client that asks before it sends gets the answer at once, and isn't told to go on.
	conn, r = dial()
	begun := time.Now()
	fmt.Fprint(conn, head("Content-Length: 100\r\nExpect: 100-continue\r\n"))
	refused("asks first", r)
	if d := time.Since(begun); d > restTime/2 {
		t.Errorf("asks first: answered after %s", d)
	}

	// Slowly and without an end: answered after restTime, and then the connection is gone.
	for what, x := range map[string][2]string{
		"slow":           {"Content-Length: 100000\r\n", " "},
		"slow in chunks": {"Transfer-Encoding: chunked\r\n", "1\r\n \r\n"},
	} {
		conn, r := dial()
		begun = time.Now()
		fmt.Fprint(conn, head(x[0]))
		go func() {
			for {
				if _, err := io.WriteString(conn, x[1]); err != nil {
					return
				}
				time.Sleep(50 * time.Millisecond)
			}
		}()
		refused(what, r)
		_, _ = io.Copy(io.Discard, r)
		if d := time.Since(begun); d > restTime+3*time.Second {
			t.Errorf("%s: held for %s", what, d)
		}
		conn.Close()
	}
	if len(x.calls()) != 0 {
		t.Error("something was called")
	}
}
