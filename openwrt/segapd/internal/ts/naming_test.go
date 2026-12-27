package ts

import (
	"strings"
	"testing"
	"time"
)

// ts.authkey with the server's machine name (server/NODE-NAMING.md): the node logs in with it, keeps it on flash,
// and its later settings (and a restart of segapd) keep it; a name that isn't valid changes nothing.
func TestAuthKeyLoginWithTheServersName(t *testing.T) {
	r := needsLogin(t)
	r.m.Logf = (&capture{}).logf
	const name = "segap-gl-mt1300-7c33-home"
	waits := 0
	r.m.SetSleep(func(d time.Duration) {
		waits++
		r.clk.advance(d)
		if waits == 1 {
			r.local.set(sockG1, statusJSON("Running", map[string]any{"Self": map[string]any{"ID": "nXyZ789CNTRL", "HostName": name}}), `{}`)
		}
	})
	if state, err := r.m.AuthKeyLogin("g1", testKey, name, r.clk.now().Add(60*time.Second)); err != nil || state != "Running" {
		t.Fatal(state, err)
	}
	up := r.spawned("--auth-key=file:")
	if len(up) != 1 || !strings.Contains(up[0], " up --reset --hostname="+name+" ") {
		t.Fatalf("the key login:\n%s", strings.Join(up, "\n"))
	}
	if string(r.f.Files["/etc/segap/ts/g1/hostname"]) != name+"\n" {
		t.Fatalf("not kept: %q", r.f.Files["/etc/segap/ts/g1/hostname"])
	}
	if ns := r.m.Nodes(r.cfg)["g1"]; ns.Hostname != name {
		t.Fatalf("status %+v", ns)
	}
	// Its settings keep the name (not the config's segap-home), also after segapd restarts (the name is read again).
	r.m.hostnames = nil
	r.local.set(sockG1, statusJSON("Running", nil), `{"Hostname":"segap-home","AdvertiseRoutes":null}`)
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	if !r.has("/mnt/segap/segap/tailscale/tailscale --socket=/var/run/segap/ts/g1.sock set --hostname=" + name + " ") {
		t.Fatalf("settings:\n%s", r.callsText())
	}
	// A later ts.authkey without a name, or with one that isn't valid, keeps it.
	for _, h := range []string{"", "Bad_Name", "-x", strings.Repeat("a", 64)} {
		r.clk.advance(ProbeEvery)
		r.local.set(sockG1, statusJSON("Running", nil), `{"Hostname":"`+name+`"}`)
		r.pass()
		if _, err := r.m.AuthKeyLogin("g1", testKey, h, r.clk.now().Add(time.Minute)); err != nil {
			t.Fatal(err)
		}
		if string(r.f.Files["/etc/segap/ts/g1/hostname"]) != name+"\n" || r.m.specFor(r.cfg.Group("g1"), 1).Hostname != name {
			t.Fatalf("%q changed the name", h)
		}
	}
	// The name goes with the node's state.
	r.m.mu.Lock()
	r.m.removeState("g1")
	r.m.mu.Unlock()
	delete(r.f.Files, "/etc/segap/ts/g1/hostname") // the fake's rm -rf doesn't remove files
	if got := r.m.specFor(r.cfg.Group("g1"), 1).Hostname; got != "segap-home" {
		t.Fatalf("after removing the state: %s", got)
	}
}

func TestValidHostname(t *testing.T) {
	for h, ok := range map[string]bool{"segap-gl-mt1300-7c33": true, "a": true, "a-b": true, strings.Repeat("a", 63): true, "0abc": true,
		"": false, "-a": false, "a-": false, "A": false, "a_b": false, "a.b": false, strings.Repeat("a", 64): false, "a b": false} {
		if ValidHostname(h) != ok {
			t.Errorf("%q: %v", h, !ok)
		}
	}
}
