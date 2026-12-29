package mgmt

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"testing"
	"time"
)

const (
	fakeRecord = "00112233445566778899aabbccddeeff"
	// Made up: the form of a hash, of no password.
	fakeSalt = "fakeSaltfakeSalt"
)

var fakeHash = "$6$rounds=5000$" + fakeSalt + "$" + strings.Repeat("x", 85) + "/"

// linuxHost is a Linux board: the fake router with SegAP's accounts.
type linuxHost struct {
	*fakeHost
	users LinuxUsers
	sets  []LinuxPasswd
	err   error
}

func newLinuxHost() *linuxHost {
	return &linuxHost{fakeHost: newFakeHost(), users: LinuxUsers{Record: fakeRecord,
		Segapd: LinuxUser{State: "set", N: 3, By: "board", At: 1765300000000}, Mgmt: LinuxUser{State: "missing"}}}
}

func (h *linuxHost) LinuxUsers() LinuxUsers {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.users
}

func (h *linuxHost) SetLinuxPasswd(p LinuxPasswd, until time.Time) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.sets = append(h.sets, p)
	if h.err != nil {
		return h.err
	}
	h.users.Segapd = LinuxUser{State: "set", N: p.IfN + 1, By: "server", At: 1765300001000, Op: p.Op}
	return nil
}

// connect enrolls h with a fake server and returns the connection after hello and welcome.
func connect(t *testing.T, h Host) (*Conn, msg, *logCapture) {
	t.Helper()
	fs := newFakeServer(t, false)
	logs := &logCapture{}
	a, _ := newAgent(h, logs, &Dialer{Timeout: 5 * time.Second})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go a.Run(ctx)
	if _, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "K7Q2-M9XD-4H"}); err != nil {
		t.Fatal(err)
	}
	c := fs.next(t)
	hello := read(t, c, "hello", nil)
	if err := c.WriteText([]byte(`{"t":"welcome","deviceId":"dev-1","name":"Pi","time":1,"telemetry":{"intervalS":3600,"watchIntervalS":5,"location":false}}`)); err != nil {
		t.Fatal(err)
	}
	return c, hello, logs
}

func hasCap(hello msg, name string) bool {
	caps, _ := hello["caps"].([]any)
	for _, c := range caps {
		if c == name {
			return true
		}
	}
	return false
}

func passwdArgs(over map[string]any) map[string]any {
	a := map[string]any{"user": UserSegapd, "hash": fakeHash, "op": "op-1", "record": fakeRecord, "ifN": 3}
	for k, v := range over {
		a[k] = v
	}
	return a
}

// userOf is account name in m's linuxUsers (an answer's data, a refusal's details or an event's data).
func userOf(t *testing.T, m any, name string) map[string]any {
	t.Helper()
	d, _ := m.(map[string]any)
	l, _ := d["linuxUsers"].(map[string]any)
	u, ok := l[name].(map[string]any)
	if !ok || l["record"] != fakeRecord {
		t.Fatalf("no report in %v", m)
	}
	return u
}

func TestRoutersKnowNothingOfLinuxUsers(t *testing.T) {
	a, _ := newAgent(newFakeHost(), &logCapture{}, nil)
	hello := Hello(1, a.Host.Device(), a.Version, "ab")
	if got := a.withLinuxUsers(&Settings{ServerURL: "https://segap-mgmt.example.ts.net"}, hello); !bytes.Equal(got, hello) {
		t.Fatalf("%s", got)
	}
	c, h, _ := connect(t, newFakeHost())
	if _, ok := h["linuxUsers"]; ok || hasCap(h, CapLinuxPasswd) {
		t.Fatalf("%v", h)
	}
	if m := call(t, c, "linux.passwd.set", passwdArgs(nil), 5000, nil); errCode(m) != CodeUnknownOp {
		t.Fatalf("%v", m)
	}
}

