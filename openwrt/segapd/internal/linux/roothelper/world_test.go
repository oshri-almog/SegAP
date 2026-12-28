package roothelper

import (
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// world is a made-up board: the two files, the system's two programs and a clock.
type world struct {
	t    *testing.T
	dir  string
	pw   *Passwords
	h    *Helper
	now  time.Time
	runs []string // the command lines
	logs []string
	salt int
	fail string // chpasswd fails and says this
	cut  func() // what happens right after chpasswd stored the password
	own  []netip.Addr
}

const (
	pw1 = "test-only-Password-1"
	pw2 = "test-only-Password-2"
)

// sha is a hash of the right form for a password. Its password can be read out of it: enough for the made-up programs.
func sha(password, salt string) string {
	x := fmt.Sprintf("%x", password)
	return "$6$rounds=5000$" + salt + "$" + x + strings.Repeat("z", 85-len(x)) + "/"
}

func newWorld(t *testing.T) *world {
	w := &world{t: t, dir: t.TempDir(), now: time.Unix(1800000000, 0)}
	w.write("passwd", "root:x:0:0:root:/root:/bin/bash\nsegapduser:x:990:990:SegAP:/nonexistent:/usr/sbin/nologin\n")
	w.write("shadow", "root:*:20000:0:99999:7:::\nsegapduser:!:20000::::::\n")
	w.expire(Segapd, "1")
	logf := func(f string, a ...any) { w.logs = append(w.logs, fmt.Sprintf(f, a...)) }
	w.pw = &Passwords{dir: w.dir + "/state", passwd: w.dir + "/passwd", shadow: w.dir + "/shadow", run: w.run,
		now: w.clock, logf: logf}
	w.h = newHelper(w.pw, w.clock, logf)
	w.h.own = func() []netip.Addr { return w.own }
	return w
}

func (w *world) clock() time.Time     { return w.now }
func (w *world) pass(d time.Duration) { w.now = w.now.Add(d) }

func (w *world) write(name, text string) {
	w.t.Helper()
	if err := os.WriteFile(filepath.Join(w.dir, name), []byte(text), 0o600); err != nil {
		w.t.Fatal(err)
	}
}

func (w *world) read(name string) string {
	data, _ := os.ReadFile(filepath.Join(w.dir, name))
	return string(data)
}

// field changes a field of a user's line in a file.
func (w *world) field(file, user string, i int, value string) {
	lines := strings.Split(w.read(file), "\n")
	for n, l := range lines {
		if f := strings.Split(l, ":"); f[0] == user {
			f[i] = value
			lines[n] = strings.Join(f, ":")
		}
	}
	w.write(file, strings.Join(lines, "\n"))
}

func (w *world) expire(user, day string) { w.field("shadow", user, 7, day) }
func (w *world) otherProgram(password string) {
	w.salt++
	w.field("shadow", Segapd, 1, w.hash(password))
}
func (w *world) hash(password string) string {
	return sha(password, fmt.Sprintf("saltsalt%04d", w.salt))
}

func (w *world) manager() {
	w.write("passwd", w.read("passwd")+"segapmanaguser:x:991:991::/nonexistent:/usr/sbin/nologin\n")
	w.write("shadow", w.read("shadow")+"segapmanaguser:!:20000:::::1:\n")
}

func (w *world) run(stdin string, argv ...string) (string, int, error) {
	line := strings.Join(argv, " ")
	w.runs = append(w.runs, line)
	switch {
	case argv[0] == chpasswd:
		if w.fail != "" {
			return w.fail, 1, nil
		}
		user, secret, _ := strings.Cut(strings.TrimSuffix(stdin, "\n"), ":")
		if len(argv) == 1 {
			w.salt++
			secret = w.hash(secret)
		}
		w.field("shadow", user, 1, secret)
		if w.cut != nil {
			w.cut()
		}
		return "", 0, nil
	case argv[0] == chkpwd && len(argv) == 3 && argv[2] == "nonull":
		f, err := fields(w.pw.shadow, argv[1], 9)
		if err != nil {
			return "", 0, err
		}
		password, _, ended := strings.Cut(stdin, "\x00")
		if !ended {
			w.t.Error("the password isn't ended by a zero byte")
		}
		p := strings.Split(f[1], "$")
		if len(p) == 5 && f[1] == sha(password, p[3]) {
			return "", 0, nil
		}
		return "", 7, nil
	}
	w.t.Errorf("runs %q", line)
	return "", 127, nil
}

func (w *world) state() Report {
	w.t.Helper()
	rep, err := w.pw.State()
	if err != nil {
		w.t.Fatal(err)
	}
	return rep
}

// code is an error's code, "" without an error.
func code(err error) string {
	if err == nil {
		return ""
	}
	if e, ok := err.(*Error); ok {
		return e.Code
	}
	return "not an Error: " + err.Error()
}
