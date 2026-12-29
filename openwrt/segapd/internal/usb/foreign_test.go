package usb

import (
	"strings"
	"testing"
)

func TestAForeignBoardIsLeftAlone(t *testing.T) {
	r := newRig(t)
	r.m.NoTethering = true
	foreign := true
	r.m.Foreign = func(netdev string) bool { return foreign && netdev == "eth1" }
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(`{"id":"u1","name":"Barn","serial":"`+serialA+`","mode":"PHONE_ROUTER","enabled":true,"gateway":"192.168.78.1","prefix":24,"peerIp":"192.168.78.2"}`, ""))
	r.pass(c)
	if len(r.f.Calls) != 0 {
		t.Fatalf("touched:\n%s", r.calls())
	}
	if f := r.m.Facts(); f != nil && len(f.Netdevs) != 0 {
		t.Fatalf("the renderer sees it: %+v", f)
	}
	if l := r.link("u1"); l.State != "absent" || l.Reason != "foreign" {
		t.Fatalf("%+v", l)
	}
	if b := r.m.Status(c).Boards; len(b) != 1 || !b[0].Foreign {
		t.Fatalf("%+v", b)
	}
	foreign = false // no longer the device's own connection
	r.pass(c)
	if f := r.m.Facts(); f == nil || len(f.Netdevs) != 1 || !strings.Contains(r.calls(), "eth1") {
		t.Fatalf("%+v\n%s", f, r.calls())
	}
	if strings.Contains(r.calls(), "network.tethering") {
		t.Fatalf("there is no GL tethering here:\n%s", r.calls())
	}
}
