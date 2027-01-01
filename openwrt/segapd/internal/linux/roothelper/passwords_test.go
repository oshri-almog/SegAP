package roothelper

import (
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
)

func TestTheRuleForANewPassword(t *testing.T) {
	for pw, ok := range map[string]bool{
		"123456789": false, "1234567890": true, strings.Repeat("a", 128): true, strings.Repeat("a", 129): false,
		"spaces and ~ signs:": true, "pässwörter-lang": false, "a line\nbreak here": false, "tab\there and more": false,
		"zero\x00byte here": false, "delete\x7fis no sign": false, "": false,
	} {
		if err := CheckRule(pw); (err == nil) != ok {
			t.Errorf("%q: %v", pw, err)
		}
	}
}

func TestTheOnlyFormOfAHash(t *testing.T) {
	x := strings.Repeat("a", 85) + "1"
	for h, ok := range map[string]bool{
		"$6$saltsaltsaltsalt$" + x:                       true,
		"$6$rounds=5000$saltsaltsaltsalt$" + x:           true,
		"$6$rounds=25000$saltsalt$" + x:                  true,
		"$6$rounds=200000$saltsaltsaltsalt$" + x:         true,
		"$6$rounds=4999$saltsaltsaltsalt$" + x:           false,
		"$6$rounds=200001$saltsaltsaltsalt$" + x:         false,
		"$6$rounds=05000$saltsaltsaltsalt$" + x:          false,
		"$6$rounds=$saltsaltsaltsalt$" + x:               false,
		"$6$rounds=5000$salt$" + x:                       false,
		"$6$rounds=5000$saltsaltsaltsalt$" + x[1:] + "z": false,
		"$6$salt$" + x:                                   false,
		"$6$saltsaltsaltsalts$" + x:                      false,
		"$6$saltsaltsaltsalt$" + x + "1":                 false,
		"$6$saltsaltsaltsalt$" + x[1:]:                   false,
		"$6$saltsaltsaltsalt$" + x[1:] + "z":             false, // no such last character
		"$6$saltsaltsaltsalt$" + x + "\n":                false,
		"\n$6$saltsaltsaltsalt$" + x:                     false,
		"$6$saltsaltsaltsalt$" + x + ":0:":               false,
		"$6$salt:saltsaltsal$" + x:                       false,
		"$5$saltsaltsaltsalt$" + x:                       false,
		"$y$j9T$saltsaltsaltsalt$" + x:                   false,
		"plain text password":                            false,
		"!":                                              false,
		"":                                               false,
	} {
		if hashOK(h) != ok {
			t.Errorf("%q: %v", h, !ok)
		}
		// The management agent wants the rounds written out, and has the same limits.
		if agent := ok && strings.Contains(h, "rounds="); mgmt.LinuxHashOK(h) != agent {
			t.Errorf("the agent: %q: %v", h, !agent)
		}
	}
}

func TestTheRecordFollowsEveryChange(t *testing.T) {
	w := newWorld(t)
	first := w.state()
	if a := first.Users[Segapd]; a != (Account{State: StateNone}) || !first.Server || len(first.Record) != 32 {
		t.Fatalf("%+v", first)
	}
	if a := first.Users[Manager]; a != (Account{State: StateMissing}) {
		t.Fatalf("%+v", a)
	}
	rep, err := w.pw.SetPlain(Segapd, pw1, ByBoard, nil)
	if err != nil {
		t.Fatal(err)
	}
	if a := rep.Users[Segapd]; a != (Account{State: StateSet, N: 1, By: ByBoard, At: w.now.UnixMilli()}) || rep.Record != first.Record {
		t.Fatalf("%+v", rep)
	}
	if w.state().Users[Segapd].N != 1 {
		t.Error("looking changes the number")
	}
	// Plain passwd, by somebody with sudo.
	w.pass(time.Hour)
	w.otherProgram(pw2)
	if a := w.state().Users[Segapd]; a != (Account{State: StateSet, N: 2, By: ByBoard, At: w.now.UnixMilli()}) {
		t.Fatalf("after passwd: %+v", a)
	}
	// usermod -L
	w.field("shadow", Segapd, 1, "!"+w.hash(pw2))
	if a := w.state().Users[Segapd]; a.State != StateNone || a.N != 3 {
		t.Fatalf("after locking: %+v", a)
	}
	// The record goes: another number, so that nothing old matches.
	if err := os.Remove(w.dir + "/state/passwd.json"); err != nil {
		t.Fatal(err)
	}
	if rep := w.state(); rep.Record == first.Record || !rep.Server {
		t.Fatalf("%+v", rep)
	}
}

