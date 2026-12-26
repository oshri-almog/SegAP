package usb

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// GL's tethering hand-back: only after a real takeover, exactly one "up" (each one restarts GL's Tailscale, which
// carries the management connection), said first, and after a remote stop's answer.

func (r *rig) count(prefix string) int {
	n := 0
	for _, c := range r.f.Calls {
		if strings.HasPrefix(c, prefix) {
			n++
		}
	}
	return n
}

func TestStopWithAnUnlinkedBoardAndTetheringElsewhereTouchesNothing(t *testing.T) {
	// The board is only detected (no link) and GL's tethering is on a phone: SegAP never took it, so stop gives
	// nothing back: no uci, no reload, no ifup.
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	r.phone("2-1", "usb1")
	if err := r.f.UCI.Batch("set network.tethering.ifname='usb1'\n"); err != nil {
		t.Fatal(err)
	}
	c := r.cfg(cfgWith("", ""))
	r.pass(c)
	r.pass(c)
	if r.f.Files["/etc/segap/state/tethering-off"] != nil || r.has("uci -t /tmp/segap/.uci batch") {
		t.Fatalf("took tethering:\n%s", r.calls())
	}
	handed := 0
	r.m.OnHandBack = func() { handed++ }
	r.f.Reset()
	if err := r.m.Stop(); err != nil {
		t.Fatal(err)
	}
	if r.broughtUp() || r.has("uci") || handed != 0 {
		t.Fatalf("%d hand-backs:\n%s", handed, r.calls())
	}
}

func TestStopAfterATakeoverHandsBackExactlyOnce(t *testing.T) {
	r := newRig(t)
	logs := &logged{}
	r.m.Logf = logs.logf
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith("", "")) // a detected board, no link: GL's tethering on it is taken over all the same
	r.pass(c)
	if r.f.Files["/etc/segap/state/tethering-off"] == nil || !r.has("ifdown tethering") {
		t.Fatalf("no takeover:\n%s", r.calls())
	}
	handed := 0
	r.m.OnHandBack = func() { handed++ }
	r.f.Reset()
	if err := r.m.Stop(); err != nil {
		t.Fatal(err)
	}
	if r.count("ubus call network reload") != 1 || r.count(tetherUpCall) != 1 || r.has("ifup") || r.has("ifdown") || handed != 1 {
		t.Fatalf("%d hand-backs:\n%s", handed, r.calls())
	}
	calls := r.calls()
	if strings.Index(calls, "ubus call network reload") > strings.Index(calls, tetherUpCall) {
		t.Fatalf("up before the reload:\n%s", calls)
	}
	if !strings.Contains(logs.text(), "usb: handing the HaLow board back to GL's tethering: GL restarts its Tailscale (the management connection reconnects)") {
		t.Fatalf("logs:\n%s", logs.text())
	}
	// Given back: a second stop, and the passes while stopped, do nothing.
	r.f.Reset()
	if err := r.m.Stop(); err != nil {
		t.Fatal(err)
	}
	r.clk.advance(RestartGrace)
	r.m.Pass(nil, false)
	if r.broughtUp() || r.has("uci") || handed != 1 {
		t.Fatalf("again:\n%s", r.calls())
	}
}

func TestARemoteStopHandsBackAfterItsAnswer(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith("", ""))
	r.pass(c)
	handed := 0
	r.m.OnHandBack = func() { handed++ }
	r.f.Reset()
	if err := r.m.StopLinks(); err != nil {
		t.Fatal(err)
	}
	if err := r.m.HandBack(2 * time.Second); err != nil {
		t.Fatal(err)
	}
	r.m.Pass(nil, false)
	if r.broughtUp() || handed != 0 {
		t.Fatalf("before its time:\n%s", r.calls())
	}
	r.clk.advance(2 * time.Second)
	r.m.Pass(nil, false)
	r.m.Pass(nil, false)
	if r.count(tetherUpCall) != 1 || handed != 1 {
		t.Fatalf("%d:\n%s", handed, r.calls())
	}
	// Started again before the hand-back: the board stays SegAP's, tethering stays off.
	r2 := newRig(t)
	r2.board("1-1", serialA, ProductNet, "eth1", 7)
	r2.pass(c)
	_ = r2.m.StopLinks()
	_ = r2.m.HandBack(2 * time.Second)
	r2.f.Reset()
	r2.pass(c)
	r2.clk.advance(3 * time.Second)
	r2.pass(c)
	if r2.broughtUp() || r2.f.Files["/etc/segap/state/tethering-off"] == nil {
		t.Fatalf("%s", r2.calls())
	}
}

type logged struct {
	mu    sync.Mutex
	lines []string
}

func (l *logged) logf(format string, a ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, strings.TrimSpace(fmt.Sprintf(format, a...)))
}

func (l *logged) text() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Join(l.lines, "\n")
}
