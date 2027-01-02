package ts

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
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

// between is the device while two probes of one node are under way (segapd took the node down and up again in between): looked is called
// once, when the first has seen that the new name is a socket and hasn't moved it yet; linked says that a name was made since.
type between struct {
	gnu
	looked func()
	once   sync.Once
	linked chan struct{}
}

func (b *between) Exec(argv ...string) error {
	err := b.gnu.Exec(argv...)
	if argv[0] == "ln" {
		select {
		case b.linked <- struct{}{}:
		default:
		}
	}
	return err
}

func (b *between) Query(argv ...string) (string, error) {
	out, err := b.gnu.Query(argv...)
	if argv[0] == "stat" && argv[2] == "%F" {
		b.once.Do(b.looked)
	}
	return out, err
}

// The node puts a link to another node's socket in place of its own, again and again and at the worst moment. segapd's name never leads there.
func TestTheSocketIsExchangedMeanwhile(t *testing.T) {
	dir := t.TempDir()
	b := &between{linked: make(chan struct{}, 1)}
	m := New(b, Paths{RunDir: dir, Runner: "x"}, nil)
	spec := render.TsNode{RunDir: dir + "/g1", Socket: m.Paths.socket("g1"), OwnSocket: m.Paths.daemonSocket("g1")}
	own := filepath.Dir(spec.OwnSocket)
	var sockets []os.FileInfo
	for _, path := range []string{own + "/real", dir + "/g2/own/tailscaled.sock"} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		l, err := net.Listen("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		defer l.Close()
		f, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		sockets = append(sockets, f)
	}
	// put makes the real socket, or a link to the other one, the node's in one step.
	put := func(link bool) {
		_ = os.Remove(own + "/next")
		err := error(nil)
		if link {
			err = os.Symlink(dir+"/g2/own/tailscaled.sock", own+"/next")
		} else {
			err = os.Link(own+"/real", own+"/next")
		}
		if err == nil {
			err = os.Rename(own+"/next", spec.OwnSocket)
		}
		if err != nil {
			t.Error(err)
		}
	}
	leads := func(when string) {
		t.Helper()
		if f, err := os.Lstat(spec.Socket); err != nil || !os.SameFile(f, sockets[0]) {
			t.Fatalf("%s: segapd's name is another one's: %v %v", when, f, err)
		}
	}
	second := make(chan error, 1)
	b.looked = func() {
		put(true)
		select {
		case <-b.linked:
		default:
		}
		go func() { second <- m.takeSocket(spec, true) }()
		select {
		case <-b.linked: // it has made its name already, over the one that was looked at
		case <-time.After(300 * time.Millisecond):
		}
	}
	put(false)
	if err := m.takeSocket(spec, true); err != nil {
		t.Error(err)
	}
	leads("two at once")
	if err := <-second; err == nil {
		t.Error("the link is taken")
	}
	leads("two at once, afterwards")

	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		for link := false; ; link = !link {
			select {
			case <-stop:
				return
			default:
				put(link)
			}
		}
	}()
	for i := 0; i < 200; i++ {
		if i%3 == 0 {
			_ = os.Remove(spec.Socket) // as at a start
		}
		if err := m.takeSocket(spec, true); err == nil || system.Exists(m.Sys, spec.Socket) {
			leads("all the time")
		}
	}
	close(stop)
	<-done
}
