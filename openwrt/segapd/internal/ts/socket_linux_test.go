package ts

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// gnu is a device with Debian's ln. BusyBox's, where these tests run, doesn't know -P: it never follows a link anyway.
type gnu struct{ system.Real }

func (g gnu) Exec(argv ...string) error {
	if argv[0] == "ln" {
		if argv[1] != "-P" {
			return errors.New("ln without -P")
		}
		_ = os.Remove(argv[len(argv)-1])
		return os.Link(argv[len(argv)-2], argv[len(argv)-1])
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
	c, err := net.Dial("unix", spec.Socket)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = mine.(*net.UnixListener).SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := mine.Accept(); err != nil {
		t.Errorf("another one answers: %v", err)
	}
	// Anew: a tailscaled that was started again has made another one.
	mine.Close()
	_ = os.Remove(spec.OwnSocket)
	next := listen(spec.OwnSocket)
	defer next.Close()
	if err := m.takeSocket(spec, true); err != nil {
		t.Error(err)
	}
	if c, err := net.Dial("unix", spec.Socket); err != nil {
		t.Error(err)
	} else {
		c.Close()
	}
}
