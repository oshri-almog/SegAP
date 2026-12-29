package backend

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

// everyCall runs f on a fresh device, failing its n-th call for every n, with and without the call's effect. then looks at
// the result.
func everyCall(t *testing.T, make func(*testing.T) *pi, f func(*pi) error, then func(p *pi, what string, err error)) {
	t.Helper()
	failed := 0
	for _, after := range []bool{false, true} {
		for n := 1; ; n++ {
			p := make(t)
			p.arm(n, after)
			err := f(p)
			reached := p.broke != ""
			what := fmt.Sprintf("call %d (its effect: %v): %s", n, after, p.broke)
			p.arm(0, false)
			if err != nil {
				failed++
			}
			then(p, what, err)
			if t.Failed() {
				t.Fatalf("stopped at %s: %v", what, err)
			}
			p.l.APs.Close()
			p.quiet = true
			if !reached {
				if n < 40 {
					t.Fatalf("only %d calls", n)
				}
				break
			}
		}
	}
	if failed < 20 {
		t.Errorf("only %d failures were noticed", failed)
	}
}

func (p *pi) stop(what string, before map[string]string) {
	p.t.Helper()
	if err := p.c.Stop(true); err != nil {
		p.t.Errorf("%s: stop: %v", what, err)
	}
	p.same(what+", stopped", before)
}

// Whatever fails in the first apply: either SegAP runs, or the device is as before; and then it can be done again.
func TestEveryFailureOfTheFirstApply(t *testing.T) {
	var before map[string]string
	c := cfg(only5, g1, g2)
	everyCall(t, func(t *testing.T) *pi {
		p := fresh(t)
		before = p.state()
		return p
	}, func(p *pi) error {
		_, err := p.apply(c, us)
		return err
	}, func(p *pi, what string, err error) {
		if err != nil {
			p.same(what, before)
			if p.reg != "00" {
				t.Errorf("%s: the country stays %s", what, p.reg)
			}
			p.mustApply(c, us)
		}
		p.up("5g", g1.pw, g2.pw)
		if p.nft["inet segap"] == "" || p.neigh == nil || p.chains["segap-5g-v2"] == "" {
			t.Errorf("%s: something is missing", what)
		}
		p.stop(what, before)
	})
}

// ... and in a change of a running SegAP: the new settings run, or the old ones.
func TestEveryFailureOfAChange(t *testing.T) {
	var before map[string]string
	next := cfg(only24, g2, g3)
	everyCall(t, func(t *testing.T) *pi {
		p := fresh(t)
		before = p.state()
		p.keep(cfg(only5, g1, g2), us)
		return p
	}, func(p *pi) error {
		_, err := p.apply(next, `{"country":"DE"}`)
		return err
	}, func(p *pi, what string, err error) {
		switch {
		case err == nil:
			p.up("2g", g2.pw, g3.pw)
			p.down("5g")
		case p.c.Running():
			p.up("5g", g1.pw, g2.pw)
			p.down("2g")
			if p.reg != "US" || p.file("/etc/segap/platform.json") != us || p.devs["br-sg-g3"] != nil || p.devs["br-sg-g1"] == nil {
				t.Errorf("%s: %v, but not everything is as before", what, err)
			}
			p.mustApply(next, `{"country":"DE"}`)
			p.up("2g", g2.pw, g3.pw)
		default:
			t.Errorf("%s: SegAP doesn't run any more: %v", what, err)
		}
		p.stop(what, before)
	})
}

// A stop that fails leaves no access point without the firewall, and the next one finishes it.
func TestEveryFailureOfAStop(t *testing.T) {
	var before map[string]string
	everyCall(t, func(t *testing.T) *pi {
		p := fresh(t)
		before = p.state()
		p.keep(cfg(only5, g1, g2), us)
		return p
	}, func(p *pi) error { return p.c.Stop(true) }, func(p *pi, what string, err error) {
		if err == nil {
			p.same(what, before)
		}
		// Half of the times SegAP is started right after it instead: nothing old may be in the way.
		if err != nil && p.calls%2 == 0 {
			if err := p.c.Start(); err != nil {
				t.Errorf("%s: start: %v", what, err)
			}
			p.up("5g", g1.pw, g2.pw)
		}
		p.stop(what, before)
	})
}

