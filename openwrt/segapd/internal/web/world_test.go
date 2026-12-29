package web

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/roothelper"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const (
	pw1 = "first-Password-1"
	pw2 = "second-Password-2"
)

// keeper is the root helper: one account, five free tries.
type keeper struct {
	mu       sync.Mutex
	password string
	state    string
	n        int
	record   string
	wrong    int
	wait     int
	down     bool
	sets     int
	from     []string
	busy     func()        // Set: runs, and then another program still has the password files
	raced    bool          // Set: the password was changed in the same moment
	hold     chan struct{} // the helper answers nothing until it is closed
}

func (k *keeper) report() roothelper.Report {
	return roothelper.Report{Record: k.record, Users: map[string]roothelper.Account{
		roothelper.Segapd: {State: k.state, N: k.n}, roothelper.Manager: {State: roothelper.StateMissing}}}
}

// held waits for hold, as the real one does while a change waits for another program.
func (k *keeper) held() {
	k.mu.Lock()
	hold := k.hold
	k.mu.Unlock()
	if hold != nil {
		<-hold
	}
}

func (k *keeper) State() (roothelper.Report, error) {
	k.held()
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.down {
		return roothelper.Report{}, roothelper.ErrNotRunning
	}
	return k.report(), nil
}

func (k *keeper) check(password string) error {
	switch {
	case k.wait > 0:
		return &roothelper.Error{Code: roothelper.CodeWait, Message: "Too many tries.", WaitS: k.wait}
	case k.state != roothelper.StateSet:
		return &roothelper.Error{Code: roothelper.CodeNone, Message: "segapduser has no password yet."}
	case password != k.password:
		k.wrong++
		return &roothelper.Error{Code: roothelper.CodeWrong, Message: "Wrong password.", TriesLeft: max(5-k.wrong, 0)}
	}
	return nil
}

func (k *keeper) Check(user, password, from string) (roothelper.Account, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.from = append(k.from, from)
	if k.down {
		return roothelper.Account{}, roothelper.ErrNotRunning
	}
	if user != roothelper.Segapd {
		return roothelper.Account{}, errors.New("which user?")
	}
	if err := k.check(password); err != nil {
		return roothelper.Account{}, err
	}
	return k.report().Users[user], nil
}

func (k *keeper) Set(s roothelper.Set) (roothelper.Report, error) {
	k.held()
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.down {
		return roothelper.Report{}, roothelper.ErrNotRunning
	}
	if s.User != roothelper.Segapd || s.By != roothelper.ByWeb || s.From == "" || s.Hash != "" {
		return roothelper.Report{}, errors.New("not the web page's way")
	}
	if err := roothelper.CheckRule(s.Password); err != nil {
		return roothelper.Report{}, err
	}
	if k.state == roothelper.StateSet {
		if s.Old == "" {
			return roothelper.Report{}, &roothelper.Error{Code: roothelper.CodeOldNeeded, Message: "Type the present password as well."}
		}
		if err := k.check(s.Old); err != nil {
			return roothelper.Report{}, err
		}
	}
	if k.raced {
		return roothelper.Report{}, &roothelper.Error{Code: roothelper.CodeConflict, Message: "The password was changed on the board meanwhile."}
	}
	if k.busy != nil {
		k.busy()
		return roothelper.Report{}, &roothelper.Error{Code: roothelper.CodeBusy, Message: "Another program is changing the board's accounts. Try again in a moment."}
	}
	k.password, k.state = s.Password, roothelper.StateSet
	k.n++
	k.sets++
	return k.report(), nil
}

// change is another way to a new password: sudo segapd passwd.
func (k *keeper) change(password string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.password, k.state = password, roothelper.StateSet
	k.n++
}

// clock is /proc of a device whose time the test moves.
type clock struct {
	*system.Fake
	mu   sync.Mutex
	up   float64
	boot string
}

func (c *clock) ReadFile(path string) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch path {
	case "/proc/uptime":
		return []byte(fmt.Sprintf("%.2f 1.00\n", c.up)), nil
	case "/proc/sys/kernel/random/boot_id":
		return []byte(c.boot + "\n"), nil
	}
	return c.Fake.ReadFile(path)
}

func (c *clock) later(s float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.up += s
}

// site is a running server on 127.0.0.1.
type site struct {
	t    *testing.T
	s    *Server
	k    *keeper
	c    *clock
	addr string
	etc  string
	run  string

	mu     sync.Mutex
	log    []string
	called []string
	handle func(method string, params json.RawMessage) (any, error)
	bodies strings.Builder // everything that was ever answered
}

func newSite(t *testing.T, change ...func(*http.Server)) *site {
	t.Helper()
	x := &site{t: t, etc: t.TempDir(), run: filepath.Join(t.TempDir(), "run"),
		k: &keeper{state: roothelper.StateSet, password: pw1, n: 1, record: "r1"}, c: &clock{Fake: system.NewFake(), up: 1000, boot: "b1"}}
	x.start(change...)
	return x
}

