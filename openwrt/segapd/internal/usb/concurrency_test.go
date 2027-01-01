package usb

import (
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// lockedSys makes the fake safe for the manager's real goroutines (the router's system is).
type lockedSys struct {
	mu sync.Mutex
	f  *system.Fake
}

func (l *lockedSys) Query(argv ...string) (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.Query(argv...)
}
func (l *lockedSys) Exec(argv ...string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.Exec(argv...)
}
func (l *lockedSys) ExecInput(in string, argv ...string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.ExecInput(in, argv...)
}
func (l *lockedSys) ReadFile(p string) ([]byte, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.ReadFile(p)
}
func (l *lockedSys) WriteFile(p string, d []byte) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.WriteFile(p, d)
}
func (l *lockedSys) Remove(p string) error { l.mu.Lock(); defer l.mu.Unlock(); return l.f.Remove(p) }
func (l *lockedSys) ListDir(p string) ([]string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.ListDir(p)
}
func (l *lockedSys) MkdirAll(p string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.MkdirAll(p)
}
func (l *lockedSys) SpawnLow(argv ...string) (int, error) { return l.Spawn(argv...) }

func (l *lockedSys) Spawn(argv ...string) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.Spawn(argv...)
}
func (l *lockedSys) Readlink(p string) (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.Readlink(p)
}

func (l *lockedSys) TcDrop(dev string) (bool, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.TcDrop(dev)
}
func (l *lockedSys) SetTcDrop(dev string, on bool) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.SetTcDrop(dev, on)
}

// The loop, its background pings and polls, console operations and the API's calls all at once (go test -race).
func TestManagerUnderConcurrency(t *testing.T) {
	b := newFakeBoard(t)
	r := newRig(t)
	r.boardConsole()
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.f.Queries["ip -4 -o addr show"] = ""
	r.f.OnQuery = func(argv []string) (string, bool) { return "", argv[0] == "ping" }
	ls := &lockedSys{f: r.f}
	r.m.Sys, r.m.Logins.Sys = ls, ls
	r.m.HTTP = b.http()
	r.m.Go = func(f func()) { go f() }
	r.m.Now = time.Now
	c := r.cfg(cfgWith(rc32Link("u1", serialA, `,"internetSource":true,"remoteSubnets":[]`), ""))
	var wg sync.WaitGroup
	stop := make(chan struct{})
	loop := func(f func()) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					f()
					time.Sleep(time.Millisecond)
				}
			}
		}()
	}
	loop(func() { r.m.Pass(c, true) })
	loop(func() {
		r.m.Dhcp(DhcpEvent{Event: "bound", Interface: "eth1", IP: "127.0.0.2", Mask: "24", Router: "127.0.0.1"})
	})
	loop(func() { _ = r.m.Status(c); _ = r.m.Facts() })
	loop(func() { r.m.Watch(true, 30); r.m.RefreshNow("u1") })
	loop(func() { _, _ = r.m.BoardGet("u1", "status") })
	loop(func() { _ = r.m.SetUp(c.UsbLink("u1")); _, _ = r.m.FreeOctet("u1") })
	time.Sleep(1500 * time.Millisecond)
	close(stop)
	wg.Wait()
	_ = r.m.Stop()
	time.Sleep(100 * time.Millisecond) // background work still finishing must not touch a stopped loop's links
	if st := r.m.Status(c); st.Running {
		t.Fatal("still running")
	}
}
