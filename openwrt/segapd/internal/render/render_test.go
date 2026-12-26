package render

import (
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

func TestNamesFitLinuxAndFw4Limits(t *testing.T) {
	for _, id := range []string{"g1", "abcdefghi", "abcdefghij", "averyveryverylon"} {
		if b := BridgeName(id); len(b) > 15 || !strings.HasPrefix(b, "br-sg") {
			t.Errorf("bridge %q for %q", b, id)
		}
		if z := ZoneName(id); len(z) > 11 {
			t.Errorf("zone %q for %q", z, id)
		}
	}
	if BridgeName("abcdefghi") != "br-sg-abcdefghi" || BridgeName("abcdefghij") == BridgeName("abcdefghik") {
		t.Error("bridge names")
	}
	for b := range bandLabel {
		if p := PortName(b, 8); len(p) > 15 || !strings.Contains(p, "-v") {
			t.Errorf("port %q", p)
		}
	}
	if m := BridgeMAC("g1"); m != BridgeMAC("g1") || m == BridgeMAC("g2") || !strings.HasPrefix(m, "02:") {
		t.Error("bridge mac")
	}
	if _, ok := config.NormalizeMAC(BridgeMAC("g1")); !ok {
		t.Error("bridge mac format")
	}
}

func TestQuoteAndLines(t *testing.T) {
	if q := Quote(`it's`); q != `'it'\''s'` {
		t.Fatal(q)
	}
	s := Section{Config: "firewall", Name: "segap_r_g1_dns", Type: "rule", Opts: []Opt{
		{Name: "proto", Values: []string{"tcp", "udp"}, List: true}, {Name: "name", Values: []string{"a b"}},
	}}
	want := "set firewall.segap_r_g1_dns=rule\nadd_list firewall.segap_r_g1_dns.proto='tcp'\nadd_list firewall.segap_r_g1_dns.proto='udp'\nset firewall.segap_r_g1_dns.name='a b'"
	if got := strings.Join(s.Lines(), "\n"); got != want {
		t.Fatal(got)
	}
	// Order of options doesn't matter for comparisons with what UCI holds.
	r := s
	r.Opts = []Opt{s.Opts[1], s.Opts[0]}
	if r.Canon() != s.Canon() {
		t.Fatal("canon depends on order")
	}
	if (RadioOpt{Radio: "radio0", Option: "txpower"}).Line() != "delete wireless.radio0.txpower" {
		t.Fatal("delete line")
	}
}

func TestRadioWidths(t *testing.T) {
	c, _ := config.Parse([]byte(`{"ssid":"S","channel":3,"bandwidth40":true,"bands":["2g","5g"],"width5":80,"groups":[{"id":"g1","name":"A","password":"password1","gateway":"10.0.0.1","prefix":24,"dhcpStart":"10.0.0.10","dhcpEnd":"10.0.0.20"}]}`))
	for _, tc := range []struct{ h2, h5, want2, want5 string }{
		{"HT40", "VHT80", "HT40", "VHT80"},
		{"HE20", "HE80", "HE40", "HE80"},
		{"HT20", "HT40", "HT40", "HT40"}, // an HT-only 5 GHz radio can't do 80 MHz
	} {
		si := &SysInfo{Radios: []Radio{{Name: "radio0", Band: "2g", Htmode: tc.h2}, {Name: "radio1", Band: "5g", Htmode: tc.h5}}}
		p := Render(c, si)
		got := map[string]string{}
		for _, o := range p.RadioOpts {
			if o.Option == "htmode" {
				got[o.Radio] = o.Value
			}
		}
		if got["radio0"] != tc.want2 || got["radio1"] != tc.want5 {
			t.Errorf("%s/%s: got %v", tc.h2, tc.h5, got)
		}
	}
}

// Channel 0 is "auto" in UCI; keepWidth24 leaves the 2.4 GHz radio's own width, whatever bandwidth40 says.
func TestAuto24(t *testing.T) {
	const groups = `"groups":[{"id":"g1","name":"A","password":"password1","gateway":"10.0.0.1","prefix":24,"dhcpStart":"10.0.0.10","dhcpEnd":"10.0.0.20"}]`
	for _, tc := range []struct{ fields, radio, channel, htmode string }{
		{`"channel":0`, "HT40", "auto", "HT20"},
		{`"channel":0,"bandwidth40":true`, "HE20", "auto", "HE40"},
		{`"channel":11,"keepWidth24":true`, "HT40", "11", "HT40"},
		{`"channel":0,"keepWidth24":true,"bandwidth40":true`, "HE20", "auto", "HE20"},
	} {
		c, err := config.Parse([]byte(`{"ssid":"S",` + tc.fields + "," + groups + `}`))
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]string{}
		for _, o := range Render(c, &SysInfo{Radios: []Radio{{Name: "radio0", Band: "2g", Channel: "3", Htmode: tc.radio}}}).RadioOpts {
			got[o.Option] = o.Value
		}
		if got["channel"] != tc.channel || got["htmode"] != tc.htmode {
			t.Errorf("%s on %s: got %v", tc.fields, tc.radio, got)
		}
	}
}
