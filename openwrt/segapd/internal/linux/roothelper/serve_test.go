package roothelper

import (
	"bufio"
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
)

func mkfifo(t *testing.T, path string) {
	t.Helper()
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
}

// start serves the world's helper on a real socket.
func (w *world) start() (path string, stop func()) {
	w.t.Helper()
	path = w.dir + "/run/helper.sock"
	l, err := listen(path, w.pw.passwd)
	if err != nil {
		w.t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error)
	go func() { done <- w.h.serve(ctx, l, &callers{passwd: w.pw.passwd, open: map[uint32]int{}}) }()
	return path, func() {
		cancel()
		if err := <-done; err != nil {
			w.t.Error(err)
		}
	}
}

func needRoot(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root")
	}
}

func TestTheClientAndTheSocket(t *testing.T) {
	needRoot(t)
	w := newWorld(t)
	path, stop := w.start()
	c := Client{Path: path}
	rep, err := c.State()
	if err != nil || rep.Users[Segapd].State != StateNone || len(rep.Record) != 32 {
		t.Fatalf("%+v %v", rep, err)
	}
	if rep, err = c.Set(Set{User: Segapd, By: ByServer, Hash: sha(pw1, "serversalt000001"), Op: "op-000001", Record: rep.Record}); err != nil || rep.Users[Segapd].N != 1 {
		t.Fatalf("%+v %v", rep, err)
	}
	if acc, err := c.Check(Segapd, pw1, FromCable); err != nil || acc.N != 1 {
		t.Errorf("%+v %v", acc, err)
	}
	var e *Error
	if _, err := c.Check(Segapd, pw2, FromCable); !errors.As(err, &e) || e.Code != CodeWrong || e.TriesLeft != 4 {
		t.Errorf("%+v", err)
	}
	if _, err := listen(path, w.pw.passwd); err == nil {
		t.Error("a second helper takes the socket")
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o660 || fi.Sys().(*syscall.Stat_t).Gid != 990 || fi.Sys().(*syscall.Stat_t).Uid != 0 {
		t.Errorf("%v %v", fi, err)
	}
	conn, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_, _ = conn.Write([]byte(strings.Repeat("x", maxLine+10) + "\n"))
	if line, _ := bufio.NewReader(conn).ReadString('\n'); !strings.Contains(line, CodeRequest) {
		t.Errorf("too long: %q", line)
	}
	stop()
	if _, err := c.State(); !errors.Is(err, ErrNotRunning) {
		t.Errorf("stopped: %v", err)
	}
	// A socket that a crash left behind.
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	l.SetUnlinkOnClose(false)
	l.Close()
	if path, stop = w.start(); path != "" {
		stop()
	}
}

// TestCallers uses real processes of other users: the kernel's word counts, not the socket's mode.
func TestCallers(t *testing.T) {
	if path := os.Getenv("ROOTHELPER_TEST_SOCKET"); path != "" { // the other process
		if _, err := (Client{Path: path}).State(); err != nil {
			t.Fatal(err)
		}
		return
	}
	needRoot(t)
	w := newWorld(t)
	path, stop := w.start()
	defer stop()
	// Everybody may reach the socket: so only the check of the caller is left.
	for _, p := range []string{w.dir, w.dir + "/..", w.dir + "/run", path} {
		if err := os.Chmod(p, 0o777); err != nil {
			t.Fatal(err)
		}
	}
	exe := w.dir + "/test"
	data, err := os.ReadFile("/proc/self/exe")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe, data, 0o755); err != nil {
		t.Fatal(err)
	}
	as := func(uid, gid uint32) error {
		cmd := exec.Command(exe, "-test.run", "^TestCallers$")
		cmd.Dir = "/"
		cmd.Env = append(os.Environ(), "ROOTHELPER_TEST_SOCKET="+path)
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uid, Gid: gid}}
		out, err := cmd.CombinedOutput()
		if err != nil && !strings.Contains(string(out), ErrNotRunning.Error()) {
			t.Errorf("%d: %s", uid, out)
		}
		return err
	}
	if err := as(990, 990); err != nil {
		t.Errorf("segapduser: %v", err)
	}
	for _, id := range [][2]uint32{{65534, 990}, {991, 991}, {1000, 0}} {
		if as(id[0], id[1]) == nil {
			t.Errorf("user %d, group %d is let in", id[0], id[1])
		}
	}
	// The account is gone.
	w.write("passwd", "root:x:0:0:root:/root:/bin/bash\n")
	if as(990, 990) == nil {
		t.Error("a user that isn't segapduser any more is let in")
	}
}

func TestSegapdCannotUseUpTheConnections(t *testing.T) {
	w := newWorld(t)
	c := &callers{passwd: w.pw.passwd, open: map[uint32]int{}}
	n := 0
	for c.enter(990) {
		n++
	}
	if n != maxOpen || !c.enter(0) {
		t.Errorf("%d connections", n)
	}
	c.leave(990)
	if !c.enter(990) {
		t.Error("a free place isn't given again")
	}
}

func TestAProgramThatHangsOrIsMissing(t *testing.T) {
	out, exit, err := runProgram("in\n", "/bin/sh", "-c", "read x; echo $x; echo err >&2; exit 7")
	if out != "in\nerr\n" || exit != 7 || err != nil {
		t.Errorf("%q %d %v", out, exit, err)
	}
	if _, _, err := runProgram("secret", "/no/such/program"); err == nil || strings.Contains(err.Error(), "secret") {
		t.Errorf("%v", err)
	}
	if _, exit, err := runProgram(strings.Repeat("x", 1<<20), "/bin/true"); exit != 0 || err != nil {
		t.Errorf("input that nobody reads: %d %v", exit, err)
	}
}
