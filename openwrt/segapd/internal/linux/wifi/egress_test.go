package wifi

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// nftText are the transactions so far.
func (w *world) nftText() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	var b strings.Builder
	for _, c := range w.f.Calls {
		if strings.HasPrefix(c, "nft ") {
			b.WriteString(c + "\n")
		}
	}
	return b.String()
}

func (w *world) flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.chains = nil
}

// Of the two networks only the second keeps its devices apart.
func TestTheRulesThatKeepDevicesApart(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	if len(w.bareAt) != 0 || w.table() != "segap-5g-v2" {
		t.Errorf("the chains are %q; without one: %v", w.table(), w.bareAt)
	}
	text := w.nftText()
	if strings.Count(text, "nft ") != 1 {
		t.Errorf("more than one transaction:\n%s", text)
	}
	w.run(60)
	if w.nftText() != text {
		t.Error("set again although nothing was missing")
	}
	// A flush of the whole ruleset takes them away.
	w.flush()
	w.run(5)
	if w.table() != "segap-5g-v2" || w.starts() != 1 || !w.m.State("segap-5g").Up {
		t.Errorf("not put back: %s", w.table())
	}
	w.flush()
	if err := w.m.SyncRules(); err != nil || w.table() != "segap-5g-v2" {
		t.Errorf("not put back at once: %s, %v", w.table(), err)
	}
	// Somebody changed the chain.
	w.mu.Lock()
	w.chains["segap-5g-v2"] = "accept"
	w.mu.Unlock()
	w.run(6)
	if w.chains["segap-5g-v2"] != dropRule {
		t.Error("a changed chain stays")
	}
	if err := w.m.Stop("segap-5g"); err != nil || w.table() != "none" {
		t.Errorf("after Stop: %s, %v", w.table(), err)
	}
}

// Whether devices see each other changes without a new start of hostapd.
func TestTheRulesFollowThePortMap(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	w.ports(render.Port{Name: "segap-5g-v1", Bridge: "br-sg-g1", Isolated: true, DropLocal: true}, render.Port{Name: "segap-5g-v2", Bridge: "br-sg-g2"})
	if err := w.m.SyncRules(); err != nil || w.table() != "segap-5g-v1" {
		t.Errorf("%s, %v", w.table(), err)
	}
	// The next plan's number 1 is another network: until hostapd is started for it, the old network's setting counts.
	w.ports(render.Port{Name: "segap-5g-v1", Bridge: "br-sg-g2"})
	if err := w.m.SyncRules(); err != nil || w.table() != "segap-5g-v2" {
		t.Errorf("%s, %v", w.table(), err)
	}
	// Nobody is to be kept apart: no chain, and no look at the table every 5 seconds.
	w.ports(render.Port{Name: "segap-5g-v1", Bridge: "br-sg-g1"}, render.Port{Name: "segap-5g-v2", Bridge: "br-sg-g2"})
	w.run(6)
	if w.table() != "" {
		t.Errorf("%q", w.table())
	}
	w.mu.Lock()
	w.badNft = "nft: exit status 1: Error: out of memory"
	w.mu.Unlock()
	w.run(60)
	if !w.m.State("segap-5g").Up || w.starts() != 1 {
		t.Error("it needs no rules, but went down without nft")
	}
}

func TestAKernelThatWantsThePortFirst(t *testing.T) {
	w := newWorld(t)
	w.oldKernel = true
	enabled := false
	w.tuning = func(h *fakeHostapd) { h.enabled = h.enabled.Add(3 * time.Second) }
	w.m.Sleep = func(d time.Duration) {
		w.pass(d)
		if h := w.hostapd(); h != nil && !enabled {
			h.with(func() { enabled = h.state == "ENABLED" })
			w.mu.Lock()
			if !w.nowLocked().Before(h.enabled) {
				w.bare("when it was up")
			}
			w.mu.Unlock()
		}
	}
	up(t, w)
	if strings.Join(w.bareAt, ", ") != "segap-5g-v2 at the start" || w.table() != "segap-5g-v2" {
		t.Errorf("%s; without: %v", w.table(), w.bareAt)
	}
	// hostapd dies and makes its ports anew: this kernel loses the chain with the port.
	w.die()
	w.run(12)
	if !w.m.State("segap-5g").Up || w.table() != "segap-5g-v2" || w.starts() != 2 {
		t.Errorf("%s, %+v", w.table(), w.m.State("segap-5g"))
	}
}

