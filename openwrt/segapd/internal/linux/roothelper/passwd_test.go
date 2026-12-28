package roothelper

import (
	"errors"
	"os"
	"strings"
	"testing"
)

func (w *world) cli(input string, uid int, args ...string) (out string, err error) {
	w.t.Helper()
	r, wr, err := os.Pipe()
	if err != nil {
		w.t.Fatal(err)
	}
	_, _ = wr.WriteString(input)
	wr.Close()
	defer r.Close()
	var b, prompt strings.Builder
	err = passwd(args, uid, w.pw, r, &b, &prompt)
	if strings.Contains(b.String()+prompt.String(), "test-only") {
		w.t.Errorf("%v shows the password: %s", args, b.String())
	}
	return b.String(), err
}

func TestPasswdCommand(t *testing.T) {
	w := newWorld(t)
	for _, args := range [][]string{{"root"}, {"--server"}, {"--server", "maybe"}, {"segapduser", pw1}, {"--help"}} {
		if _, err := w.cli("", 0, args...); !errors.Is(err, errUsage) {
			t.Errorf("%v: %v", args, err)
		}
	}
	if _, err := w.cli(pw1+"\n", 1000); err == nil || !strings.Contains(err.Error(), "sudo") {
		t.Errorf("without root: %v", err)
	}
	for _, in := range []string{"", "\n", "short\n"} {
		if _, err := w.cli(in, 0); err == nil {
			t.Errorf("%q is taken", in)
		}
	}
	if _, err := w.cli(pw1+"\n", 0, Manager); code(err) != CodeMissing {
		t.Errorf("no such account: %v", err)
	}
	if out, _ := w.cli("", 0, "--status"); !strings.Contains(out, "segapduser       no password: this login is locked\nsegapmanaguser   no such user") {
		t.Error(out)
	}
	if out, err := w.cli(pw1+"\r\n", 0); err != nil || !strings.HasPrefix(out, "Set.") {
		t.Fatalf("%s %v", out, err)
	}
	if ok, err := w.pw.verify(Segapd, pw1); !ok || err != nil {
		t.Errorf("not the one that was typed: %v", err)
	}
	if _, err := w.cli("", 0, "--server", "off"); err != nil {
		t.Fatal(err)
	}
	out, err := w.cli("", 0, "--status")
	if err != nil || !strings.Contains(out, "segapduser       set on the board, ") || !strings.Contains(out, "server           can't set them") {
		t.Errorf("%s %v", out, err)
	}
	if _, err := w.cli("", 0, "--server", "on"); err != nil || !w.state().Server {
		t.Errorf("%v", err)
	}
}
