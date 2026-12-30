package compile

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The device's own USB port beside the networks of the golden case "vlan". A case has the port's files as they are on the
// device: usbport.json (settings) and state.json (how it works now). check.sh there gives the results to the real nft.
const usbLanDir = "../../../testdata/golden-linux-otg"

// withPort is the case "vlan" on a device whose USB port has these files. country: false is a device that nobody has
// set up yet.
func withPort(t *testing.T, settings, state string, country bool) (*config.Config, *render.SysInfo, Options) {
	t.Helper()
	c, si, o := golden(t, "vlan")
	if !country {
		o.Platform.Country = ""
	}
	f := system.NewFake()
	f.Files[usbport.File], f.Files[usbport.RunDir+"/state.json"] = []byte(settings), []byte(state)
	o.UsbLan = usbport.LanZone(f)
	var st usbport.State
	if err := json.Unmarshal([]byte(state), &st); err != nil {
		t.Fatal(err)
	}
	si.Interfaces = append(si.Interfaces, render.Iface{Name: usbport.Dev, Up: true, Device: usbport.Dev, Gateway: st.Gateway,
		Default: st.Up, Addrs: []string{config.CIDR(st.Address, st.Prefix)}, Metric: 2000})
	return c, si, o
}

func portCase(t *testing.T, name string) (*config.Config, *render.SysInfo, Options) {
	t.Helper()
	text := func(file string) string {
		data, err := os.ReadFile(filepath.Join(usbLanDir, name, file))
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	return withPort(t, text("usbport.json"), text("state.json"), name != "otg-lan-no-networks")
}

func TestUsbLanGolden(t *testing.T) {
	c, si, o := golden(t, "vlan")
	without := plan(c, si, o)
	for _, name := range []string{"otg-off", "otg-lan", "otg-lan-home-closed", "otg-lan-no-internet", "otg-lan-no-networks", "otg-wan"} {
		t.Run(name, func(t *testing.T) {
			c, si, o := portCase(t, name)
			p := plan(c, si, o)
			if len(p.Problems) > 0 {
				t.Fatal(messages(p))
			}
			for f, text := range map[string]string{"sgfw.nft": p.Os.Fw, "warnings.txt": strings.Join(append(p.Warnings, ""), "\n")} {
				file := filepath.Join(usbLanDir, name, f)
				if *update {
					if err := os.WriteFile(file, []byte(text), 0o644); err != nil {
						t.Fatal(err)
					}
				}
				if want, err := os.ReadFile(file); err != nil || string(want) != text {
					t.Errorf("%s differs from the golden file (%v):\n%s", f, err, text)
				}
			}
			if lan := strings.HasPrefix(name, "otg-lan"); lan != (p.Os.UsbLan != "") || lan != strings.Contains(p.Os.Fw, "chain "+usbport.OnwardChain+" ") {
				t.Errorf("the zone: %q", p.Os.UsbLan)
			}
			if name == "otg-off" && p.Os.Fw != without.Os.Fw {
				t.Error("off changes the firewall: only the port's own table is about it")
			}
			if name == "otg-lan-no-networks" {
				if len(p.Bridges)+len(p.Os.Files)+len(p.Os.Radios) > 0 || p.Nft != "" {
					t.Errorf("something of a network: %+v", p)
				}
				return
			}
			// The port is the firewall's business alone.
			p.Os.Fw, p.Os.UsbLan = without.Os.Fw, ""
			if !reflect.DeepEqual(p, without) {
				t.Errorf("more than the firewall changed:\n%+v\n%+v", p, without)
			}
		})
	}
}

const lanState = `{"role":"lan","address":"192.168.198.1","prefix":24}`

func TestUsbLanOnlyWhatIsTicked(t *testing.T) {
	c, si, o := golden(t, "access-policy")
	z := &usbport.Zone{Net: "192.168.198.0/24", Address: "192.168.198.1", CanReach: []string{"g2"}}
	o.UsbLan = z
	p := plan(c, si, o)
	fwd := chainOf(t, p, usbport.OnwardChain)
	if !strings.Contains(fwd, `oifname "br-sg-g2" goto ok`) || strings.Count(fwd, "goto ok") != 2 || strings.Contains(fwd, "ACL") {
		t.Errorf("not g2 alone:\n%s", fwd)
	}
	if in := chainOf(t, p, "in_otg"); strings.Contains(in, "tcp dport") {
		t.Errorf("SSH without \"manage\":\n%s", in)
	}
	// The policy lets networks send to addresses; the computer on the cable has one, too. So the port's rule comes first.
	hook := chainOf(t, p, "forward")
	if !strings.Contains(hook, "policy accept;\n\t\toifname \"usbotg0\" jump to_otg\n") {
		t.Errorf("a network's rules come first:\n%s", hook)
	}
	// A network that is switched off, or suspended, isn't there to reach.
	c, si, o = golden(t, "access-policy")
	o.UsbLan, c.Group("g2").Enabled = z, false
	if fwd := chainOf(t, plan(c, si, o), usbport.OnwardChain); strings.Contains(fwd, "br-sg") {
		t.Errorf("%s", fwd)
	}
}

// The default config on a device without a country: only the port runs, and only in the role LAN.
func TestUsbLanWithoutACountry(t *testing.T) {
	for role, state := range map[string]string{"off": `{"role":"off","address":"10.55.0.1","prefix":28}`, "lan": lanState} {
		_, si, o := withPort(t, `{"role":"`+role+`"}`, state, false)
		p := plan(config.Default(), si, o)
		if refused := strings.Contains(messages(p), "Set the Wi-Fi country"); refused != (role == "off") {
			t.Errorf("%s: %s", role, messages(p))
		}
		if role == "lan" && (len(p.Suspended) != 2 || len(p.Os.Files) > 0) {
			t.Errorf("a network runs without a country: %+v", p)
		}
	}
}

// A network pinned to the port gets out there in the role wan. In the others its way is closed: no zone of its own opens
// the computer on the cable.
func TestPinnedToTheUsbPort(t *testing.T) {
	for role, state := range map[string]string{"off": `{"role":"off","address":"10.55.0.1","prefix":28}`, "lan": lanState,
		"wan": `{"role":"wan","address":"10.48.1.2","prefix":24,"gateway":"10.48.1.1","up":true}`} {
		c, si, o := withPort(t, `{"role":"`+role+`"}`, state, true)
		dev := usbport.Dev
		c.Group("g1").Uplink = &dev
		p := plan(c, si, o)
		if len(p.Problems) > 0 {
			t.Fatal(messages(p))
		}
		fwd := chainOf(t, p, "fw_sg_g1")
		if strings.Contains(fwd, usbport.Dev) || strings.Contains(p.Os.Fw, `elements = { "wlan0", "usbotg0" }`) != (role == "wan") {
			t.Errorf("%s:\n%s", role, p.Os.Fw)
		}
	}
}

func TestUsbLanChanged(t *testing.T) {
	c, si, o := withPort(t, `{"role":"lan"}`, lanState, true)
	p, z := plan(c, si, o), *o.UsbLan
	other := z
	other.Internet = false
	none := plan(golden(t, "vlan"))
	switch {
	case UsbLanChanged(p, &z), UsbLanChanged(none, nil), UsbLanChanged(nil, &z), UsbLanChanged(&render.Plan{}, &z):
		t.Error("a new plan for nothing")
	case !UsbLanChanged(p, nil), !UsbLanChanged(p, &other), !UsbLanChanged(none, &z):
		t.Error("the change is missed")
	}

	// Open connections of the port's subnet end with every change of what they stand on.
	c, si, o = withPort(t, `{"role":"lan"}`, lanState, true)
	o.UsbLan = &other
	tighter := plan(c, si, o)
	for _, x := range []struct {
		prev, n *render.Plan
		want    string
	}{{p, tighter, z.Net}, {p, none, z.Net}, {p, &render.Plan{}, z.Net}, {p, p, ""}, {none, p, ""}, {nil, p, ""}, {&render.Plan{}, p, ""}} {
		if got := UsbLanEnds(x.prev, x.n); got != x.want {
			t.Errorf("connections of %q end, want %q", got, x.want)
		}
	}
	if !p.Forwards() || !none.Forwards() || (&render.Plan{}).Forwards() || (&render.Plan{Os: &render.OsPlan{}}).Forwards() ||
		!(&render.Plan{Os: p.Os}).Forwards() {
		t.Error("Forwards")
	}
}
