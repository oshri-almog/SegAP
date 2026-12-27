package ts

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

const testKey = "tskey-auth-kAbCdEf123CNTRL-0123456789abcdef"

// needsLogin is g1's node started and waiting for a login.
func needsLogin(t *testing.T) *rig {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.started()
	r.local.set(sockG1, statusJSON("NeedsLogin", map[string]any{"AuthURL": "https://login.tailscale.com/a/abc"}), `{}`)
	r.clk.advance(ProbeEvery)
	r.pass() // its state: NeedsLogin
	r.pass() // the interactive login (tailscale up) for the link
	return r
}

// capture collects log lines.
type capture struct {
	mu    sync.Mutex
	lines []string
}

func (c *capture) logf(f string, a ...any) {
	c.mu.Lock()
	c.lines = append(c.lines, fmt.Sprintf(f, a...))
	c.mu.Unlock()
}

func (c *capture) text() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return strings.Join(c.lines, "\n")
}

func TestAuthKeyLoginWaitsForTheLogin(t *testing.T) {
	r := needsLogin(t)
	logs := &capture{}
	r.m.Logf = logs.logf
	// The interactive login waiting for its link is replaced.
	interactive := r.m.nodes["g1"].upPid
	if interactive == 0 {
		t.Fatal("no interactive login running")
	}
	waits := 0
	r.m.SetSleep(func(d time.Duration) {
		waits++
		r.clk.advance(d)
		if waits == 3 {
			// tailscaled has used the key: Running, with its node ID.
			r.local.set(sockG1, statusJSON("Running", map[string]any{"Self": map[string]any{"ID": "nXyZ789CNTRL", "HostName": "segap-home",
				"TailscaleIPs": []string{"100.90.1.2"}}}), `{}`)
		}
	})
	state, err := r.m.AuthKeyLogin("g1", testKey, "", r.clk.now().Add(60*time.Second))
	if err != nil || state != "Running" {
		t.Fatal(state, err)
	}
	if waits != 3 {
		t.Fatalf("answered after %d waits (before the login finished?)", waits)
	}
	if !r.has(fmt.Sprintf("kill %d", interactive)) {
		t.Fatalf("the interactive login was not replaced:\n%s", r.callsText())
	}
	if ns := r.m.Nodes(r.cfg)["g1"]; ns.NodeID != "nXyZ789CNTRL" {
		t.Fatalf("node id %+v", ns)
	}
	for _, c := range r.f.Calls {
		if strings.Contains(c, testKey) && !strings.HasPrefix(c, "cat > /var/run/segap/ts/g1/authkey") {
			t.Errorf("the key is in %q", c)
		}
	}
	if strings.Contains(logs.text(), "kAbCdEf") {
		t.Fatalf("the key was logged:\n%s", logs.text())
	}
	// Signed in already: the state at once, without using a key.
	r.clk.advance(ProbeEvery)
	r.pass()
	spawns := len(r.spawned("--auth-key"))
	if state, err := r.m.AuthKeyLogin("g1", testKey, "", r.clk.now().Add(time.Minute)); err != nil || state != "Running" || len(r.spawned("--auth-key")) != spawns {
		t.Fatal(state, err)
	}
}

func TestAuthKeyLoginRefused(t *testing.T) {
	r := needsLogin(t)
	r.m.Logf = (&capture{}).logf
	r.m.SetSleep(func(d time.Duration) {
		r.clk.advance(d)
		n := r.m.nodes["g1"]
		if n.upPid != 0 && r.f.Files[fmt.Sprintf("/proc/%d/cmdline", n.upPid)] != nil {
			// tailscale up fails, echoing the key (the output is redacted all the same).
			r.f.Files["/var/run/segap/ts/g1/up.json"] = []byte("backend error: invalid key: " + testKey + " not valid\n")
			r.kill(n.upPid)
		}
	})
	_, err := r.m.AuthKeyLogin("g1", testKey, "", r.clk.now().Add(60*time.Second))
	le, ok := err.(*LoginError)
	if !ok || le.Code != "failed" || !strings.Contains(le.Message, "invalid key") || strings.Contains(le.Message, "kAbCdEf") {
		t.Fatalf("%v", err)
	}
	// Not a key, no node, the deadline.
	if _, err := r.m.AuthKeyLogin("g1", "hello", "", r.clk.now()); err == nil || err.(*LoginError).Code != "invalid" {
		t.Fatal(err)
	}
	if _, err := r.m.AuthKeyLogin("g9", testKey, "", r.clk.now()); err == nil || err.(*LoginError).Code != "unavailable" {
		t.Fatal(err)
	}
	r.m.SetSleep(func(d time.Duration) { r.clk.advance(d) })
	if _, err := r.m.AuthKeyLogin("g1", testKey, "", r.clk.now().Add(3*time.Second)); err == nil || err.(*LoginError).Code != "timeout" {
		t.Fatal(err)
	}
}