func TestAPasswordFromTheServer(t *testing.T) {
	w := newWorld(t)
	rep := w.state()
	h1, h2 := sha(pw1, "serversalt000001"), sha(pw2, "serversalt000002")
	set := func(hash, op, record string, n int) string {
		_, err := w.pw.SetHash(Segapd, hash, op, record, n)
		return code(err)
	}
	if c := set(h1, "op-000001", rep.Record, 0); c != "" {
		t.Fatal(c)
	}
	a := w.state().Users[Segapd]
	if a != (Account{State: StateSet, N: 1, By: ByServer, At: w.now.UnixMilli(), Op: "op-000001"}) {
		t.Fatalf("%+v", a)
	}
	runs := len(w.runs)
	if c := set(h1, "op-000001", rep.Record, 0); c != "" || len(w.runs) != runs || w.state().Users[Segapd] != a {
		t.Errorf("the same request after a lost answer: %q, %v", c, w.runs[runs:])
	}
	for name, c := range map[string]string{
		"an old number":        set(h2, "op-000002", rep.Record, 0),
		"another record":       set(h2, "op-000002", strings.Repeat("0", 32), 1),
		"the same op, changed": set(h2, "op-000001", rep.Record, 0),
	} {
		if c != CodeConflict {
			t.Errorf("%s: %q", name, c)
		}
	}
	if c := set(h2, "an op", rep.Record, 1); c != CodeRequest {
		t.Errorf("a bad op: %q", c)
	}
	if c := set(pw1, "op-000002", rep.Record, 1); c != CodeHash {
		t.Errorf("no hash: %q", c)
	}
	// Changed with passwd and nobody looked since: the helper looks before it compares.
	w.otherProgram(pw2)
	if c := set(h1, "op-000003", rep.Record, 1); c != CodeConflict {
		t.Errorf("after plain passwd: %q", c)
	}
	if c := set(h1, "op-000003", rep.Record, 2); c != "" {
		t.Errorf("with the new number: %q", c)
	}
	if err := w.pw.AllowServer(false); err != nil {
		t.Fatal(err)
	}
	if c := set(h2, "op-000004", rep.Record, 3); c != CodeServerOff || w.state().Server {
		t.Errorf("switched off: %q", c)
	}
	if _, err := w.pw.SetPlain(Segapd, pw2, ByBoard, nil); err != nil {
		t.Errorf("the board itself, switched off: %v", err)
	}
}

