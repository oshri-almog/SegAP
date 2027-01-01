package config

import (
	"strings"
	"testing"
)

func TestUplinkLanIsKeptAsItIs(t *testing.T) {
	group := func(extra string) string {
		return `{"ssid":"S","groups":[{"id":"g1","name":"A","password":"password1","gateway":"192.168.10.1","prefix":24,` +
			`"dhcpStart":"192.168.10.100","dhcpEnd":"192.168.10.200"` + extra + `}]}`
	}
	for extra, want := range map[string]bool{"": true, `,"uplinkLan":true`: true, `,"uplinkLan":false`: false} {
		c, err := Parse([]byte(group(extra)))
		if err != nil {
			t.Fatal(err)
		}
		if got := c.Groups[0].MayReachUplinkLan(); got != want {
			t.Errorf("%q: %v", extra, got)
		}
		if has := strings.Contains(string(c.Marshal()), "uplinkLan"); has != (extra != "") {
			t.Errorf("%q: written: %v", extra, has)
		}
	}
	c, err := Parse([]byte(group(`,"uplinkLan":"yes"`)))
	if err != nil {
		t.Fatal(err)
	}
	if probs := Validate(c); len(probs) != 1 || !strings.Contains(probs[0].Message, "uplinkLan") {
		t.Errorf("problems %v", probs)
	}
}
