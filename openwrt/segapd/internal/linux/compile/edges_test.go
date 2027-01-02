package compile

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// chainOf is the text of one chain of table inet sgfw.
func chainOf(t *testing.T, p *render.Plan, name string) string {
	t.Helper()
	if p.Os == nil {
		t.Fatalf("no plan: %s", messages(p))
	}
	_, chain, ok := strings.Cut(p.Os.Fw, "\tchain "+name+" {\n")
	if !ok {
		t.Fatalf("no chain %s in\n%s", name, p.Os.Fw)
	}
	chain, _, _ = strings.Cut(chain, "\t}\n")
	return chain
}

// "wan" is the cable, not a board that no link uses, although the board gave the device its best default route.
func TestWanIsNeverABoard(t *testing.T) {
	c, si, o := golden(t, "vlan")
	wan, strict := "wan", true
	c.Groups[0].Uplink, c.Groups[0].UplinkStrict = &wan, &strict
	si.Interfaces = append(si.Interfaces,
		render.Iface{Name: "eth1", Device: "eth1", Up: true, Default: true, Gateway: "192.168.172.1", Addrs: []string{"192.168.172.2/24"}, Metric: 100},
		render.Iface{Name: "eth0", Device: "eth0", Up: true, Default: true, Gateway: "10.20.0.1", Addrs: []string{"10.20.0.50/24"}, Metric: 101})
	si.Usb = &render.UsbInfo{Netdevs: []string{"eth1"}}
	p := plan(c, si, o)
	if len(p.Routes) != 1 || p.Routes[0].Dev != "eth0" {
		t.Errorf("routes %+v, want one through eth0", p.Routes)
	}
}

// A closed network pinned to a VPN finds its own DNS server at home, and nothing else there.
func TestClosedNetworkOnVpnKeepsItsDNS(t *testing.T) {
	c, si, o := golden(t, "vlan")
	vpn, no := "wg0", false
	g := c.Groups[1]
	g.Uplink, g.UplinkLan, g.DNS1 = &vpn, &no, "192.168.1.53"
	si.Interfaces = append(si.Interfaces, render.Iface{Name: "wg0", Device: "wg0", Up: true, Addrs: []string{"10.9.0.2/32"}})
	var home []string
	for _, l := range strings.Split(chainOf(t, plan(c, si, o), "fw_sg_g2"), "\n") {
		if strings.Contains(l, "@uplinks") && strings.HasSuffix(l, "goto ok") {
			home = append(home, strings.TrimSpace(l))
		}
	}
	want := "oifname @uplinks ip daddr 192.168.1.53 meta l4proto { tcp, udp } th dport 53 goto ok"
	if len(home) != 1 || home[0] != want {
		t.Errorf("into the home network: %q, want only %q", home, want)
	}
}

