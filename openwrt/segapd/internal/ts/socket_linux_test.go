package ts

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// gnu is a device with Debian's ln and mv. BusyBox's, where these tests run as a rule, don't know -P (they never follow a link anyway)
// and move a name over another one of the same file, which Debian's mv refuses. Where GNU's are, they are used.
type gnu struct{ system.Real }

func (g gnu) Exec(argv ...string) error {
	if v, _ := g.Real.Query(argv[0], "--version"); strings.Contains(v, "coreutils") {
		return g.Real.Exec(argv...)
	}
	from, to := argv[len(argv)-2], argv[len(argv)-1]
	switch argv[0] {
	case "ln":
		if argv[1] != "-P" {
			return errors.New("ln without -P")
		}
		_ = os.Remove(to)
		return os.Link(from, to)
	case "mv":
		a, err := os.Lstat(from)
		if err != nil {
			return err
		}
		if b, err := os.Lstat(to); err == nil && os.SameFile(a, b) {
			return fmt.Errorf("mv: '%s' and '%s' are the same file", from, to)
		}
		return os.Rename(from, to)
	}
	return g.Real.Exec(argv...)
}

// A node's Tailscale can write in the folder of its socket. With real files: a link there leads segapd to no other node, and once
// segapd has the socket, nothing in that folder changes which one it is.
func TestTheSocketOfANodeIsItsOwn(t *testing.T) {
	dir := t.TempDir()
	listen := func(path string) net.Listener {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		l, err := net.Listen("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		return l
	}
	m := New(gnu{}, Paths{RunDir: dir, Runner: "x"}, nil)
	spec := render.TsNode{RunDir: dir + "/g1", Socket: m.Paths.socket("g1"), OwnSocket: m.Paths.daemonSocket("g1")}
	other := listen(dir + "/g2/own/tailscaled.sock")
	defer other.Close()
	_ = os.MkdirAll(dir+"/g1/own", 0o700)
	if err := m.takeSocket(spec, false); err == nil {
		t.Error("there is none yet")
	}
	if err := os.Symlink(other.Addr().String(), spec.OwnSocket); err != nil {
		t.Fatal(err)
	}
	if err := m.takeSocket(spec, false); err == nil || system.Exists(m.Sys, spec.Socket) {
		t.Errorf("a link is taken: %v", err)
	}
	_ = os.Remove(spec.OwnSocket)
	mine := listen(spec.OwnSocket)
	mine.(*net.UnixListener).SetUnlinkOnClose(false)
	if err := m.takeSocket(spec, false); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(spec.OwnSocket)
	_ = os.Symlink(other.Addr().String(), spec.OwnSocket)
	if err := m.takeSocket(spec, false); err != nil {
		t.Error(err)
	}
	answers := func(when string, l net.Listener) {
		t.Helper()
		c, err := net.Dial("unix", spec.Socket)
		if err != nil {
			t.Errorf("%s: %v", when, err)
			return
		}
		defer c.Close()
		_ = l.(*net.UnixListener).SetDeadline(time.Now().Add(2 * time.Second))
		if _, err := l.Accept(); err != nil {
			t.Errorf("%s: another one answers: %v", when, err)
		}
		if system.Exists(m.Sys, spec.RunDir+"/socket") {
			t.Errorf("%s: a third name is left", when)
		}
	}
	answers("a link there", mine)
	// It was silent for a moment, and the link is still there: that isn't taken, and the socket stays the one it was.
	if err := m.takeSocket(spec, true); err == nil {
		t.Error("a link is taken anew")
	}
	answers("a link there, anew", mine)
	// Silent, but the same one all the time: both names are one file. As often as you like, and also when a segapd was killed in between
	// and has left its name for it.
	_ = os.Remove(spec.OwnSocket)
	if err := os.Link(spec.Socket, spec.OwnSocket); err != nil {
		t.Fatal(err)
	}
	for _, left := range []bool{false, false, true} {
		if left {
			_ = os.Link(spec.OwnSocket, spec.RunDir+"/socket")
		}
		if err := m.takeSocket(spec, true); err != nil {
			t.Errorf("the same one (a name left: %v): %v", left, err)
		}
		answers("the same one", mine)
	}
	// Anew: a tailscaled that was started again has made another one.
	mine.Close()
	_ = os.Remove(spec.OwnSocket)
	if err := m.takeSocket(spec, true); err == nil {
		t.Error("it has made none yet")
	}
	next := listen(spec.OwnSocket)
	defer next.Close()
	_ = os.Link(spec.Socket, spec.RunDir+"/socket") // a segapd that was killed has left a name for the old one
	if err := m.takeSocket(spec, true); err != nil {
		t.Error(err)
	}
	answers("a new one", next)
}