func TestNoAccessPointWithoutTheRules(t *testing.T) {
	const broken = "nft -f -: exit status 1: Error: Could not process rule: Operation not supported"
	t.Run("start", func(t *testing.T) {
		w := newWorld(t)
		w.f.Fail["nft -f"] = errors.New(broken)
		fails(t, w, "keep the devices of a network apart", "Operation not supported")
		if w.starts() != 0 {
			t.Error("hostapd was started")
		}
	})
	t.Run("the kernel refuses it with the port there, too", func(t *testing.T) {
		w := newWorld(t)
		w.f.Fail["nft -f"] = errors.New("nft -f -: exit status 1: Error: Could not process rule: No such file or directory")
		fails(t, w, "keep the devices of a network apart")
	})
	t.Run("while it runs", func(t *testing.T) {
		for _, sync := range []bool{true, false} {
			w := newWorld(t)
			up(t, w)
			w.flush()
			w.f.Fail["nft -f"] = errors.New(broken)
			if sync {
				if err := w.m.SyncRules(); err == nil || !strings.Contains(err.Error(), "segap-5g: ") {
					t.Error(err)
				}
			} else {
				w.run(6)
			}
			if st := w.m.State("segap-5g"); st.Up || w.has("segap-5g") || !strings.Contains(st.Reason, "Operation not supported") || st.NextTry.IsZero() {
				t.Errorf("%+v", st)
			}
			delete(w.f.Fail, "nft -f")
			w.run(60)
			if !w.m.State("segap-5g").Up || w.table() != "segap-5g-v2" {
				t.Error("it didn't come back")
			}
		}
	})
	t.Run("loaded, but not there", func(t *testing.T) {
		w := newWorld(t)
		w.f.OnQuery = func(argv []string) (string, bool) {
			if argv[0] == "nft" {
				return `{"nftables": [{"table": {"family": "netdev", "name": "sgap"}}]}`, true
			}
			return w.query(argv)
		}
		fails(t, w, "aren't there after they were set (segap-5g-v2)")
	})
}

// The device's own chip in single mode: the flag of hostapd works there.
func TestNoRulesInSingleMode(t *testing.T) {
	w := newWorld(t)
	w.file(confF, "interface=segap-5g\nctrl_interface="+w.dir+"\nbridge=br-sg-g1\nwpa_psk_file="+pskFile+"\nchannel=36\ncountry_code=US\n")
	w.file("/run/segap/wifi/segap-5g.vlan", "")
	w.file(pskFile, "00:00:00:00:00:00 "+pwA+"\n")
	w.ports(render.Port{Name: "segap-5g", Bridge: "br-sg-g1", Isolated: true})
	r := radio5
	r.Mode = "single"
	if err := w.m.Start(r); err != nil {
		t.Fatal(err)
	}
	if w.table() != "none" || w.nftText() != "" {
		t.Error(w.nftText())
	}
}

// Stop works in another process and after a crash, and leaves the other access point's chains.
func TestTheRulesAreRemoved(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	w.mu.Lock()
	w.chains["segap-2g-v1"], w.chains["segap-5g-v7"] = dropRule, "left over"
	w.mu.Unlock()
	w.m.Close()
	other := w.second()
	if err := other.Stop("segap-5g"); err != nil || w.table() != "segap-2g-v1" {
		t.Errorf("%s, %v", w.table(), err)
	}
	if err := other.StopAll(); err != nil || w.table() != "none" {
		t.Errorf("%s, %v", w.table(), err)
	}
	// A port that can't be removed keeps its chain.
	w = newWorld(t)
	up(t, w)
	w.f.Fail["iw dev segap-5g-v2 del"] = errors.New("command failed: Device or resource busy (-16)")
	if err := w.m.Stop("segap-5g"); err == nil || w.table() != "segap-5g-v2" {
		t.Errorf("%s, %v", w.table(), err)
	}
	delete(w.f.Fail, "iw dev segap-5g-v2 del")
	if err := w.m.Stop("segap-5g"); err != nil || w.table() != "none" {
		t.Errorf("%s, %v", w.table(), err)
	}
}

func TestAdoptSetsTheRules(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	w.m.Close()
	w.flush()
	if w.m = w.second(); !w.m.Adopt(radio5) || w.table() != "segap-5g-v2" || w.starts() != 1 {
		t.Error(w.table())
	}
}