func TestLinuxPasswordFromTheServer(t *testing.T) {
	h := newLinuxHost()
	c, hello, logs := connect(t, h)
	if !hasCap(hello, CapLinuxPasswd) || !hasCap(hello, "config") {
		t.Fatalf("caps: %v", hello["caps"])
	}
	if u := userOf(t, map[string]any(hello), UserSegapd); u["state"] != "set" || u["n"] != 3.0 || u["by"] != "board" || u["refused"] != nil {
		t.Fatalf("%v", u)
	}
	if u := userOf(t, map[string]any(hello), UserSegapMgmt); u["state"] != "missing" {
		t.Fatalf("%v", u)
	}
	m := call(t, c, "linux.passwd.set", passwdArgs(nil), 5000, nil)
	if u := userOf(t, m["data"], UserSegapd); m["ok"] != true || u["n"] != 4.0 || u["by"] != "server" || u["op"] != "op-1" {
		t.Fatalf("%v", m)
	}
	// The same request again (its answer was lost): answered, not carried out twice.
	m = call(t, c, "linux.passwd.set", passwdArgs(nil), 5000, nil)
	if userOf(t, m["data"], UserSegapd)["n"] != 4.0 {
		t.Fatalf("%v", m)
	}
	h.locked(func() {
		if len(h.sets) != 1 || h.sets[0].Hash != fakeHash || h.sets[0].IfN != 3 || h.sets[0].Record != fakeRecord {
			t.Fatalf("%v", h.sets)
		}
	})
	// An old change number, another record, an account the board doesn't have.
	for i, over := range []map[string]any{{"ifN": 3}, {"ifN": 4, "record": "ffeeddccbbaa99887766554433221100"}, {"user": UserSegapMgmt, "ifN": 0}} {
		over["op"] = fmt.Sprintf("old-%d", i)
		m = call(t, c, "linux.passwd.set", passwdArgs(over), 5000, nil)
		if errCode(m) != CodeConflict || userOf(t, m["error"].(map[string]any)["details"], UserSegapd)["n"] != 4.0 {
			t.Fatalf("%v: %v", over, m)
		}
	}
	h.locked(func() {
		if len(h.sets) != 1 {
			t.Fatalf("%v", h.sets)
		}
	})
	if strings.Contains(logs.text(), fakeSalt) {
		t.Fatal("a hash in the log")
	}
}

func TestLinuxPasswordArguments(t *testing.T) {
	h := newLinuxHost()
	c, _, _ := connect(t, h)
	tail := strings.Repeat("x", 85) + "/"
	for name, over := range map[string]map[string]any{
		"another user":  {"user": "root"},
		"no hash":       {"hash": nil},
		"not a hash":    {"hash": "secret password"},
		"yescrypt":      {"hash": "$y$j9T$" + fakeSalt + "$" + tail},
		"no rounds":     {"hash": "$6$" + fakeSalt + "$" + tail},
		"few rounds":    {"hash": "$6$rounds=4999$" + fakeSalt + "$" + tail},
		"many rounds":   {"hash": "$6$rounds=200001$" + fakeSalt + "$" + tail},
		"a wrong end":   {"hash": strings.TrimSuffix(fakeHash, "/") + "2"},
		"a line break":  {"hash": fakeHash + "\n"},
		"another line":  {"hash": fakeHash + "\nroot:x"},
		"a colon":       {"hash": strings.Replace(fakeHash, "xx", ":x", 1)},
		"no op":         {"op": ""},
		"no record":     {"record": ""},
		"no number":     {"ifN": nil},
		"half a number": {"ifN": 3.5},
		"below zero":    {"ifN": -1},
	} {
		if m := call(t, c, "linux.passwd.set", passwdArgs(over), 5000, nil); errCode(m) != CodeInvalid || strings.Contains(fmt.Sprint(m), fakeSalt) {
			t.Errorf("%s: %v", name, m)
		}
	}
	h.locked(func() {
		if len(h.sets) != 0 {
			t.Fatalf("%v", h.sets)
		}
	})
}

func TestLinuxPasswordFailuresNeverQuoteTheHash(t *testing.T) {
	h := newLinuxHost()
	c, _, logs := connect(t, h)
	for _, x := range []struct {
		err  error
		code string
	}{
		{errors.New("chpasswd: line 1: " + fakeHash), CodeFailed},
		{&OpError{Code: CodeUnavailable, Message: "helper: " + fakeHash, Details: fakeHash}, CodeUnavailable},
		{fmt.Errorf("under the lock: %w", ErrLinuxUserChanged), CodeConflict},
	} {
		h.locked(func() { h.err = x.err })
		m := call(t, c, "linux.passwd.set", passwdArgs(nil), 5000, nil)
		if errCode(m) != x.code || strings.Contains(fmt.Sprint(m), fakeSalt) {
			t.Fatalf("%v", m)
		}
	}
	p := LinuxPasswd{User: UserSegapd, Hash: fakeHash}
	if s := logs.text() + fmt.Sprintf("%v %+v %#v", p, p, p); strings.Contains(s, fakeSalt) {
		t.Fatal("a hash in the log")
	}
}

