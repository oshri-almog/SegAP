package apply

import (
	"flag"
	"os"
	"path/filepath"
	"sort"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// go test ./internal/apply -run Golden -update rewrites testdata/golden/*/ from config.json + sysinfo.json.
var update = flag.Bool("update", false, "rewrite the golden files")

var outputNames = []string{"uci.batch", "dnsmasq.conf", "segap.nft", "commands.sh", "usb.sh", "ts.sh", "warnings.txt", "problems.txt"}

func TestGolden(t *testing.T) {
	root := filepath.Join("..", "..", "testdata", "golden")
	dirs, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, d := range dirs {
		if !d.IsDir() || d.Name()[0] == '_' {
			continue
		}
		n++
		dir := filepath.Join(root, d.Name())
		t.Run(d.Name(), func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join(dir, "config.json"))
			if err != nil {
				t.Fatal(err)
			}
			cfg, err := config.Parse(data)
			if err != nil {
				t.Fatal(err)
			}
			si, err := render.LoadSysInfo(filepath.Join(dir, "sysinfo.json"))
			if err != nil {
				t.Fatal(err)
			}
			files := RenderFiles(cfg, si)
			if *update {
				for _, name := range outputNames {
					p := filepath.Join(dir, name)
					if content, ok := files[name]; ok {
						if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
							t.Fatal(err)
						}
					} else {
						_ = os.Remove(p)
					}
				}
				return
			}
			var names []string
			for name := range files {
				names = append(names, name)
			}
			sort.Strings(names)
			for _, name := range outputNames {
				want, err := os.ReadFile(filepath.Join(dir, name))
				got, ok := files[name]
				switch {
				case err != nil && ok:
					t.Errorf("%s: produced but not in the golden files (run with -update)", name)
				case err == nil && !ok:
					t.Errorf("%s: in the golden files but not produced (outputs: %v)", name, names)
				case err == nil && string(want) != got:
					t.Errorf("%s differs from the golden file:\n--- want\n%s\n--- got\n%s", name, want, got)
				}
			}
		})
	}
	if n < 10 {
		t.Fatalf("only %d golden cases", n)
	}
}

// Rendering the same config twice gives the same files (no map order or randomness leaks into the output).
func TestRenderIsDeterministic(t *testing.T) {
	dir := filepath.Join("..", "..", "testdata", "golden", "eight-groups-both-bands")
	data, _ := os.ReadFile(filepath.Join(dir, "config.json"))
	si, err := render.LoadSysInfo(filepath.Join(dir, "sysinfo.json"))
	if err != nil {
		t.Fatal(err)
	}
	var first map[string]string
	for i := 0; i < 5; i++ {
		cfg, _ := config.Parse(data)
		files := RenderFiles(cfg, si)
		if first == nil {
			first = files
			continue
		}
		for k, v := range files {
			if first[k] != v {
				t.Fatalf("%s differs between runs", k)
			}
		}
	}
}