// The helper ends right after chpasswd, or can't write the record then: the server must still learn that its password is
// in place. It goes by the request's name in the next report.
func TestAServersPasswordWhoseRecordWasCutOff(t *testing.T) {
	h1, h2 := sha(pw1, "serversalt000001"), sha(pw2, "serversalt000002")
	for name, first := range map[string]func(w *world, record string){
		"somebody looks first": func(w *world, _ string) { w.state() },
		"the same request again": func(w *world, record string) {
			if _, err := w.pw.SetHash(Segapd, h1, "op-000001", record, 0); err != nil {
				t.Errorf("the same request again: %v", err)
			}
		},
	} {
		w := newWorld(t)
		rep := w.state()
		block := w.dir + "/state/passwd.json.tmp"
		w.cut = func() {
			if err := os.MkdirAll(block+"/x", 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := w.pw.SetHash(Segapd, h1, "op-000001", rep.Record, 0); err == nil {
			t.Fatalf("%s: the record was written", name)
		}
		w.cut = nil
		if err := os.RemoveAll(block); err != nil {
			t.Fatal(err)
		}
		runs := len(w.runs)
		w.pass(time.Minute)
		first(w, rep.Record)
		if a := w.state().Users[Segapd]; a != (Account{State: StateSet, N: 1, By: ByServer, At: w.now.UnixMilli(), Op: "op-000001"}) {
			t.Errorf("%s: %+v", name, a)
		}
		if len(w.runs) != runs {
			t.Errorf("%s: set again", name)
		}
		// The note is used up, and a later change on the board is the board's.
		w.otherProgram(pw2)
		if a := w.state().Users[Segapd]; a.N != 2 || a.By != ByBoard || a.Op != "" {
			t.Errorf("%s: %+v", name, a)
		}
		if _, err := w.pw.SetHash(Segapd, h1, "op-000001", rep.Record, 0); code(err) != CodeConflict {
			t.Errorf("%s: an old request comes through: %v", name, err)
		}
	}

	// Nothing was written down before: a hash that is stored already is done, with the old number and with the new one.
	for _, n := range []int{0, 1} {
		w := newWorld(t)
		rep := w.state()
		w.field("shadow", Segapd, 1, h1)
		if a := w.state().Users[Segapd]; a.By != ByBoard || a.N != 1 {
			t.Fatalf("%+v", a)
		}
		if _, err := w.pw.SetHash(Segapd, h1, "op-000001", strings.Repeat("0", 32), n); code(err) != CodeConflict {
			t.Errorf("%d: another record: %v", n, err)
		}
		rep, err := w.pw.SetHash(Segapd, h1, "op-000001", rep.Record, n)
		if a := rep.Users[Segapd]; err != nil || a.N != 1 || a.By != ByServer || a.Op != "op-000001" || len(w.runs) != 0 {
			t.Errorf("%d: %+v %v %v", n, a, err, w.runs)
		}
	}

	// Without a place for the note nothing is changed.
	w := newWorld(t)
	rep := w.state()
	if err := os.MkdirAll(w.dir+"/state/passwd.json.tmp/x", 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := w.pw.SetHash(Segapd, h2, "op-000002", rep.Record, 0); err == nil || len(w.runs) != 0 {
		t.Errorf("%v %v", err, w.runs)
	}
}

func TestADamagedRecordSwitchesTheServerOff(t *testing.T) {
	for _, text := range []string{"", "{", "null", `{"server":true}`} {
		w := newWorld(t)
		old := w.state()
		w.write("state/passwd.json", text)
		if rep := w.state(); rep.Server || rep.Record == old.Record || len(rep.Record) != 32 {
			t.Errorf("%q: %+v", text, rep)
		}
		if w.state().Server || len(w.logs) != 1 {
			t.Errorf("%q: it doesn't stay off: %q", text, w.logs)
		}
	}
}

func TestAnAccountThatIsOpenElsewhereGetsNoPassword(t *testing.T) {
	set := func(change func(w *world)) string {
		w := newWorld(t)
		change(w)
		_, err := w.pw.SetPlain(Segapd, pw1, ByBoard, nil)
		if err != nil && len(w.runs) != 0 {
			t.Errorf("ran %v", w.runs)
		}
		return code(err)
	}
	for name, change := range map[string]func(w *world){
		"no expiry":             func(w *world) { w.expire(Segapd, "") },
		"expires later":         func(w *world) { w.expire(Segapd, "30000") },
		"day 0":                 func(w *world) { w.expire(Segapd, "0") },
		"a shell":               func(w *world) { w.field("passwd", Segapd, 6, "/bin/sh") },
		"a person's account":    func(w *world) { w.field("passwd", Segapd, 2, "1000") },
		"another name for root": func(w *world) { w.field("passwd", Segapd, 2, "0") },
	} {
		if c := set(change); c != CodeOpen {
			t.Errorf("%s: %q", name, c)
		}
	}
	if c := set(func(w *world) { w.expire(Segapd, "20000") }); c != "" {
		t.Errorf("expired later than day 1: %q", c)
	}
	if c := set(func(w *world) { w.now = time.Unix(1000, 0) }); c != "" {
		t.Errorf("a board that doesn't know the time: %q", c)
	}
}

func TestAFailedChangeSaysNothingSecret(t *testing.T) {
	w := newWorld(t)
	w.fail = "chpasswd: (line 1, user segapduser, " + pw1 + ") it failed"
	_, err := w.pw.SetPlain(Segapd, pw1, ByBoard, nil)
	if err == nil || strings.Contains(err.Error(), pw1) || !strings.Contains(err.Error(), "it failed") {
		t.Errorf("%v", err)
	}
	if a := w.state().Users[Segapd]; a.N != 0 || a.State != StateNone {
		t.Errorf("%+v", a)
	}
}

func TestAnotherProgramHoldsThePasswordFiles(t *testing.T) {
	w := newWorld(t)
	rep := w.state()
	h1 := sha(pw1, "serversalt000001")
	w.fail = "chpasswd: cannot lock /etc/passwd; try again later.\n"
	if _, err := w.pw.SetHash(Segapd, h1, "op-000001", rep.Record, 0); code(err) != CodeBusy {
		t.Errorf("a hash: %v", err)
	}
	// A plain password: PAM waits longer than a program may take.
	w.fail = ""
	w.pw.run = func(string, ...string) (string, int, error) { return "", 0, fmt.Errorf("%s %w", chpasswd, errNoEnd) }
	if _, err := w.pw.SetPlain(Segapd, pw1, ByBoard, nil); code(err) != CodeBusy {
		t.Errorf("a plain one: %v", err)
	}
	if a := w.state().Users[Segapd]; a != (Account{State: StateNone}) {
		t.Errorf("%+v", a)
	}
	// The same request later.
	w.pw.run = w.run
	if _, err := w.pw.SetHash(Segapd, h1, "op-000001", rep.Record, 0); err != nil {
		t.Error(err)
	}
}

func TestRootFollowsNoLinkAndWaitsForNoPipe(t *testing.T) {
	w := newWorld(t)
	w.state()
	w.write("victim", "untouched")
	dir := w.dir + "/state"
	for _, name := range []string{"passwd.json", "passwd.json.tmp", "lock"} {
		_ = os.Remove(dir + "/" + name)
		if err := os.Symlink(w.dir+"/victim", dir+"/"+name); err != nil {
			t.Fatal(err)
		}
		_, err := w.pw.SetPlain(Segapd, pw1, ByBoard, nil)
		if name != "passwd.json.tmp" && err == nil {
			t.Errorf("%s: a link is taken", name)
		}
		if w.read("victim") != "untouched" {
			t.Fatalf("%s: wrote through the link", name)
		}
		_ = os.Remove(dir + "/" + name)
	}
	_ = os.Remove(dir + "/passwd.json")
	mkfifo(t, dir+"/passwd.json")
	if _, err := w.pw.State(); err == nil {
		t.Error("a pipe is taken for the record")
	}
	_ = os.Remove(dir + "/passwd.json")

	// A folder others can write in, or a link to one.
	if err := os.Chmod(dir, 0o777); err != nil {
		t.Fatal(err)
	}
	if _, err := w.pw.State(); err == nil {
		t.Error("a folder that everybody can write in is taken")
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(dir, w.dir+"/real"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(w.dir+"/real", dir); err != nil {
		t.Fatal(err)
	}
	if _, err := w.pw.State(); err == nil {
		t.Error("a link to a folder is taken")
	}
}

func TestTheRecordIsForRootOnly(t *testing.T) {
	w := newWorld(t)
	w.state()
	for name, mode := range map[string]os.FileMode{"": 0o700, "/passwd.json": 0o600, "/lock": 0o600} {
		fi, err := os.Stat(w.dir + "/state" + name)
		if err != nil || fi.Mode().Perm() != mode {
			t.Errorf("%s: %v %v", name, fi, err)
		}
	}
	if _, err := w.pw.SetPlain(Segapd, pw1, ByBoard, nil); err != nil {
		t.Fatal(err)
	}
	f, _ := fields(w.pw.shadow, Segapd, 9)
	if s := w.read("state/passwd.json"); strings.Contains(s, f[1]) || strings.Contains(s, "$6$") || strings.Contains(s, pw1) {
		t.Errorf("the record holds a secret: %s", s)
	}
}