func TestLinuxUsersRefusedAndChangedWhileConnected(t *testing.T) {
	h := newLinuxHost()
	h.users.Segapd.Refused, h.users.Mgmt.Refused = RefusedOff, RefusedOff
	c, hello, _ := connect(t, h)
	if hasCap(hello, CapLinuxPasswd) || userOf(t, map[string]any(hello), UserSegapd)["refused"] != RefusedOff {
		t.Fatalf("%v", hello)
	}
	if m := call(t, c, "linux.passwd.set", passwdArgs(nil), 5000, nil); errCode(m) != CodeForbidden {
		t.Fatalf("%v", m)
	}
	event := func() map[string]any {
		for {
			if m := read(t, c, "evt", nil); m["kind"] == "linux.users.changed" {
				return userOf(t, m["data"], UserSegapd)
			}
		}
	}
	// The owner switches it on; then somebody changes the password on the board.
	h.locked(func() { h.users.Segapd.Refused, h.users.Mgmt.Refused = "", "" })
	if u := event(); u["refused"] != nil || u["n"] != 3.0 {
		t.Fatalf("%v", u)
	}
	h.locked(func() { h.users.Segapd = LinuxUser{State: "set", N: 4, By: "web", At: 1765300002000} })
	if u := event(); u["by"] != "web" || u["n"] != 4.0 {
		t.Fatalf("%v", u)
	}
	// The server's own change is in its answer, not in an event.
	var seen []msg
	if m := call(t, c, "linux.passwd.set", passwdArgs(map[string]any{"ifN": 4}), 5000, &seen); m["ok"] != true {
		t.Fatalf("%v", m)
	}
	h.locked(func() {
		h.users.Segapd, h.users.Mgmt = LinuxUser{Refused: RefusedHelper}, LinuxUser{Refused: RefusedHelper}
	})
	if u := event(); u["refused"] != RefusedHelper || u["state"] != nil {
		t.Fatalf("%v", u)
	}
	for _, m := range seen {
		if m["kind"] == "linux.users.changed" {
			t.Fatalf("%v", m)
		}
	}
	if m := call(t, c, "linux.passwd.set", passwdArgs(map[string]any{"ifN": 5, "op": "op-2"}), 5000, nil); errCode(m) != CodeUnavailable {
		t.Fatalf("%v", m)
	}
}

func TestServerIsSafe(t *testing.T) {
	own := func() ([]net.Addr, error) {
		return []net.Addr{&net.IPNet{IP: net.IPv4(192, 0, 2, 7), Mask: net.CIDRMask(24, 32)}}, nil
	}
	for url, want := range map[string]bool{
		"https://segap-mgmt.example.ts.net": true, "http://segap-mgmt.example.ts.net": false, "http://192.0.2.8:8088": false,
		"http://localhost:8080": true, "http://127.0.0.1:8080": true, "http://[::1]:8080": true, "http://192.0.2.7:8080": true,
		"http://localhost.example.net": false, "": false,
	} {
		if got := serverIsSafe(url, own); got != want {
			t.Errorf("%q: %v", url, got)
		}
	}
	// Without HTTPS the report says why, but never over a reason of the board's own.
	h := newLinuxHost()
	h.users.Mgmt.Refused = RefusedOff
	a, _ := newAgent(h, &logCapture{}, nil)
	var m struct {
		Caps  []string   `json:"caps"`
		Users LinuxUsers `json:"linuxUsers"`
	}
	if err := json.Unmarshal(a.withLinuxUsers(&Settings{ServerURL: "http://segap-mgmt.example.ts.net"}, Hello(1, Device{}, "1", "")), &m); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.Join(m.Caps, " "), CapLinuxPasswd) || m.Users.Segapd.Refused != RefusedHTTP || m.Users.Mgmt.Refused != RefusedOff {
		t.Fatalf("%+v", m)
	}
}
