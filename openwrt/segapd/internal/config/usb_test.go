package config

import (
	"strings"
	"testing"
)

func usbCfg(t *testing.T, links string) *Config {
	t.Helper()
	c, err := Parse([]byte(`{"ssid":"S","channel":6,"groups":[` +
		`{"id":"g1","name":"Home","password":"password-1","gateway":"10.48.1.1","prefix":24,"dhcpStart":"10.48.1.100","dhcpEnd":"10.48.1.200","canReach":["u1"]},` +
		`{"id":"g2","name":"Field","password":"password-2","gateway":"192.168.20.1","prefix":24,"dhcpStart":"192.168.20.100","dhcpEnd":"192.168.20.200","uplink":"usb:u1"}` +
		`],"usbLinks":[` + links + `]}`))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestUsbUplinkMustBeAnInternetSource(t *testing.T) {
	msg := func(c *Config) string {
		var out []string
		for _, p := range Validate(c) {
			if p.Path == "groups[1].uplink" {
				out = append(out, p.Message)
			}
		}
		return strings.Join(out, "|")
	}
	c := usbCfg(t, `{"id":"u1","name":"Board","serial":"2A84859D0F1E","mode":"RC32_ROUTER","internetSource":true}`)
	if m := msg(c); m != "" {
		t.Fatal(m)
	}
	c = usbCfg(t, `{"id":"u1","name":"Board","serial":"2A84859D0F1E","mode":"RC32_ROUTER"}`)
	if m := msg(c); !strings.Contains(m, "Field: the USB link Board is not an internet source") {
		t.Fatal(m)
	}
	c = usbCfg(t, `{"id":"u1","name":"Board","serial":"2A84859D0F1E","mode":"PHONE_ROUTER","gateway":"10.49.1.1","peerIp":"10.49.1.2","internetSource":true}`)
	if m := msg(c); !strings.Contains(m, "not an internet source") {
		t.Fatal(m)
	}
}

func TestUsbLinkEditing(t *testing.T) {
	c := usbCfg(t, `{"id":"u1","name":"Board","serial":"2A84859D0F1E","mode":"RC32_ROUTER","internetSource":true,"canReach":["g1"],"extra":{"a":1}}`)
	if NormalizeSerial("2a:84:85:9d:0f:1e") != "2A84859D0F1E" || NormalizeSerial("2A-84-85-9D-0F-1E") != "2A84859D0F1E" || NormalizeSerial("xyz") != "" {
		t.Fatal("serial")
	}
	if l := c.UsbLinkBySerial("2A84859D0F1E"); l == nil || l.ID != "u1" || !strings.Contains(string(l.Clone().JSON()), `"extra"`) {
		t.Fatalf("%+v", l)
	}
	// A new link: the next free id, 10.48.K.0/24 clear of every network (Home has 10.48.1.0/24) and of extra.
	s := c.SuggestUsbLink("2a:84:85:9d:0f:2f", "", ModePhoneRouter, []string{"10.48.2.5/24"})
	if s.ID != "u2" || s.Name != "u2" || s.Serial != "2A84859D0F2F" || s.Mode != ModePhoneRouter || s.Gateway != "10.48.3.1" || s.PeerIP != "10.48.3.2" ||
		s.Prefix != 24 || !s.Enabled || s.DNS1 != "1.1.1.1" {
		t.Fatalf("%+v", s)
	}
	if c.SuggestUsbLink("X", "n", "anything", nil).Mode != ModeRC32Router {
		t.Fatal("mode")
	}
	c.SetUsbLink(s)
	c.SetReachFrom("u2", []string{"g2"})
	if strings.Join(c.ReachFrom("u2"), ",") != "g2" || strings.Join(c.ReachFrom("u1"), ",") != "g1" {
		t.Fatal(c.ReachFrom("u2"))
	}
	// Removing a link takes every access to it, and an uplink pinned to it, along.
	c.UsbLinks[1].CanReach = []string{"u1"}
	if !c.RemoveUsbLink("u1") || c.RemoveUsbLink("u1") {
		t.Fatal("remove")
	}
	if len(c.UsbLinks) != 1 || len(c.Group("g1").CanReach) != 0 || len(c.UsbLinks[0].CanReach) != 0 || c.Group("g2").UplinkName() != "auto" {
		t.Fatalf("%s", c.Marshal())
	}
	if !AddressingChanged(nil, s) || AddressingChanged(s, s.Clone()) {
		t.Fatal("addressing")
	}
	other := s.Clone()
	other.DNS2 = "9.9.9.9"
	if !AddressingChanged(s, other) {
		t.Fatal("dns2")
	}
	if _, err := ParseUsbLink([]byte(`{"name":"no id"}`)); err == nil {
		t.Fatal("no id")
	}
}