func TestAuthKeyLoginWithoutMemory(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.f.Files["/proc/meminfo"] = []byte("MemAvailable:    92160 kB\n")
	r.pass()
	r.pass()
	_, err := r.m.AuthKeyLogin("g1", testKey, "", r.clk.now().Add(time.Minute))
	if le, ok := err.(*LoginError); !ok || le.Code != "unavailable" || !strings.Contains(le.Message, "not enough memory") {
		t.Fatal(err)
	}
}

func TestLogoutWaitReturnsTheNodeID(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.started()
	r.f.Files["/mnt/segap/segap/ts/g1/tailscaled.state"] = []byte("{}")
	r.running(true, true, nil)
	r.local.set(sockG1, statusJSON("Running", map[string]any{"Self": map[string]any{"ID": "nAbC123CNTRL", "HostName": "segap-home"}}), `{}`)
	r.clk.advance(ProbeEvery)
	r.pass()
	r.m.SetSleep(func(d time.Duration) {
		r.clk.advance(d)
		if d != 500*time.Millisecond {
			return // killWait's, under the manager's lock
		}
		// LogoutWait's wait: the daemon's tick runs meanwhile.
		r.m.Pass(r.cfg, true, false)
		r.jobs.drain()
	})
	id, err := r.m.LogoutWait("g1", r.clk.now().Add(20*time.Second))
	if err != nil || id != "nAbC123CNTRL" {
		t.Fatal(id, err)
	}
	if !r.has("/mnt/segap/segap/tailscale/tailscale --socket=/var/run/segap/ts/g1.sock logout") || !r.has("rm -rf /mnt/segap/segap/ts/g1") {
		t.Fatalf("not signed out:\n%s", r.callsText())
	}
	if _, err := r.m.LogoutWait("g9", r.clk.now()); !ErrNoNode(err) {
		t.Fatal(err)
	}
}

// P3 router test, fix 1: a network that no longer needs a node gets its node signed out, and its state and slot go.
func TestANodeNoLongerNeededIsSignedOutAndItsSlotGoes(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.started()
	r.f.Files["/mnt/segap/segap/ts/g1/tailscaled.state"] = []byte("{}")
	r.running(true, true, nil)
	r.clk.advance(ProbeEvery)
	r.pass()
	if r.f.Files["/etc/segap/ts/g1/slot"] == nil {
		t.Fatal("no slot file")
	}
	// No exit node and no sharing any more (the network stays).
	r.setConfig(cfgJSON("", group("g1", "Home", 10, "")))
	r.f.Reset()
	r.pass()
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	text := r.callsText()
	for _, want := range []string{"tailscale --socket=/var/run/segap/ts/g1.sock logout", "rm -rf /etc/segap/ts/g1", "rm -rf /mnt/segap/segap/ts/g1"} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q:\n%s", want, text)
		}
	}
	if len(r.m.nodes) != 0 || len(r.m.Facts(r.cfg, false).Nodes) != 0 {
		t.Fatal("still known")
	}
}

func TestARefusedNodesSlotGoesWhenNoLongerNeeded(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.f.Files["/proc/meminfo"] = []byte("MemAvailable:    92160 kB\n")
	r.pass()
	r.pass()
	if ns := r.m.Nodes(r.cfg)["g1"]; ns.State != "refused" || r.f.Files["/etc/segap/ts/g1/slot"] == nil {
		t.Fatalf("%+v", ns)
	}
	r.setConfig(cfgJSON("", group("g1", "Home", 10, "")))
	r.pass()
	if !r.has("rm -rf /etc/segap/ts/g1") || len(r.spawned("tailscaled")) != 0 {
		t.Fatalf("the refused node's slot stayed:\n%s", r.callsText())
	}
}

func TestASwitchedOffNetworkKeepsItsLogin(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.started()
	r.f.Files["/mnt/segap/segap/ts/g1/tailscaled.state"] = []byte("{}")
	r.running(true, true, nil)
	r.clk.advance(ProbeEvery)
	r.pass()
	r.setConfig(cfgJSON("", group("g1", "Home", 10, `,"exitNodeIp":"100.101.102.103","shareSubnet":true,"enabled":false`),
		group("g2", "Other", 20, "")))
	r.f.Reset()
	r.pass()
	r.pass()
	if r.has("rm -rf /etc/segap/ts/g1") || r.has("rm -rf /mnt/segap/segap/ts/g1") ||
		r.has("/mnt/segap/segap/tailscale/tailscale --socket=/var/run/segap/ts/g1.sock logout") || !r.has("ip netns del sgts-g1") {
		t.Fatalf("a switched-off network lost its login:\n%s", r.callsText())
	}
}

// At a daemon start, gc also signs out nodes whose network exists but no longer has a node (a slot file alone too).
func TestGCRemovesSlotsOfNetworksWithoutANode(t *testing.T) {
	r := newRig(t, true)
	r.f.Files["/etc/segap/ts/g1/slot"] = []byte("1\n")
	r.setConfig(cfgJSON("", group("g1", "Home", 10, "")))
	r.pass()
	r.pass()
	if !r.has("rm -rf /etc/segap/ts/g1") {
		t.Fatalf("slot left:\n%s", r.callsText())
	}
}
