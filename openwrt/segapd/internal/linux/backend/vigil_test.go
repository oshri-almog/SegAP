package backend

import (
	"context"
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
		time.Sleep(10 * time.Millisecond)
	}
	return errors.New("NetworkManager hangs, and meanwhile not " + what)
}

func (p *pi) loaded() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.nft["inet sgfw"] != "" && p.nft["inet segap"] != "" && p.chains["segap-5g-v2"] != ""
}

func (p *pi) setBadNft(text string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.badNft = text
}

// A change waits for NetworkManager, or for the root helper that waits for it, and holds the controller's lock. The access point that
// is on the air keeps its firewall, or goes.
func TestTheFirewallWhileSomethingHangs(t *testing.T) {
	for _, bad := range []string{"", "Error: Could not process rule: Operation not permitted"} {
		p := fresh(t)
		p.keep(cfg(only5, g1, g2), us)
		ctx, stop := context.WithCancel(context.Background())
		defer stop()
		go p.l.Vigil(ctx)
		asked, silent := 0, make(chan bool, 100)
		p.deny = func(what string) bool {
			if strings.Contains(what, "ip link set dev segap-5g down") {
				select {
				case silent <- true:
				default:
				}
			}
			return false
		}
		p.l.Sys = slowNM{p, func() error {
			if asked++; asked > 1 {
				return nil
			}
			if !p.loaded() || len(silent) > 0 {
				t.Error("no access point with a firewall before")
			}
			p.setBadNft(bad)
			defer p.setBadNft("")
			p.flush()
			if bad == "" {
				return wait("the tables are back", p.loaded)
			}
			return wait("the access point is off the air", func() bool { return len(silent) > 0 })
		}}
		if _, err := p.apply(cfg(both, g1, g2), us); asked == 0 || err != nil {
			t.Fatalf("%q: asked %d times: %v", bad, asked, err)
		}
		stop()
		p.run(20)
		p.up("5g", g1.pw, g2.pw)
		p.up("2g", g1.pw, g2.pw)
		if !p.loaded() || p.l.vigil.silenced.Load() || p.l.vigil.reloaded.Load() {
			t.Errorf("%q: %v %v", bad, p.l.vigil.silenced.Load(), p.l.vigil.reloaded.Load())
		}
	}
}

// An interface that only has such a name, on a device where SegAP never ran, stays as it is.
func TestVigilLeavesOtherInterfacesAlone(t *testing.T) {
	p := fresh(t)
	p.mu.Lock()
	p.addDev("segap-9", &netdev{kind: "eth", mac: "02:00:00:00:00:e9", up: true, carrier: true})
	p.mu.Unlock()
	p.l.guardAir()
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.devs["segap-9"].up {
		t.Error("it is switched off")
	}
}

// While the periodic work comes, Vigil does nothing: each look costs a program.
func TestVigilOnlyWhenNobodyElseLooks(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1), us)
	p.run(1)
	p.mu.Lock()
	before := p.queries["nft list tables"]
	p.mu.Unlock()
	ctx, stop := context.WithTimeout(context.Background(), 2500*time.Millisecond)
	defer stop()
	p.l.Vigil(ctx)
	p.mu.Lock()
	defer p.mu.Unlock()
	if n := p.queries["nft list tables"]; n != before || before == 0 {
		t.Errorf("%d looks, before %d", n, before)
	}
}
