package backend

import (
	"encoding/json"
	"flag"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// go test ./internal/linux/backend -run Golden -update rewrites the cases' commands.sh.
var update = flag.Bool("update", false, "rewrite the golden files")

const goldenDir = "../../../testdata/golden-linux"

// The cases of package compile, on a pretended device: the files must arrive as compile made them, and commands.sh is
// everything segapd changes on a device where SegAP isn't set up yet, but for systemd's settings (host.SystemdOn).
func TestGoldenCommands(t *testing.T) {
	for _, name := range []string{"vlan", "two-radios", "single", "access-policy", "home-closed", "no-adapter", "no-uplink", "suspended",
		"one-radio-both-bands-own-2g", "vlan-2g-special-chars"} {
		t.Run(name, func(t *testing.T) {
			dir := filepath.Join(goldenDir, name)
			golden := func(f string) string {
				data, err := os.ReadFile(filepath.Join(dir, f))
				if err != nil && !os.IsNotExist(err) {
					t.Fatal(err)
				}
				return string(data)
			}
			read := func(f string, v any) {
				if err := json.Unmarshal([]byte(golden(f)), v); err != nil {
					t.Fatal(f, err)
				}
			}
			var radios []platform.Radio
			var si render.SysInfo
			var st platform.Settings
			read("radios.json", &radios)
			read("sysinfo.json", &si)
			read("platform.json", &st)

			p := newPi(t, radios...)
			p.lax, p.reg = true, st.Country
			if !strings.Contains(golden("options.json"), `"closeForward": true`) {
				p.f.Files["/etc/sysctl.d/99-routing.conf"] = []byte("net.ipv4.ip_forward=1\n")
				p.setForward("1")
			}
			p.routes = nil
			for _, r := range radios {
				d := p.devs[r.Netdev]
				d.addrs, d.channel = nil, r.Channel
				if r.Channel == 0 {
					d.ssid = ""
				}
			}
			p.uplink("eth0", "", "", 0)
			for _, i := range si.Interfaces {
				p.uplink(i.Device, i.Addrs[0], i.Gateway, i.Metric)
				p.devs[i.Device].addrs = i.Addrs
			}
			p.f.Files["/etc/segap/platform.json"] = []byte(golden("platform.json"))
			p.daemon().c.Init()
			if err := host.SystemdOn(p); err != nil {
				t.Fatal(err)
			}
			p.f.Calls = nil
			p.mustApply(json.RawMessage(golden("config.json")), "")

			names := map[string]string{} // text -> golden file
			for f, d := range p.f.Files {
				base := path.Base(f)
				want := golden(base)
				if !strings.HasPrefix(f, "/run/segap/") || want == "" {
					continue
				}
				// (The tables' files also have the sets' elements.)
				if got := string(d); got != want && !(strings.HasSuffix(base, ".nft") && strings.HasPrefix(got, want)) {
					w, g := strings.Split(want, "\n"), strings.Split(got, "\n")
					n := 0
					for n < min(len(w), len(g)) && w[n] == g[n] {
						n++
					}
					t.Errorf("%s isn't the plan's from line %d on:\n%s\nwant\n%s", f, n+1, strings.Join(g[n:min(n+3, len(g))], "\n"), strings.Join(w[n:min(n+3, len(w))], "\n"))
				}
				names[f] = base
			}
			for _, f := range []string{"sgfw.nft", "segap.nft", "dnsmasq-dhcp.conf"} {
				if golden(f) != "" && names["/run/segap/"+f] == "" {
					t.Errorf("%s was not written", f)
				}
			}
			text := commands(p.f.Calls, names, p.dir)
			file := filepath.Join(dir, "commands.sh")
			if *update {
				if err := os.WriteFile(file, []byte(text), 0o644); err != nil {
					t.Fatal(err)
				}
			} else if golden("commands.sh") != text {
				t.Errorf("commands.sh differs (run with -update):\n%s", text)
			}
		})
	}
}

// commands is what was done, without the contents of files that are golden themselves and of segapd's own notes.
func commands(calls []string, names map[string]string, dir string) string {
	var b strings.Builder
	b.WriteString("#!/bin/sh\n# What segapd changes to apply this config on a device where SegAP is not set up yet, in this order.\n\n")
	for _, c := range calls {
		c = strings.ReplaceAll(c, dir, platform.RunDir)
		line, rest, _ := strings.Cut(c, "\n")
		file, isFile := strings.CutPrefix(line, "cat > ")
		file = strings.TrimSuffix(file, " <<'EOF'")
		switch {
		case isFile && names[file] != "":
			b.WriteString("cat " + names[file] + " > " + file + "\n")
			if n := strings.Index(rest, "\nadd element "); strings.HasSuffix(file, ".nft") && n >= 0 {
				for _, l := range strings.Split(strings.TrimSuffix(rest[n+1:], "EOF"), "\n") {
					if l != "" {
						b.WriteString("#   and: " + l + "\n")
					}
				}
			}
		case isFile && (strings.HasPrefix(file, "/run/segap/") || strings.HasPrefix(file, "/etc/segap/")):
			b.WriteString("# note: " + file + "\n")
		case strings.HasPrefix(line, "rm -f /run/segap/"):
			b.WriteString("# note removed: " + strings.TrimPrefix(line, "rm -f ") + "\n")
		default:
			b.WriteString(c + "\n")
		}
	}
	return b.String()
}

var _ system.System = (*pi)(nil)
