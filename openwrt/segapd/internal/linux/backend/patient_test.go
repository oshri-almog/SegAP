package backend

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// slowNM is a device whose NetworkManager answers "reload" only when until says so.
type slowNM struct {
	system.System
	until func() error
}

func (s slowNM) Exec(argv ...string) error {
	if strings.Join(argv, " ") == "nmcli general reload conf" {
		if err := s.until(); err != nil {
			return err
		}
	}
	return s.System.Exec(argv...)
}

// wait looks until ok, but not for ever.
func wait(what string, ok func() bool) error {
	for range 1000 {
		if ok() {
			return nil
		}
		time.Sleep(5 * time.Millisecond)
	}
	return errors.New("NetworkManager hangs, and meanwhile not " + what)
}

func (p *pi) loaded() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.nft["inet sgfw"] != "" && p.nft["inet segap"] != "" && p.chains["segap-5g-v2"] != ""
}

func (p *pi) airs(ifname string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.devs[ifname] != nil
}

// A change waits for NetworkManager, or for the root helper that waits for it. The access point that is on the air keeps its
// firewall, or goes.
func TestTheFirewallWhileSomethingHangs(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1, g2), us)
	p.l.Patience = 2 * time.Millisecond
	asked := 0
	p.l.Sys = slowNM{p, func() error {
		if asked++; asked > 1 {
			return nil
		}
		if !p.loaded() {
			t.Error("no tables before")
		}
		p.flush()
		return wait("the tables are back", p.loaded)
	}}
	p.mustApply(cfg(both, g1, g2), us)
	if asked == 0 {
		t.Fatal("NetworkManager wasn't asked")
	}
	p.run(3)
	p.up("5g", g1.pw, g2.pw)
	p.up("2g", g1.pw, g2.pw)

	// They can't be loaded.
	p = fresh(t)
	p.keep(cfg(only5, g1, g2), us)
	p.l.Patience = 2 * time.Millisecond
	asked = 0
	p.l.Sys = slowNM{p, func() error {
		if asked++; asked > 1 {
			return nil
		}
		if !p.airs("segap-5g") {
			t.Error("it isn't on the air before")
		}
		p.mu.Lock()
		p.badNft = "Error: Could not process rule: Operation not permitted"
		p.mu.Unlock()
		p.flush()
		err := wait("the access point is off the air", func() bool { return !p.airs("segap-5g") })
		p.mu.Lock()
		p.badNft = ""
		p.mu.Unlock()
		return err
	}}
	_, err := p.apply(cfg(both, g1, g2), us)
	if asked == 0 || err != nil && strings.Contains(err.Error(), "NetworkManager hangs") {
		t.Fatalf("%d %v", asked, err)
	}
	p.run(20)
	p.up("5g", g1.pw, g2.pw)
}
