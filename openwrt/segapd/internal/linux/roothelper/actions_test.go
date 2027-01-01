package roothelper

import (
	"encoding/json"
	"net/netip"
	"os"
	"strings"
	"testing"
	"time"
)

var (
	root   = peer{0}
	segapd = peer{990}
)

func (w *world) ask(p peer, action string, params any) (answer, string) {
	w.t.Helper()
	data, err := json.Marshal(params)
	if err != nil {
		w.t.Fatal(err)
	}
	line, _ := json.Marshal(request{action, data})
	a := w.h.handle(p, line)
	if a.Error != nil {
		return a, a.Error.Code
	}
	return a, ""
}

func (w *world) check(p peer, user, password, from string) string {
	_, c := w.ask(p, "password_check", checkParams{user, password, from})
	return c
}

func (w *world) set(p peer, s Set) string {
	_, c := w.ask(p, "password_set", s)
	return c
}

func TestWhatDoesNotLookLikeARequest(t *testing.T) {
	w := newWorld(t)
	secret := "1234567890123"
	for line, want := range map[string]string{
		``:                              CodeRequest,
		`{`:                             CodeRequest,
		`[]`:                            CodeRequest,
		`{"action":"password_state"} x`: CodeRequest,
		`{"action":"password_state","params":{}}`:   CodeRequest,
		`{"action":"password_state","argv":["id"]}`: CodeRequest,
		`{"action":""}`:                                 CodeAction,
		`{"action":"run","params":["id"]}`:              CodeAction,
		`{"action":"unit_start","params":"ssh.socket"}`: CodeAction,
		`{"action":"password_check"}`:                   CodeRequest,
		`{"action":"password_check","params":{"user":"segapduser","password":` + secret + `,"from":"cable"}}`: CodeRequest,
		`{"action":"password_check","params":{"user":"root","password":"x","from":"cable"}}`:                  CodeRequest,
		`{"action":"password_check","params":{"user":"segapduser","password":"x","from":""}}`:                 CodeRequest,
		`{"action":"password_check","params":{"user":"segapduser","password":"x","from":"cable","shell":1}}`:  CodeRequest,
	} {
		a := w.h.handle(root, []byte(line))
		data, _ := json.Marshal(a)
		if a.Error == nil || a.Error.Code != want || strings.Contains(string(data), secret) {
			t.Errorf("%s: %s", line, data)
		}
	}
	if len(w.runs) != 0 || strings.Contains(strings.Join(w.logs, "\n"), secret) {
		t.Errorf("%v %v", w.runs, w.logs)
	}
	if a := w.h.handle(segapd, []byte(`{"action":"password_state"}`)); a.Error != nil {
		t.Errorf("%+v", a)
	}
}

