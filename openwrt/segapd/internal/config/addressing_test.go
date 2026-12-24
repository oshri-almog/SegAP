package config

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// planCfg: Home and Kids (switched off) already in the block, a board's link in it too, and the address plan's key.
func planCfg(t *testing.T, addressing string) *Config {
	t.Helper()
	js := `{"ssid":"S","channel":6,"bssid":"02:00:00:00:00:01","groups":[
	 {"id":"g1","name":"Home","password":"password-g1","gateway":"10.192.8.1","prefix":24,"dhcpStart":"10.192.8.100","dhcpEnd":"10.192.8.200"},
	 {"id":"g2","name":"Kids","password":"password-g2","gateway":"10.192.10.1","prefix":24,"dhcpStart":"10.192.10.100","dhcpEnd":"10.192.10.200","enabled":false}],
	 "usbLinks":[{"id":"u1","name":"B","serial":"2A84859D0F1E","mode":"PHONE_ROUTER","gateway":"10.192.9.1","prefix":24,"peerIp":"10.192.9.2",
	   "remoteSubnets":["10.192.11.0/24"]}]` + addressing + `}`
	c, err := Parse([]byte(js))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

const plan = `,"addressing":{"managed":true,"block":"10.192.8.0/21","prefix":24}`

func TestNewNetworkTakesTheFirstFreeSlashTwentyFourOfTheBlock(t *testing.T) {
	c := planCfg(t, plan)
	if b := c.AddressBlock(); b == nil || b.String() != "10.192.8.0/21" {
		t.Fatalf("block %v", b)
	}
	// .8 Home, .9 the link, .10 Kids (switched off: still taken), .11 behind the board.
	s, ok := c.NewNetworkSubnet(nil)
	if want := (NewSubnet{"10.192.12.1", 24, "10.192.12.100", "10.192.12.200"}); !ok || s != want {
		t.Fatalf("%+v %v", s, ok)
	}
	// The router's own subnets count too.
	if s, ok := c.NewNetworkSubnet([]string{"10.192.12.0/23", "junk"}); !ok || s.Gateway != "10.192.14.1" {
		t.Fatalf("%+v %v", s, ok)
	}
	// The new network is valid where it lands.
	g := &Group{ID: "g3", Name: "New", Password: "password-g3", Gateway: s.Gateway, Prefix: s.Prefix, DhcpStart: s.DhcpStart,
		DhcpEnd: s.DhcpEnd, LeaseHours: 12, DNS1: "1.1.1.1"}
	if probs := GroupProblems(g); len(probs) != 0 {
		t.Fatalf("problems %v", probs)
	}
}

func TestAFullBlockOrNoPlanKeepsTheDefaults(t *testing.T) {
	full := planCfg(t, `,"addressing":{"managed":true,"block":"10.192.8.0/22"}`)
	if _, ok := full.NewNetworkSubnet(nil); ok {
		t.Fatal("a full block gave a subnet")
	}
	// A block written with host bits is its network; a /24 block is one network.
	if b := planCfg(t, `,"addressing":{"managed":true,"block":"10.192.13.7/24","prefix":24.0}`).AddressBlock(); b == nil || b.String() != "10.192.13.0/24" {
		t.Fatalf("block %v", b)
	}
	for _, bad := range []string{"", `,"addressing":null`, `,"addressing":"10.192.8.0/21"`, `,"addressing":{"managed":false,"block":"10.192.8.0/21"}`,
		`,"addressing":{"managed":"true","block":"10.192.8.0/21"}`, `,"addressing":{"managed":true}`,
		`,"addressing":{"managed":true,"block":"10.192.8.0"}`, `,"addressing":{"managed":true,"block":"10.192.8.0/25"}`,
		`,"addressing":{"managed":true,"block":"10.0.0.0/7"}`, `,"addressing":{"managed":true,"block":"100.64.0.0/21"}`,
		`,"addressing":{"managed":true,"block":"10.192.8.0/21","prefix":23}`, `,"addressing":{"managed":true,"block":"10.192.8.0/21","prefix":"24"}`,
		`,"addressing":{"managed":true,"block":7}`} {
		c := planCfg(t, bad)
		if c.AddressBlock() != nil {
			t.Errorf("%s: a block", bad)
		}
		if _, ok := c.NewNetworkSubnet(nil); ok {
			t.Errorf("%s: a subnet", bad)
		}
		// Never a config problem.
		for _, p := range Validate(c) {
			if strings.Contains(p.Path, "addressing") || strings.Contains(p.Message, "ddress") {
				t.Errorf("%s: problem %v", bad, p)
			}
		}
	}
	// A fresh config has no key: today's defaults.
	if d := Default(); d.AddressBlock() != nil || d.Groups[0].Gateway != "192.168.10.1" {
		t.Fatal("default config")
	}
}

// The key survives every way the router changes its config: save (Marshal, which the API, LuCI's apply, config.put
// and the USB link editing all go through), Normalize, a profile switch, a network switched on or off.
func TestAddressingSurvivesEveryChange(t *testing.T) {
	key := `{"managed":true,"block":"10.192.8.0/21","prefix":24,"future":[1,2]}`
	c := planCfg(t, `,"addressing":`+key)
	check := func(what string, c *Config) {
		t.Helper()
		var o map[string]json.RawMessage
		if err := json.Unmarshal(c.Marshal(), &o); err != nil {
			t.Fatal(err)
		}
		var got, want any
		_ = json.Unmarshal(o["addressing"], &got)
		_ = json.Unmarshal([]byte(key), &want)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: addressing is %s", what, o["addressing"])
		}
	}
	check("marshal", c)
	c.Normalize()
	check("normalize", c)
	c2, _ := Parse(c.Marshal())
	check("parse again", c2)
	if _, err := c2.SetGroupEnabled("g2", true); err != nil {
		t.Fatal(err)
	}
	check("network on", c2)
	c2.Profiles = append(c2.Profiles, c2.asProfile("p2", "Other", nil))
	c3, err := c2.SelectProfile("p2")
	if err != nil {
		t.Fatal(err)
	}
	check("profile select", c3)
	c3.SetUsbLink(c3.SuggestUsbLink("2A84859D0F1F", "", ModeRC32Router, nil))
	c3.RemoveUsbLink("u1")
	check("USB link edits", c3)
	// Profiles never carry it.
	for _, p := range c3.Profiles {
		if _, ok := p.raw["addressing"]; ok {
			t.Fatal("a profile holds the address plan")
		}
	}
}