// ends runs f until segapd ends in its n-th call.
func (p *pi) ends(n int, after bool, f func()) (ended bool) {
	p.arm(n, after)
	p.crash = true
	defer func() {
		broke := p.broke
		p.arm(0, false)
		p.broke = broke
		if r := recover(); r != nil {
			if err, ok := r.(error); !ok || !errors.Is(err, errCrash) {
				panic(r)
			}
			ended = true
		}
	}()
	f()
	return false
}

// segapd is killed at any point of an apply: the next one finds the change unconfirmed and undoes it.
func TestSegapdEndsAnywhereInAnApply(t *testing.T) {
	for _, x := range []struct {
		name  string
		power bool // it is the whole device
	}{{"killed", false}, {"power cut", true}} {
		t.Run(x.name, func(t *testing.T) {
			for i := 2; ; i++ {
				n, after := i/2, i%2 == 1
				p := fresh(t)
				before := p.state()
				p.keep(cfg(only5, g1, g2), us)
				ended := p.ends(n, after, func() { _, _ = p.apply(cfg(only24, g2, g3), `{"country":"DE"}`) })
				if !ended {
					if n < 40 {
						t.Fatalf("only %d calls", n)
					}
					return
				}
				what := fmt.Sprintf("segapd ended in call %d (its effect: %v) %s", n, after, p.broke)
				if x.power {
					p.powerCut()
				} else {
					p.daemon()
				}
				p.c.Init()
				if _, left, _ := p.c.Pending(); left > 0 {
					p.run(left) // it ended only after everything was done
				}
				p.run(3)
				if !p.c.Running() {
					t.Fatalf("%s: SegAP doesn't run: %s", what, p.c.Status().Error)
				}
				// Before the change was noted as pending nothing had happened; else it is undone.
				p.up("5g", g1.pw, g2.pw)
				p.down("2g")
				if p.file("/etc/segap/platform.json") != us || p.reg != "US" || p.devs["br-sg-g3"] != nil || p.devs["br-sg-g1"] == nil {
					t.Errorf("%s: not as before", what)
				}
				p.stop(what, before)
				p.l.APs.Close()
				if t.Failed() {
					t.Fatal("stopped here")
				}
				p.quiet = true
			}
		})
	}
}

// Another process stops SegAP (segapd stop, without a daemon), after segapd was killed anywhere in an apply.
func TestStopWithoutTheDaemon(t *testing.T) {
	for n := 5; ; n += 7 {
		p := fresh(t)
		before := p.state()
		ended := p.ends(n, true, func() { _, _ = p.apply(cfg(both, g1, g2), us) })
		p.daemon()
		if err := p.c.Engine.Stop(); err != nil {
			t.Fatalf("killed in call %d: %v", n, err)
		}
		p.same(fmt.Sprintf("killed in call %d", n), before)
		if err := p.c.Engine.Stop(); err != nil {
			t.Fatalf("killed in call %d, a second stop: %v", n, err)
		}
		p.same("the second stop", before)
		if !ended {
			break
		}
	}
}

// An access point that can't be stopped keeps its firewall.
func TestAStopThatDoesNotStop(t *testing.T) {
	p := fresh(t)
	before := p.state()
	p.keep(cfg(only5, g1, g2), us)
	p.stuck = true
	if err := p.c.Stop(true); err == nil || !strings.Contains(err.Error(), "segap-5g is still there, so its firewall stays") {
		t.Errorf("stop: %v", err)
	}
	if p.nft["inet sgfw"] == "" || !strings.Contains(p.file("/etc/NetworkManager/conf.d/90-segap-radio.conf"), macDual) {
		t.Error("the firewall or the radio was given up")
	}
	p.stuck = false
	p.stop("the second stop", before)
}

func TestAFailingUpdateIsDoneAgain(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1, g2), us)
	ap := p.up("5g")
	p.uplink("eth0", "10.30.0.50/24", "10.30.0.1", 100)
	p.badNft = "Error: Could not process rule: Cannot allocate memory"
	p.run(6)
	if p.c.Engine.Applied() != nil {
		t.Fatal("the update didn't fail")
	}
	p.badNft = ""
	p.run(120)
	if p.c.Engine.Applied() == nil || !strings.Contains(p.nft["inet sgfw"], "10.0.0.0/8") {
		t.Fatal("it wasn't done again")
	}
	p.up("5g", g1.pw, g2.pw)
	_ = ap
}
