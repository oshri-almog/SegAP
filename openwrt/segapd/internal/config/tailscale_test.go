package config

import (
	"strings"
	"testing"
)

func TestTailscaleHostname(t *testing.T) {
	for _, c := range []struct{ id, name, want string }{
		{"g1", "Home", "segap-home"},
		{"g2", "Guest Wi-Fi!", "segap-guest-wi-fi"},
		{"g3", "  --Kids' room--  ", "segap-kids-room"},
		{"g4", "Café № 5", "segap-caf-5"},
		{"g5", "!!!", "segap-g5"},
		{"g6", "", "segap-g6"},
		{"g7", strings.Repeat("a", 49) + "-b" + strings.Repeat("c", 10), "segap-" + strings.Repeat("a", 49)},
		{"g8", strings.Repeat("x", 60), "segap-" + strings.Repeat("x", 50)},
	} {
		g := &Group{ID: c.id, Name: c.name}
		if got := g.TailscaleHostname(); got != c.want {
			t.Errorf("%q: %q, want %q", c.name, got, c.want)
		}
	}
}

func TestHasTsNode(t *testing.T) {
	cases := []struct {
		g    Group
		node bool
		exit string
	}{
		{Group{ExitNodeIP: "100.64.0.1", Internet: true}, true, "100.64.0.1"},
		{Group{ExitNodeIP: " 100.64.0.1 ", Internet: true}, true, "100.64.0.1"},
		{Group{ExitNodeIP: "100.64.0.1", Internet: false}, false, ""}, // only with internet, as the app writes it
		{Group{ShareSubnet: true}, true, ""},
		{Group{Tailscale: true}, false, ""}, // the router's own Tailscale: no node
	}
	for i, c := range cases {
		if c.g.HasTsNode() != c.node || c.g.ExitIP() != c.exit {
			t.Errorf("%d: node %v exit %q", i, c.g.HasTsNode(), c.g.ExitIP())
		}
	}
}

func TestTailscaleStorageValidation(t *testing.T) {
	for _, c := range []struct {
		value string
		bad   bool
	}{
		{`"/mnt/segap"`, false}, {`"/mnt/sda1/"`, false}, {`""`, false}, {`null`, false},
		{`"/"`, true}, {`"/etc/segap"`, true}, {`"/tmp/card"`, true}, {`"/overlay"`, true}, {`"mnt/sda1"`, true},
		{`"/mnt/../etc"`, true}, {`"/mnt/my card"`, true}, {`"/mnt/x;reboot"`, true}, {`42`, true},
	} {
		cfg, err := Parse([]byte(`{"ssid":"SegAP","tailscaleStorage":` + c.value + `}`))
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, p := range Validate(cfg) {
			found = found || p.Path == "tailscaleStorage"
		}
		if found != c.bad {
			t.Errorf("%s: problem %v", c.value, found)
		}
	}
}
