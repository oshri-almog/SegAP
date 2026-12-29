package compile

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// go test ./internal/linux/compile -run Golden -update rewrites testdata/golden-linux/*/ from each case's config.json,
// sysinfo.json, platform.json and radios.json.
var update = flag.Bool("update", false, "rewrite the golden files")

const (
	goldenDir = "../../../testdata/golden-linux"
	routerDir = "../../../testdata/golden"
)

func TestMain(m *testing.M) {
	flag.Parse()
	config.DeviceWord = platform.DefaultWord
	os.Exit(m.Run())
}

// inputs of a case. commands.sh is made and checked by the backend's tests.
var inputs = map[string]bool{"config.json": true, "sysinfo.json": true, "platform.json": true, "radios.json": true,
	"options.json": true, "commands.sh": true}

// testRadio is a radio of radios.json, with the widths its driver reports.
type testRadio struct {
	platform.Radio
	Widths map[string][]int `json:"widths"`
}

// The inputs are read once: some tests make a plan hundreds of times.
var inputFiles = map[string][]byte{}

func readInput(file string) ([]byte, error) {
	if data, ok := inputFiles[file]; ok {
		return data, nil
	}
	data, err := os.ReadFile(file)
	if err == nil {
		inputFiles[file] = data
	}
	return data, err
}

func readJSON(t *testing.T, file string, v any) {
	t.Helper()
	data, err := readInput(file)
	if err == nil {
		err = json.Unmarshal(data, v)
	}
	if err != nil {
		t.Fatalf("%s: %v", file, err)
	}
}

func loadOptions(t *testing.T, dir string) Options {
	t.Helper()
	o := Options{Widths: map[string]map[string][]int{}}
	readJSON(t, filepath.Join(dir, "platform.json"), &o.Platform)
	var radios []testRadio
	readJSON(t, filepath.Join(dir, "radios.json"), &radios)
	for _, r := range radios {
		o.Radios = append(o.Radios, r.Radio)
		o.Widths[r.PermMAC] = r.Widths
	}
	// Only a few cases have more: what the backend knows beyond the four files.
	if data, err := os.ReadFile(filepath.Join(dir, "options.json")); err == nil {
		var x struct {
			OwnChannel   int  `json:"ownChannel"`
			CloseForward bool `json:"closeForward"`
		}
		if err := json.Unmarshal(data, &x); err != nil {
			t.Fatal(err)
		}
		o.OwnChannel, o.CloseForward = x.OwnChannel, x.CloseForward
	}
	return o
}

func loadConfig(t *testing.T, dir string) *config.Config {
	t.Helper()
	data, err := readInput(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	c, err := config.Parse(data)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func loadSysInfo(t *testing.T, dir string) *render.SysInfo {
	t.Helper()
	var si render.SysInfo
	readJSON(t, filepath.Join(dir, "sysinfo.json"), &si)
	return &si
}

func plan(c *config.Config, si *render.SysInfo, o Options) *render.Plan {
	Adapt(c, si, o)
	p := render.Render(c, si)
	Compile(c, si, p, o)
	p.Suspended = si.Suspended // as the controller does
	return p
}

// outputs are the files of a case.
func outputs(c *config.Config, si *render.SysInfo, p *render.Plan) map[string]string {
	if probs := append(config.Validate(c), p.Problems...); len(probs) > 0 {
		var b strings.Builder
		for _, x := range probs {
			fmt.Fprintf(&b, "%s: %s\n", x.Path, x.Message)
		}
		return map[string]string{"problems.txt": b.String()}
	}
	out := map[string]string{"segap.nft": p.Nft, "sgfw.nft": p.Os.Fw, "warnings.txt": strings.Join(append(p.Warnings, ""), "\n")}
	for _, f := range p.Os.Files {
		out[path.Base(f.Path)] = f.Text
	}
	// What the engine and the backend do from the plan itself.
	rest := struct {
		Radios    []render.OsRadio  `json:"radios"`
		Files     []string          `json:"files"`
		TxPower   int               `json:"txPower,omitempty"`
		Bridges   []render.Bridge   `json:"bridges"`
		Ports     []render.Port     `json:"ports"`
		Rules     []string          `json:"rules"`
		Routes    []string          `json:"routes,omitempty"`
		Acl       *render.AclPlan   `json:"acl,omitempty"`
		Suspended map[string]string `json:"suspended,omitempty"`
	}{Radios: p.Os.Radios, Bridges: p.Bridges, Ports: p.Ports, Acl: p.Acl, Suspended: p.Suspended}
	for _, f := range p.Os.Files {
		rest.Files = append(rest.Files, f.Path+" for "+f.Unit)
	}
	for _, r := range p.Os.Radios {
		rest.TxPower = TxPower(p, r)
	}
	for _, r := range p.Rules {
		rest.Rules = append(rest.Rules, strings.Join(r.Args(), " "))
	}
	for _, r := range p.Routes {
		rest.Routes = append(rest.Routes, strings.Join(r.Args(), " "))
	}
	data, _ := json.MarshalIndent(rest, "", "  ")
	out["plan.json"] = string(data) + "\n"
	if s := render.UsbNetFor(c, si.Usb).Script(); s != "" {
		out["usb.sh"] = s
	}
	if s := render.TsScript(render.TsNodesFor(c, si)); s != "" {
		out["ts.sh"] = s
	}
	return out
}

func goldenCases(t *testing.T, root string) []string {
	t.Helper()
	dirs, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, d := range dirs {
		// flat-*: several networks on the built-in chip has tests of its own.
		if d.IsDir() && !strings.HasPrefix(d.Name(), "_") && !strings.HasPrefix(d.Name(), "flat-") {
			out = append(out, d.Name())
		}
	}
	return out
}

func TestGolden(t *testing.T) {
	cases := goldenCases(t, goldenDir)
	for _, name := range cases {
		t.Run(name, func(t *testing.T) {
			dir := filepath.Join(goldenDir, name)
			c, si := loadConfig(t, dir), loadSysInfo(t, dir)
			got := outputs(c, si, plan(c, si, loadOptions(t, dir)))
			old, err := os.ReadDir(dir)
			if err != nil {
				t.Fatal(err)
			}
			if *update {
				for _, f := range old {
					if !inputs[f.Name()] {
						_ = os.Remove(filepath.Join(dir, f.Name()))
					}
				}
				for f, text := range got {
					if err := os.WriteFile(filepath.Join(dir, f), []byte(text), 0o644); err != nil {
						t.Fatal(err)
					}
				}
				return
			}
			for _, f := range old {
				if _, ok := got[f.Name()]; !ok && !inputs[f.Name()] {
					t.Errorf("%s: in the golden files but not produced", f.Name())
				}
			}
			for f, text := range got {
				want, err := os.ReadFile(filepath.Join(dir, f))
				if err != nil {
					t.Errorf("%s: produced but not in the golden files (run with -update)", f)
				} else if string(want) != text {
					t.Errorf("%s differs from the golden file:\n--- want\n%s\n--- got\n%s", f, want, text)
				}
			}
		})
	}
	if len(cases) < 12 {
		t.Fatalf("only %d golden cases", len(cases))
	}
}