// What the policy says about any source holds for the devices a Tailscale node lets in, before the node's own rules.
func TestPolicyForAnySourceHoldsForNodes(t *testing.T) {
	_, si, o := golden(t, "tailscale")
	data, err := readInput(filepath.Join(goldenDir, "tailscale", "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatal(err)
	}
	raw["acl"] = json.RawMessage(`{"rev":"1","rules":[{"id":"r1","action":"deny","src":[{"cidr":"0.0.0.0/0"}],"dst":[{"group":"g3"}]}]}`)
	if data, err = json.Marshal(raw); err != nil {
		t.Fatal(err)
	}
	c, err := config.Parse(data)
	if err != nil {
		t.Fatal(err)
	}
	p := plan(c, si, o)
	chain := chainOf(t, p, "fw_sgt3")
	deny, allow := strings.Index(chain, `goto no comment "SegAP ACL r1"`), strings.Index(chain, `goto ok comment "SegAP g3 shared`)
	if deny < 0 || allow < 0 || deny > allow {
		t.Errorf("the node's link:\n%s", chain)
	}
	if !strings.Contains(chainOf(t, p, "to_segap"), `goto no comment "SegAP ACL r1"`) {
		t.Error("the rule is gone from where it was")
	}
}

// Nothing leaves with a device's own address where addresses are translated: every way out drops what the NAT can't
// handle, before anything is let through.
func TestNoUntranslatedPacketLeaves(t *testing.T) {
	for _, x := range []struct {
		golden string
		chains []string
		out    []string
	}{
		{"vlan", []string{"fw_sg_g1", "fw_sg_g2"}, []string{"oifname @uplinks"}},
		{"uplinks", []string{"fw_sg_g3"}, []string{"oifname @uplinks", `oifname "wg0"`}},
		{"usb-board", []string{"fw_sg_g1", "fw_su_u2"}, []string{"oifname @uplinks", `oifname "usb0"`}},
	} {
		c, si, o := golden(t, x.golden)
		p := plan(c, si, o)
		for _, name := range x.chains {
			chain := chainOf(t, p, name)
			_, rest, _ := strings.Cut(chain, "\n") // the replies
			for _, out := range x.out {
				line := "ct state invalid " + out + " drop\n"
				if at := strings.Index(rest, line); at < 0 || strings.Contains(rest[:at], "goto ok") {
					t.Errorf("%s: %s lacks %q at its start:\n%s", x.golden, name, line, chain)
				}
			}
		}
	}
}

// ip_forward is IPv4's switch. IPv6 that the device routed before SegAP came goes on.
func TestClosedForwardLeavesIPv6(t *testing.T) {
	c, si, o := golden(t, "vlan")
	chain := strings.TrimRight(chainOf(t, plan(c, si, o), "others"), "\n")
	if last := chain[strings.LastIndex(chain, "\n")+1:]; last != "\t\tmeta nfproto ipv4 counter drop" {
		t.Errorf("ends with %q", last)
	}
}

// A redirect of another program from some port to the web page doesn't open it either.
func TestRedirectedGuiStaysClosed(t *testing.T) {
	c, si, o := golden(t, "access-policy")
	chain := chainOf(t, plan(c, si, o), "in_sg_g1")
	guard, open := strings.Index(chain, "\t\ttcp dport { 22, 8443 } goto no\n"), strings.Index(chain, `comment "SegAP ACL r3"`)
	if guard < 0 || open < guard {
		t.Errorf("the policy comes first:\n%s", chain)
	}
}

// Where no Tailscale node can run, a network with an exit node has no internet, whatever else would let it out; the home
// network and SegAP's other networks are as before.
func TestNoNodesNoInternet(t *testing.T) {
	for _, name := range goldenCases(t, goldenDir) {
		c, si, o := golden(t, name)
		before := plan(c, si, o)
		if before.Os == nil {
			continue
		}
		c, si, o = golden(t, name)
		o.NoNodes = "user namespaces are switched off"
		p, cut := plan(c, si, o), 0
		for _, g := range p.Groups {
			fw, was := chainOf(t, p, "fw_"+render.ZoneName(g.ID)), chainOf(t, before, "fw_"+render.ZoneName(g.ID))
			in, inWas := chainOf(t, p, "in_"+render.ZoneName(g.ID)), chainOf(t, before, "in_"+render.ZoneName(g.ID))
			if c.Group(g.ID).UsesExitNode() {
				cut++
				inWas = "\t\tmeta l4proto { tcp, udp } ct original proto-dst 53 goto no\n" + inWas
				was = "\t\tip daddr != @home4 goto no\n" + was
				if !strings.Contains(strings.Join(p.Warnings, "\n"), g.Name+" has no internet") {
					t.Errorf("%s: nothing says why %s has no internet: %q", name, g.Name, p.Warnings)
				}
			}
			if fw != was || in != inWas {
				t.Errorf("%s: %s has the rules\n%s%s\ninstead of\n%s%s", name, g.ID, in, fw, inWas, was)
			}
		}
		if len(p.Warnings) != len(before.Warnings)+cut {
			t.Errorf("%s: %q", name, p.Warnings)
		}
		if name == "tailscale" && cut == 0 {
			t.Error("the case has no network with an exit node any more")
		}
	}
}
