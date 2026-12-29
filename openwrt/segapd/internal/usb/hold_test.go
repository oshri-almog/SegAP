package usb

import (
	"errors"
	"testing"
	"time"
)

// A board that restarts keeps its link's firewall: no change (so no flash write, no fw4 reload) when it goes and comes back.
func TestARestartingBoardKeepsItsFirewall(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(phoneLink("p1", serialA, ""), ""))
	r.pass(c)
	r.pass(c)
	up := r.m.Facts()
	if len(up.Links) != 1 || !up.Links[0].Up() {
		t.Fatalf("not up: %+v", up)
	}
	r.unplug("1-1")
	r.clk.advance(5 * time.Second)
	if res := r.pass(c); res.Changed {
		t.Fatalf("changed while restarting: %+v", r.m.Facts())
	}
	expectState(t, r.link("p1"), "absent", "") // the status still says so
	r.clk.advance(RestartGrace)
	if res := r.pass(c); !res.Changed || r.m.Facts().Links[0].Up() {
		t.Fatalf("still held: %+v", r.m.Facts())
	}
}

// Another device with the interface's name must not meet the link's rules.
func TestAnotherDeviceWithTheNameEndsTheHold(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(phoneLink("p1", serialA, ""), ""))
	r.pass(c)
	r.pass(c)
	r.unplug("1-1")
	r.phone("2-1", "eth1")
	if res := r.pass(c); !res.Changed || r.m.Facts().Links[0].Up() {
		t.Fatalf("held: %+v", r.m.Facts())
	}
}

// The link's settings changed while its board was away: the old ones are not kept.
func TestChangedSettingsEndTheHold(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(phoneLink("p1", serialA, ""), ""))
	r.pass(c)
	r.pass(c)
	r.unplug("1-1")
	r.pass(c)
	if res := r.pass(r.cfg(cfgWith(phoneLink("p1", serialA, `,"remoteSubnets":["192.168.77.0/24"]`), ""))); !res.Changed || r.m.Facts().Links[0].Up() {
		t.Fatalf("held: %+v", r.m.Facts())
	}
}

// The board came back while segapd was not running: the saved state has the link's address, the interface doesn't.
func TestALostAddressIsSetAgain(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(phoneLink("p1", serialA, ""), ""))
	r.pass(c)
	r.pass(c)
	r.m.applied.Routes = nil // as after a restart that could not set them
	r.f.Fail["ip route replace"] = errors.New("RTNETLINK answers: Network unreachable")
	r.pass(c)
	delete(r.f.Fail, "ip route replace")
	r.f.Reset()
	r.pass(c)
	if !r.has("ip addr replace 10.48.1.1/24 dev eth1") || !r.has("ip route replace 192.168.150.0/24") {
		t.Fatalf("not set again:\n%s", r.calls())
	}
	r.f.Reset()
	r.pass(c)
	if r.has("ip addr") || r.has("ip route") {
		t.Fatalf("again:\n%s", r.calls())
	}
}

// A board that restarts between two passes comes back under the same name as a new interface, which has no address.
func TestAQuickRestartSetsTheAddressAgain(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(phoneLink("p1", serialA, ""), ""))
	r.pass(c)
	r.pass(c)
	r.board("1-1", serialA, ProductNet, "eth1", 8)
	r.f.Reset()
	r.pass(c)
	if !r.has("ip addr replace 10.48.1.1/24 dev eth1") || !r.has("ip route replace 192.168.150.0/24") {
		t.Fatalf("not set again:\n%s", r.calls())
	}
	r.f.Reset()
	r.pass(c)
	if r.has("ip addr") || r.has("ip route") {
		t.Fatalf("again:\n%s", r.calls())
	}
}