// segapd asks for the state every 2 s: a card that can't be written fills no journal.
func TestAFailingStateIsLoggedOnce(t *testing.T) {
	w := newWorld(t)
	block := w.dir + "/state/passwd.json.tmp"
	ask := func() answer { return w.h.handle(segapd, []byte(`{"action":"password_state"}`)) }
	fail := func(times int) {
		t.Helper()
		if err := os.MkdirAll(block+"/x", 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < times; i++ {
			w.otherProgram(pw1) // something to write down
			if a := ask(); a.Error == nil || a.Error.Code != CodeFailed {
				t.Fatalf("%+v", a)
			}
		}
		if err := os.RemoveAll(block); err != nil {
			t.Fatal(err)
		}
	}
	w.state()
	fail(10)
	if len(w.logs) != 1 || !strings.Contains(w.logs[0], "can't store the record") {
		t.Fatalf("%q", w.logs)
	}
	if a := ask(); a.Error != nil {
		t.Fatalf("%+v", a)
	}
	fail(10)
	if len(w.logs) != 2 {
		t.Errorf("failing again: %q", w.logs)
	}
	// The same with a damaged record: that it was replaced is said when it was.
	w.write("state/passwd.json", "{")
	fail(10)
	if len(w.logs) != 2 {
		t.Errorf("a damaged record: %q", w.logs)
	}
	w.state()
	if len(w.logs) != 3 || !strings.Contains(w.logs[2], "A new one is made") {
		t.Errorf("%q", w.logs)
	}
}

func TestWhatSegapdMayNotAsk(t *testing.T) {
	w := newWorld(t)
	w.manager()
	for _, user := range []string{Segapd, Manager} {
		if _, err := w.pw.SetPlain(user, pw1, ByBoard, nil); err != nil {
			t.Fatal(err)
		}
	}
	rec := w.state().Record
	runs := len(w.runs)
	for name, c := range map[string]string{
		"check at the cable":      w.check(segapd, Segapd, pw1, FromCable),
		"check the other account": w.check(segapd, Manager, pw1, "192.0.2.1"),
		"set at the console":      w.set(segapd, Set{User: Segapd, By: ByConsole, Password: pw2, Old: pw1, From: FromCable}),
		"set the other account":   w.set(segapd, Set{User: Manager, By: ByWeb, Password: pw2, Old: pw1, From: "192.0.2.1"}),
	} {
		if c != CodeForbidden {
			t.Errorf("%s: %q", name, c)
		}
	}
	h := sha(pw2, "serversalt000001")
	for name, s := range map[string]Set{
		"as the board":            {User: Segapd, By: ByBoard, Password: pw2},
		"as nobody":               {User: Segapd, Password: pw2},
		"the web with a hash":     {User: Segapd, By: ByWeb, Hash: h, From: "192.0.2.1"},
		"the web, from the cable": {User: Segapd, By: ByWeb, Password: pw2, Old: pw1, From: FromCable},
		"the server, plain":       {User: Segapd, By: ByServer, Password: pw2, Hash: h, Op: "op-000001", Record: rec, N: 1},
		"another user":            {User: "root", By: ByServer, Hash: h, Op: "op-000001", Record: rec, N: 1},
		"two users":               {User: "segapduser:x\nroot", By: ByServer, Hash: h, Op: "op-000001", Record: rec, N: 1},
	} {
		if c := w.set(segapd, s); c != CodeRequest {
			t.Errorf("%s: %q", name, c)
		}
	}
	if len(w.runs) != runs {
		t.Errorf("ran %v", w.runs[runs:])
	}
	if c := w.set(segapd, Set{User: Manager, By: ByServer, Hash: h, Op: "op-000001", Record: rec, N: 1}); c != "" {
		t.Errorf("the server's: %q", c)
	}
	if c := w.check(root, Manager, pw2, FromCable); c != "" {
		t.Errorf("the console's check: %q", c)
	}
}

func TestLoginsAreCountedPerSource(t *testing.T) {
	w := newWorld(t)
	if c := w.check(segapd, Segapd, pw1, "192.0.2.1"); c != CodeNone {
		t.Errorf("without a password: %q", c)
	}
	if c := w.check(root, Manager, pw1, FromCable); c != CodeMissing {
		t.Errorf("without the account: %q", c)
	}
	if _, err := w.pw.SetPlain(Segapd, pw1, ByBoard, nil); err != nil {
		t.Fatal(err)
	}
	a, c := w.ask(segapd, "password_check", checkParams{Segapd, pw1, "2001:db8:1:2::1"})
	if acc, ok := a.Result.(Account); c != "" || !ok || acc.N != 1 {
		t.Fatalf("%+v", a)
	}
	for i := 0; i < 5; i++ {
		// One device has a whole /64, and a zero byte hides nothing.
		if c := w.check(segapd, Segapd, pw1+"\x00"+pw1, "2001:db8:1:2::"+string(rune('1'+i))); c != CodeWrong {
			t.Fatalf("%d: %q", i, c)
		}
	}
	if c := w.check(segapd, Segapd, pw1, "2001:db8:1:2:ffff::9"); c != CodeWait {
		t.Errorf("the same /64: %q", c)
	}
	if c := w.check(segapd, Segapd, pw1, "2001:db8:1:3::1"); c != "" {
		t.Errorf("another /64: %q", c)
	}
	if c := w.check(root, Segapd, pw1, FromCable); c != "" {
		t.Errorf("the cable: %q", c)
	}
	if c := w.check(segapd, Segapd, pw1, "::ffff:192.0.2.7"); c != "" {
		t.Errorf("IPv4 in IPv6: %q", c)
	}
	// Only their logins are kept, not the tries.
	if s := w.read("state/passwd.json"); !strings.Contains(s, `"known":{"192.0.2.7":1800000000,"2001:db8:1:2::/64":1800000000,"2001:db8:1:3::/64":1800000000}`) {
		t.Error(s)
	}
	for _, l := range w.logs {
		if strings.Contains(l, pw1) {
			t.Errorf("in the log: %s", l)
		}
	}
	// With the web's checks used up by strangers, the cable and a known address still get in.
	w.pass(time.Minute)
	for i := 0; i < 30; i++ {
		w.check(segapd, Segapd, "wrong password", "198.51.100."+string(rune('0'+i/10))+string(rune('0'+i%10)))
	}
	w.pass(time.Second)
	for i := 0; i < 30; i++ {
		w.check(segapd, Segapd, "wrong password", "203.0.113."+string(rune('1'+i%9)))
	}
	if c := w.check(segapd, Segapd, pw1, "203.0.113.200"); c != CodeWait {
		t.Errorf("a stranger: %q", c)
	}
	if c := w.check(root, Segapd, pw1, FromCable); c != "" {
		t.Errorf("the cable with the web used up: %q", c)
	}
	if c := w.check(segapd, Segapd, pw1, "192.0.2.7"); c != "" {
		t.Errorf("a known address with the web used up: %q", c)
	}
	w.pass(31 * 24 * time.Hour)
	if yes, err := w.pw.known("192.0.2.7"); yes || err != nil {
		t.Errorf("known for ever: %v", err)
	}
}

// In a network of the board's own all devices share the /64, and every interface has the same link-local one: a device
// that guesses there must not keep the owner out, and doesn't count as known because the owner logged in.
func TestAGuesserInTheBoardsOwnNetwork(t *testing.T) {
	for name, a := range map[string]struct{ owner, guesser string }{
		"link-local":                          {"fe80::1111%br0", "fe80::2222%br0"},
		"the same address, another interface": {"fe80::1111%br0", "fe80::1111%wlan0"},
		"the upstream network's /64":          {"2001:db8:1:2::1111", "2001:db8:1:2::2222"},
	} {
		w := newWorld(t)
		w.own = []netip.Addr{netip.MustParseAddr("192.0.2.9"), netip.MustParseAddr("fe80::9"), netip.MustParseAddr("2001:db8:1:2::9")}
		if _, err := w.pw.SetPlain(Segapd, pw1, ByBoard, nil); err != nil {
			t.Fatal(err)
		}
		if c := w.check(segapd, Segapd, pw1, a.owner); c != "" {
			t.Fatalf("%s: %q", name, c)
		}
		for i := 0; i < 5; i++ {
			if c := w.check(segapd, Segapd, pw2, a.guesser); c != CodeWrong {
				t.Fatalf("%s: %d: %q", name, i, c)
			}
		}
		if c := w.check(segapd, Segapd, pw1, a.guesser); c != CodeWait {
			t.Errorf("%s: the guesser: %q", name, c)
		}
		if c := w.check(segapd, Segapd, pw1, a.owner); c != "" {
			t.Errorf("%s: the owner: %q", name, c)
		}
		if yes, err := w.pw.known(a.guesser); yes || err != nil {
			t.Errorf("%s: the guesser is known: %v", name, err)
		}
		if yes, err := w.pw.known(a.owner); !yes || err != nil {
			t.Errorf("%s: the owner isn't known: %v", name, err)
		}
	}
	w := newWorld(t)
	for from, want := range map[string]string{
		"2001:db8:1:2::5":               "2001:db8:1:2::/64", // not the board's own
		"2001:db8:1:2::5%br0":           "2001:db8:1:2::/64",
		"fe80::5%an-interface-too-long": "",
		"fe80::5%br0\nroot logged in":   "",
		"fe80::5%br 0":                  "",
		"fe80::5":                       "fe80::5",
		"::ffff:192.0.2.7":              "192.0.2.7",
	} {
		got, err := w.h.source(from)
		if got != want || (err == nil) != (want != "") {
			t.Errorf("%q: %q %v", from, got, err)
		}
	}
	found := false
	for _, a := range ownAddresses() {
		found = found || a.IsLoopback()
	}
	if !found {
		t.Errorf("the system's addresses: %v", ownAddresses())
	}
}

func TestKnownAddressesHaveALimit(t *testing.T) {
	w := newWorld(t)
	for i := 0; i < maxKnown+5; i++ {
		w.pass(time.Second)
		if err := w.pw.remember("192.0.2." + string(rune('a'+i))); err != nil {
			t.Fatal(err)
		}
	}
	r, err := w.pw.load()
	if err != nil || len(r.Known) != maxKnown || r.Known["192.0.2."+string(rune('a'))] != 0 || r.Known["192.0.2."+string(rune('a'+maxKnown+4))] == 0 {
		t.Errorf("%v %v", r.Known, err)
	}
	before := w.read("state/passwd.json")
	w.pass(time.Hour)
	if err := w.pw.remember("192.0.2." + string(rune('a'+maxKnown))); err != nil || w.read("state/passwd.json") != before {
		t.Error("written again within a day")
	}
}

func TestAChangeOnTheWebPageAndTheConsole(t *testing.T) {
	w := newWorld(t)
	web := func(old, pw string) string {
		return w.set(segapd, Set{User: Segapd, By: ByWeb, Password: pw, Old: old, From: "192.0.2.1"})
	}
	if c := w.set(root, Set{User: Segapd, By: ByConsole, Password: pw1, From: FromCable}); c != CodeNone {
		t.Errorf("the first one over the cable: %q", c)
	}
	if c := web("", "short"); c != CodeRule {
		t.Errorf("short: %q", c)
	}
	if c := web("", pw1); c != "" {
		t.Errorf("the first one: %q", c)
	}
	if c := web("", pw2); c != CodeOldNeeded {
		t.Errorf("without the present one: %q", c)
	}
	if c := web(pw2, pw2); c != CodeWrong {
		t.Errorf("with a wrong one: %q", c)
	}
	if c := web(pw1, pw2); c != "" {
		t.Errorf("with the right one: %q", c)
	}
	if c := w.set(root, Set{User: Segapd, By: ByConsole, Password: pw1, Old: pw2, From: FromCable}); c != "" {
		t.Errorf("over the cable: %q", c)
	}
	if a := w.state().Users[Segapd]; a.N != 3 || a.By != ByConsole {
		t.Errorf("%+v", a)
	}
	// Wrong tries at a change count like those at the login.
	for i := 0; i < 5; i++ {
		web(pw2, pw2)
	}
	if c := w.check(segapd, Segapd, pw1, "192.0.2.1"); c != CodeWait {
		t.Errorf("after five wrong ones: %q", c)
	}
	// Changed between the check and the change.
	seen := w.state().Users[Segapd]
	w.otherProgram(pw2)
	if _, err := w.pw.SetPlain(Segapd, pw1, ByWeb, &seen); code(err) != CodeConflict {
		t.Errorf("%v", err)
	}
	for _, s := range append(w.logs, w.runs...) {
		if strings.Contains(s, pw1) || strings.Contains(s, pw2) || strings.Contains(s, "$6$") {
			t.Errorf("a secret in the log or on a command line: %s", s)
		}
	}
}
