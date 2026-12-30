package wifi

import (
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/compile"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// What compile writes (its golden files) is what this package reads: the unit's name, the settings, the password list,
// the ports and the bridges they are in.
func TestThePlansOfCompile(t *testing.T) {
	const dir = "../../../testdata/golden-linux"
	plans, err := filepath.Glob(dir + "/*/plan.json")
	if err != nil || len(plans) < 10 {
		t.Fatal(len(plans), err)
	}
	seen := map[string]int{}
	for _, file := range plans {
		read := func(name string) []byte {
			data, err := os.ReadFile(filepath.Join(filepath.Dir(file), path.Base(name)))
			if err != nil {
				t.Fatal(err)
			}
			return data
		}
		var plan struct {
			Radios []render.OsRadio
			Ports  []render.Port
		}
		if err := json.Unmarshal(read("plan.json"), &plan); err != nil {
			t.Fatal(err)
		}
		for _, r := range plan.Radios {
			what := filepath.Base(filepath.Dir(file)) + " " + r.Ifname
			seen[r.Mode]++
			f := system.NewFake()
			f.Files[compile.ApConf(r.Band)] = read(compile.ApConf(r.Band))
			ports, _ := json.Marshal(plan.Ports)
			m := New(f, nil)
			f.Files[m.PortsFile] = ports
			if Unit(r.Ifname) != compile.ApUnit(r.Band) || r.MAC == "" {
				t.Errorf("%s: unit %s, MAC %q", what, Unit(r.Ifname), r.MAC)
			}
			c, err := m.readConf(r.Ifname)
			if err != nil || c.dir != platform.HostapdDir || c.pskFile != compile.PskFile(r.Ifname) || c.country == "" || c.channel != r.Channel {
				t.Fatalf("%s: %+v %v", what, c, err)
			}
			psk, err := parsePSK(string(read(c.pskFile)))
			if err != nil {
				t.Fatalf("%s: %v", what, err)
			}
			a := &ap{ifname: r.Ifname, ports: m.wantedPorts(r.Ifname)}
			if len(a.ports) != len(psk) || len(psk) == 0 {
				t.Errorf("%s: %d ports, %d passwords", what, len(a.ports), len(psk))
			}
			for _, p := range psk {
				if a.bridgeOfVlan(p.Vlan) == "" {
					t.Errorf("%s: number %d has no network", what, p.Vlan)
				}
			}
			apart := apartPorts(a.ifname, a.ports)
			for _, p := range a.ports {
				if want := p.Isolated && r.Mode == compile.ModeVlan; p.DropLocal != want || slices.Contains(apart, p.Name) != want {
					t.Errorf("%s: %+v: a rule of its own: %v", what, p, !want)
				}
			}
			seen["apart"] += len(apart)
		}
	}
	if seen[compile.ModeVlan] == 0 || seen[compile.ModeSingle] == 0 || seen["apart"] == 0 {
		t.Errorf("not every mode was there: %v", seen)
	}
}

// The mark of the packets that sgfw let pass is written down twice.
func TestOneMark(t *testing.T) {
	a, err := strconv.ParseUint(host.Mark, 0, 32)
	b, err2 := strconv.ParseUint(compile.Mark, 0, 32)
	if err != nil || err2 != nil || a != b || a != 1<<24 {
		t.Errorf("%s in host, %s in compile", host.Mark, compile.Mark)
	}
}
