package config

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

const aclBase = `{"ssid":"S","channel":6,"bssid":"02:00:00:00:00:01","groups":[
 {"id":"g1","name":"Home","password":"password-g1","gateway":"192.168.10.1","prefix":24,"dhcpStart":"192.168.10.100","dhcpEnd":"192.168.10.200"},
 {"id":"g2","name":"Kids","password":"password-g2","gateway":"192.168.20.1","prefix":24,"dhcpStart":"192.168.20.100","dhcpEnd":"192.168.20.200"}],
 "acl":%s}`

func withAcl(t *testing.T, acl string) *Config {
	t.Helper()
	c, err := Parse([]byte(strings.Replace(aclBase, "%s", acl, 1)))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestAclParsesAShare(t *testing.T) {
	c := withAcl(t, `{"rev":"7.3f2a","rules":[
	 {"id":"r1","action":"allow","src":[{"group":"g2"}],
	  "dst":[{"group":"g1","mac":"0E-5E-A1-00-00-10","ip":"192.168.10.50"},{"tailnet":"100.101.1.7/32"}],"proto":"tcp","ports":["631","9100","8000-8100","80-80"]},
	 {"id":"r2#1","action":"deny","src":[{"cidr":"10.1.2.3/16"},{"link":"u1","cidr":"192.168.150.9"}],"dst":[{"internet":true},{"self":true}],
	  "proto":"udp tcp","ports":[]},
	 {"id":"r3","action":"deny","src":[{"group":"g9"}],"dst":[{"link":"u7"}]}]}`)
	if probs := Validate(c); len(probs) != 0 {
		t.Fatalf("problems: %v", probs)
	}
	a := c.ACL()
	if a == nil || a.Rev != "7.3f2a" || len(a.Rules) != 3 {
		t.Fatalf("acl %+v", a)
	}
	r1 := a.Rules[0]
	if r1.ID != "r1" || !r1.Allow() || r1.Proto != "tcp" || !reflect.DeepEqual(r1.Ports, []string{"631", "9100", "8000-8100", "80"}) {
		t.Fatalf("r1 %+v", r1)
	}
	if want := []AclSelector{{Kind: AclGroup, Group: "g1", MAC: "0e:5e:a1:00:00:10", IP: "192.168.10.50"},
		{Kind: AclTailnet, CIDR: "100.101.1.7/32"}}; !reflect.DeepEqual(r1.Dst, want) {
		t.Fatalf("r1 dst %+v", r1.Dst)
	}
	r2 := a.Rules[1]
	if r2.Proto != "tcp udp" || len(r2.Ports) != 0 || r2.Allow() {
		t.Fatalf("r2 %+v", r2)
	}
	// Host bits are dropped; an address alone is a /32.
	if want := []AclSelector{{Kind: AclCIDR, CIDR: "10.1.0.0/16"}, {Kind: AclLink, Link: "u1", CIDR: "192.168.150.9/32"}}; !reflect.DeepEqual(r2.Src, want) {
		t.Fatalf("r2 src %+v", r2.Src)
	}
	if want := []AclSelector{{Kind: AclInternet}, {Kind: AclSelf}}; !reflect.DeepEqual(r2.Dst, want) {
		t.Fatalf("r2 dst %+v", r2.Dst)
	}
	// A network or link the router doesn't have is not a problem: the renderer skips it.
	if r3 := a.Rules[2]; r3.Src[0].Group != "g9" || r3.Dst[0].Link != "u7" || r3.Proto != "any" {
		t.Fatalf("r3 %+v", r3)
	}
}

func TestAclRevNumberAndAbsence(t *testing.T) {
	if a := withAcl(t, `{"rev":12,"rules":[]}`).ACL(); a == nil || a.Rev != "12" || len(a.Rules) != 0 {
		t.Fatalf("%+v", a)
	}
	if a := withAcl(t, `null`).ACL(); a != nil {
		t.Fatal("null acl")
	}
	c, _ := Parse([]byte(`{"ssid":"S"}`))
	if c.ACL() != nil {
		t.Fatal("no acl")
	}
	if a := withAcl(t, `{}`).ACL(); a == nil || a.Rev != "" || len(a.Rules) != 0 {
		t.Fatalf("empty acl %+v", a)
	}
}

// The share is the server's: the router keeps it exactly (Marshal never rewrites it).
func TestAclSurvivesARoundTrip(t *testing.T) {
	share := `{"rev":"7.3f2a","rules":[{"id":"r1","action":"allow","src":[{"group":"g2"}],"dst":[{"group":"g1","mac":"0E:5E:A1:00:00:10"}],"x":1}],"future":true}`
	c := withAcl(t, share)
	var o map[string]json.RawMessage
	if err := json.Unmarshal(c.Marshal(), &o); err != nil {
		t.Fatal(err)
	}
	var a, b any
	_ = json.Unmarshal(o["acl"], &a)
	_ = json.Unmarshal([]byte(share), &b)
	if !reflect.DeepEqual(a, b) {
		t.Fatalf("acl after a round trip: %s", o["acl"])
	}
	c2, _ := Parse(c.Marshal())
	if !reflect.DeepEqual(c2.ACL(), c.ACL()) {
		t.Fatal("parsed differently after a round trip")
	}
}

func TestAclSyntaxProblemsHavePaths(t *testing.T) {
	cases := []struct{ acl, path, msg string }{
		{`[]`, "acl", "The access policy (acl) must be an object"},
		{`{"rev":true}`, "acl.rev", "rev must be a string"},
		{`{"rules":{}}`, "acl.rules", "rules must be a list"},
		{`{"rules":[1]}`, "acl.rules[0]", "Access policy rule 1 must be an object"},
		{`{"rules":[{"action":"allow","src":[{"group":"g1"}],"dst":[{"self":true}]}]}`, "acl.rules[0].id", "rule 1: id is missing"},
		{`{"rules":[{"id":"a b","action":"allow","src":[{"group":"g1"}],"dst":[{"self":true}]}]}`, "acl.rules[0].id", "id must be 1-64"},
		{`{"rules":[{"id":"r1","action":"drop","src":[{"group":"g1"}],"dst":[{"self":true}]}]}`, "acl.rules[0].action", "rule r1: action must be allow or deny"},
		{`{"rules":[{"id":"r1","action":"allow","src":[],"dst":[{"self":true}]}]}`, "acl.rules[0].src", "src must be a list of at least one selector"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}]}]}`, "acl.rules[0].dst", "dst must be a list"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"self":true}],"proto":"sctp"}]}`, "acl.rules[0].proto", "proto must be"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"self":true}],"proto":"icmp","ports":["22"]}]}`, "acl.rules[0].ports", "ports need proto tcp"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"self":true}],"proto":"tcp","ports":["22","0"]}]}`, "acl.rules[0].ports[1]", "port '0' must be a port"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"self":true}],"proto":"tcp","ports":["9-8"]}]}`, "acl.rules[0].ports[0]", "port '9-8'"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"self":true}],"proto":"tcp","ports":["65536"]}]}`, "acl.rules[0].ports[0]", "port '65536'"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"self":true}],"proto":"tcp","ports":[22]}]}`, "acl.rules[0].ports[0]", "each port must be a string"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"},{"group":"g1","link":"u1"}],"dst":[{"self":true}]}]}`, "acl.rules[0].src[1]", "src[1] must have exactly one of"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{}],"dst":[{"self":true}]}]}`, "acl.rules[0].src[0]", "must have exactly one of"},
		{`{"rules":[{"id":"r1","action":"allow","src":["g1"],"dst":[{"self":true}]}]}`, "acl.rules[0].src[0]", "src[0] must be an object"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"G1"}],"dst":[{"self":true}]}]}`, "acl.rules[0].src[0].group", "'G1' is not a network id"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"link":7}],"dst":[{"self":true}]}]}`, "acl.rules[0].src[0].link", "link must be a USB link id"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1","mac":"zz"}],"dst":[{"self":true}]}]}`, "acl.rules[0].src[0].mac", "'zz' is not a MAC address"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"cidr":"10.0.0.0/8","mac":"aa:bb:cc:dd:ee:ff"}],"dst":[{"group":"g1"}]}]}`, "acl.rules[0].src[0].mac", "mac goes only with group"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1","ip":"1.2.3.4"}],"dst":[{"self":true}]}]}`, "acl.rules[0].src[0].ip", "ip goes only with group and mac"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"group":"g2","mac":"aa:bb:cc:dd:ee:ff","ip":"1.2.3"}]}]}`, "acl.rules[0].dst[0].ip", "'1.2.3' is not an IPv4 address"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"self":false}]}]}`, "acl.rules[0].dst[0].self", "self must be true"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"internet":1}]}]}`, "acl.rules[0].dst[0].internet", "internet must be true"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"tailnet":"fd7a:115c:a1e0::/48"}]}]}`, "acl.rules[0].dst[0].tailnet", "is not an IPv4 subnet"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"cidr":"10.0.0.0/33"}]}]}`, "acl.rules[0].dst[0].cidr", "'10.0.0.0/33' is not an IPv4 subnet"},
		{`{"rules":[{"id":"r1","action":"allow","src":[{"group":"g1"}],"dst":[{"link":"u1","cidr":"x"}]}]}`, "acl.rules[0].dst[0].cidr", "'x' is not an IPv4 subnet"},
	}
	for _, tc := range cases {
		c := withAcl(t, tc.acl)
		probs := Validate(c)
		found := false
		for _, p := range probs {
			if p.Path == tc.path && strings.Contains(p.Message, tc.msg) {
				found = true
			}
		}
		if !found {
			t.Errorf("%s: want %s: ...%s..., got %v", tc.acl, tc.path, tc.msg, probs)
		}
	}
}

// A rule with problems is not kept; the others are.
func TestAclBadRuleIsLeftOut(t *testing.T) {
	c := withAcl(t, `{"rules":[{"id":"r1","action":"nope","src":[{"group":"g1"}],"dst":[{"self":true}]},
	 {"id":"r2","action":"deny","src":[{"group":"g1"}],"dst":[{"self":true}]}]}`)
	if a := c.ACL(); len(a.Rules) != 1 || a.Rules[0].ID != "r2" {
		t.Fatalf("%+v", a.Rules)
	}
	if len(Validate(c)) != 1 {
		t.Fatalf("%v", Validate(c))
	}
}

func TestAclPortsAndCIDRs(t *testing.T) {
	for in, want := range map[string]string{"1": "1", "65535": "65535", "80-81": "80-81", "443-443": "443", " 53 ": "53"} {
		if got, ok := AclPort(in); !ok || got != want {
			t.Errorf("port %q: %q %v", in, got, ok)
		}
	}
	for _, bad := range []string{"", "0", "65536", "08", "1-", "-1", "5-4", "a", "1-2-3", "1 2"} {
		if _, ok := AclPort(bad); ok {
			t.Errorf("port %q accepted", bad)
		}
	}
	for in, want := range map[string]string{"10.1.2.3/8": "10.0.0.0/8", "1.2.3.4": "1.2.3.4/32", "0.0.0.0/0": "0.0.0.0/0"} {
		if got, ok := ParseAclCIDR(in); !ok || got != want {
			t.Errorf("cidr %q: %q %v", in, got, ok)
		}
	}
	for _, bad := range []string{"", "1.2.3", "1.2.3.4/33", "fd7a::/48", "1.2.3.4/"} {
		if _, ok := ParseAclCIDR(bad); ok {
			t.Errorf("cidr %q accepted", bad)
		}
	}
}
