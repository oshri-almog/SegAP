package usb

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestABoardThatDoesNotComeBackGetsItsHubPortReset(t *testing.T) {
	r := newRig(t)
	var logs logged
	r.m.Logf = logs.logf
	var resets []string
	plugged := true
	r.m.ResetPort = func(node string, port int) (bool, error) {
		resets = append(resets, fmt.Sprintf("%s port %d", node, port))
		return plugged, nil
	}
	r.f.Files[SysUSB+"/1-1/idVendor"] = []byte("214b\n")
	r.f.Files[SysUSB+"/1-1/busnum"] = []byte("1\n")
	r.f.Files[SysUSB+"/1-1/devnum"] = []byte("2\n")
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	pass := func(d time.Duration) int {
		r.clk.advance(d)
		r.pass(c)
		r.q.drain()
		return len(resets)
	}
	r.board("1-1.2", serialA, ProductNet, "eth1", 7)
	pass(0)
	// A restart: away for some seconds, no reset.
	r.unplug("1-1.2")
	if n := pass(0) + pass(10*time.Second); n != 0 {
		t.Fatalf("too early: %v", resets)
	}
	r.board("1-1.2", serialA, ProductNet, "eth1", 8)
	pass(20 * time.Second)
	// It stays away: its own port is reset, three times at most.
	r.unplug("1-1.2")
	pass(0)
	if pass(portResetAfter-time.Second) != 0 || pass(time.Second) != 1 || pass(2*time.Second) != 1 {
		t.Fatalf("%v", resets)
	}
	for i := 0; i < 6; i++ {
		pass(portResetEvery)
	}
	if len(resets) != portResetTries || resets[0] != "/dev/bus/usb/001/002 port 2" || !strings.Contains(logs.text(), "did not come back: reset its port (1-1.2)") {
		t.Fatalf("%v\n%s", resets, logs.text())
	}
	// Back, then unplugged by hand (the port is empty): asked a few times, then left alone.
	r.board("1-1.2", serialA, ProductNet, "eth1", 9)
	pass(0)
	resets, plugged = nil, false
	r.unplug("1-1.2")
	pass(0)
	for i := 0; i < portEmptyTries+3; i++ {
		pass(portResetEvery)
	}
	if len(resets) != portEmptyTries {
		t.Fatalf("unplugged: %v", resets)
	}
	// Empty only while the kernel power-cycles the port: still reset once it says something is plugged in.
	r.board("1-1.2", serialA, ProductNet, "eth1", 9)
	pass(0)
	resets = nil
	r.unplug("1-1.2")
	pass(0)
	pass(portResetEvery)
	pass(portResetEvery)
	plugged = true
	for i := 0; i < 6; i++ {
		pass(portResetEvery)
	}
	if len(resets) != 2+portResetTries {
		t.Fatalf("empty for a moment: %v", resets)
	}
	// The hub answers late: no second reset waits behind the first.
	r.board("1-1.2", serialA, ProductNet, "eth1", 9)
	pass(0)
	resets = nil
	r.unplug("1-1.2")
	r.m.Pass(c, true)
	for i := 0; i < 3; i++ {
		r.clk.advance(portResetEvery)
		r.m.Pass(c, true)
	}
	if r.q.drain(); len(resets) != 1 {
		t.Fatalf("a late answer: %v", resets)
	}
	r.board("1-1.2", serialA, ProductNet, "eth1", 9)
	pass(0)
	// On the router's own port there is no hub to ask.
	r.board("1-1", serialB, ProductNet, "eth2", 10)
	pass(0)
	r.unplug("1-1")
	resets = nil
	pass(0)
	if pass(time.Minute) != 0 {
		t.Fatalf("root port: %v", resets)
	}
}

func TestTheKernelGivesUpSoonerWhileABoardIsAway(t *testing.T) {
	r := newRig(t)
	r.m.ResetPort = func(string, int) (bool, error) { return true, nil }
	r.f.Files[SysUSB+"/1-1/idVendor"] = []byte("214b\n")
	r.f.Files[SysUSB+"/1-1/busnum"] = []byte("1\n")
	r.f.Files[SysUSB+"/1-1/devnum"] = []byte("2\n")
	r.f.Files[descTimeout] = []byte("5000\n")
	want := func(when, v string) {
		t.Helper()
		if got := strings.TrimSpace(string(r.f.Files[descTimeout])); got != v {
			t.Fatalf("%s: %s, want %s", when, got, v)
		}
	}
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.board("1-1.2", serialA, ProductNet, "eth1", 7)
	r.pass(c)
	want("plugged in", "5000")
	r.unplug("1-1.2")
	r.pass(c)
	want("away", "1000")
	r.board("1-1.2", serialA, ProductNet, "eth1", 8)
	r.pass(c)
	want("back", "5000")
	r.unplug("1-1.2")
	r.pass(c)
	r.clk.advance(descTimeoutFor)
	r.pass(c)
	want("away for long", "5000")
	r.board("1-1.2", serialA, ProductNet, "eth1", 9)
	r.pass(c)
	r.unplug("1-1.2")
	r.pass(c)
	want("away again", "1000")
	if err := r.m.Stop(); err != nil {
		t.Fatal(err)
	}
	want("stopped", "5000")
}

// Where segapd has no right to it (Linux, as segapduser) no port is reset, and the kernel's timeout stays as it is.
func TestNoHubPortIsResetWithoutTheRight(t *testing.T) {
	r := newRig(t)
	r.m.ResetPort = nil
	r.f.Files[descTimeout] = []byte("5000\n")
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.board("1-1.2", serialA, ProductNet, "eth1", 7)
	r.pass(c)
	r.unplug("1-1.2")
	for range 5 {
		r.clk.advance(portResetEvery)
		r.pass(c)
		r.q.drain()
	}
	if v := string(r.f.Files[descTimeout]); v != "5000\n" {
		t.Errorf("the timeout is %q", v)
	}
}