func (x *site) start(change ...func(*http.Server)) {
	x.t.Helper()
	s, srv, err := newServer(Options{
		Version: "1.2.3", EtcDir: x.etc, RunDir: x.run, Sys: x.c, Helper: x.k, Hostname: func() string { return "MyPi" },
		Logf: func(f string, a ...any) {
			x.mu.Lock()
			defer x.mu.Unlock()
			x.log = append(x.log, fmt.Sprintf(f, a...))
		},
		Handle: func(m string, p json.RawMessage) (any, error) {
			x.mu.Lock()
			h := x.handle
			x.called = append(x.called, m)
			x.mu.Unlock()
			if h != nil {
				return h(m, p)
			}
			return map[string]string{"method": m}, nil
		},
		Keep: func(id string) error {
			if id != "abc123" {
				return errors.New("unknown change")
			}
			return nil
		},
	})
	if err != nil {
		x.t.Fatal(err)
	}
	for _, c := range change {
		c(srv)
	}
	s.files, _ = load(fstest.MapFS{
		"index.html":               {Data: []byte("<!doctype html>the app")},
		"index.html.gz":            {Data: zip("<!doctype html>the app")},
		"assets/index-DCXsGHnH.js": {Data: []byte("the script")},
		"assets/plain.css.gz":      {Data: zip("the style")},
	})
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		x.t.Fatal(err)
	}
	x.s, x.addr = s, l.Addr().String()
	go func() { _ = srv.ServeTLS(l, "", "") }()
	x.t.Cleanup(func() { srv.Close() })
}

func (x *site) logs() string {
	x.mu.Lock()
	defer x.mu.Unlock()
	return strings.Join(x.log, "\n")
}

func (x *site) calls() []string {
	x.mu.Lock()
	defer x.mu.Unlock()
	return append([]string{}, x.called...)
}

var insecure = &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, DisableCompression: true},
	Timeout: 20 * time.Second}

// answer is what came back.
type answer struct {
	status int
	head   http.Header
	text   string
	body   map[string]any
	cookie *http.Cookie
}

func (a answer) code() string { c, _ := a.body["code"].(string); return c }

func (x *site) do(r *http.Request) answer {
	x.t.Helper()
	res, err := insecure.Do(r)
	if err != nil {
		x.t.Fatalf("%s %s: %v", r.Method, r.URL, err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	if err != nil {
		x.t.Fatal(err)
	}
	a := answer{status: res.StatusCode, head: res.Header, text: string(data)}
	_ = json.Unmarshal(data, &a.body)
	for _, c := range res.Cookies() {
		if c.Name == cookieName {
			a.cookie = c
		}
	}
	x.mu.Lock()
	fmt.Fprintf(&x.bodies, "%v\n%s\n", res.Header, data)
	x.mu.Unlock()
	for _, h := range []string{"Content-Security-Policy", "X-Frame-Options", "X-Content-Type-Options", "Referrer-Policy"} {
		if a.head.Get(h) == "" {
			x.t.Errorf("%s %s: no %s", r.Method, r.URL.Path, h)
		}
	}
	if a.head.Get("Access-Control-Allow-Origin") != "" || a.head.Get("Strict-Transport-Security") != "" {
		x.t.Errorf("%s: %v", r.URL.Path, a.head)
	}
	return a
}

// req is a request as the page sends it.
func (x *site) req(method, path, body, cookie string) *http.Request {
	x.t.Helper()
	r, err := http.NewRequestWithContext(context.Background(), method, "https://"+x.addr+path, bytes.NewReader([]byte(body)))
	if err != nil {
		x.t.Fatal(err)
	}
	if method == "POST" {
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Requested-With", "segap-ui")
		r.Header.Set("Origin", "https://"+x.addr)
		r.Header.Set("Sec-Fetch-Site", "same-origin")
	}
	if cookie != "" {
		r.AddCookie(&http.Cookie{Name: cookieName, Value: cookie})
	}
	return r
}

func (x *site) post(path, body, cookie string) answer {
	x.t.Helper()
	return x.do(x.req("POST", path, body, cookie))
}

func (x *site) login(password string) string {
	x.t.Helper()
	a := x.post("/api/login", js(map[string]string{"password": password}), "")
	if a.status != 200 || a.cookie == nil {
		x.t.Fatalf("login: %d %s", a.status, a.text)
	}
	return a.cookie.Value
}

func (x *site) state(cookie string) string {
	x.t.Helper()
	a := x.do(x.req("GET", "/api/session", "", cookie))
	s, _ := a.body["state"].(string)
	if s == "" {
		s = a.code()
	}
	return s
}

func js(v any) string {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(data)
}