// The answers of nft 1.1.3, as recorded in a Debian 13 container (kernel 6.18).
func TestParseEgress(t *testing.T) {
	const (
		head  = `{"nftables": [{"metainfo": {"version": "1.1.3", "release_name": "Commodore Bullmoose #4", "json_schema_version": 1}}, {"table": {"family": "netdev", "name": "sgap", "handle": 2}}`
		chain = `, {"chain": {"family": "netdev", "table": "sgap", "name": "segap-5g-v1", "handle": 1, "dev": "segap-5g-v1", "type": "filter", "hook": "egress", "prio": 0, "policy": "accept"}}`
		match = `{"match": {"op": "==", "left": {"meta": {"key": "protocol"}}, "right": 1}}`
		rule  = `, {"rule": {"family": "netdev", "table": "sgap", "chain": "segap-5g-v1", "handle": 2, "expr": [` + match + `, {"drop": null}]}}`
		count = `, {"rule": {"family": "netdev", "table": "sgap", "chain": "segap-5g-v1", "handle": 5, "expr": [{"counter": {"packets": 0, "bytes": 0}}]}}`
	)
	for _, x := range []struct {
		name, text string
		ok         bool
	}{
		{"as recorded", head + chain + rule, true},
		{"no rule", head + chain, false},
		{"one more rule", head + chain + rule + count, false},
		{"another one first", head + chain + count + rule, false},
		{"twice", head + chain + rule + rule, false},
		{"another verdict", head + chain + strings.Replace(rule, "drop", "accept", 1), false},
		{"another protocol", head + chain + strings.Replace(rule, `"right": 1`, `"right": "ip"`, 1), false},
		{"all but this protocol", head + chain + strings.Replace(rule, `"=="`, `"!="`, 1), false},
		{"another device", head + strings.Replace(chain, `"dev": "segap-5g-v1"`, `"dev": "segap-5g-v2"`, 1) + rule, false},
		{"its device is gone", head + strings.Replace(chain, `"dev": "segap-5g-v1", `, "", 1) + rule, false},
		{"several devices", head + strings.Replace(chain, `"dev": "segap-5g-v1"`, `"dev": ["segap-5g-v1", "x"]`, 1) + rule, false},
		{"on the way in", head + strings.Replace(chain, "egress", "ingress", 1) + rule, false},
		{"a text for the rule", head + chain + strings.Replace(rule, match, `"meta protocol 0x0001"`, 1), false},
	} {
		got, err := parseEgress(x.text + "]}")
		if err != nil || got["segap-5g-v1"] != x.ok || len(got) != 1 {
			t.Errorf("%s: %v, %v", x.name, got, err)
		}
	}
	if got, err := parseEgress(head + "]}"); err != nil || len(got) != 0 {
		t.Error(got, err)
	}
	if _, err := parseEgress("table netdev sgap {"); err == nil {
		t.Error("not JSON")
	}
}

// A kernel that loses the chain with the port: hostapd is started again by somebody else, or a Start is going on (which
// holds the access point). The port gets its chain when the kernel announces it, not at the next look.
func TestAnAnnouncedPortGetsItsRuleAtOnce(t *testing.T) {
	w := newWorld(t)
	w.oldKernel = true
	up(t, w)
	anew := func(names ...string) {
		w.mu.Lock()
		defer w.mu.Unlock()
		for _, n := range names {
			w.delDev(n)
			w.addDev(n, "phy1", "06:00:00:00:00:99")
		}
	}
	anew("segap-5g-v1", "segap-5g-v2")
	if w.table() != "" {
		t.Fatalf("the chain didn't go with the port: %q", w.table())
	}
	a := w.m.get("segap-5g", false)
	a.op.Lock()
	for _, n := range []string{"wlan1", "segap-5g", "segap-2g-v2", "segap-5g-v1"} {
		w.m.PortAppeared(n)
	}
	if w.table() != "" {
		t.Errorf("a rule for a port that needs none: %q", w.table())
	}
	w.m.PortAppeared("segap-5g-v2")
	a.op.Unlock()
	if w.table() != "segap-5g-v2" || w.chains["segap-5g-v2"] != dropRule {
		t.Errorf("not at once: %q", w.table())
	}
	text := w.nftText()
	w.m.PortAppeared("segap-5g-v2")
	w.run(6)
	if w.nftText() != text {
		t.Error("set twice")
	}
	// The announcement of a port that is gone by now leaves nothing behind.
	if err := w.m.Stop("segap-5g"); err != nil {
		t.Fatal(err)
	}
	w.m.PortAppeared("segap-5g-v2")
	if w.table() != "none" {
		t.Errorf("after Stop: %q", w.table())
	}
}

// A kernel that keeps the chains needs nothing at that moment.
func TestAnAnnouncedPortThatHasItsRuleAlready(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	asked := 0
	w.mu.Lock()
	w.f.OnQuery = func(argv []string) (string, bool) {
		if argv[0] == "nft" {
			asked++
		}
		return w.query(argv)
	}
	w.mu.Unlock()
	if w.m.PortAppeared("segap-5g-v2"); asked != 0 {
		t.Error("nft was asked, which takes its time on a small board")
	}
}
