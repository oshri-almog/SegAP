package ts

import (
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func fakeMeminfo(t *testing.T, text string) system.System {
	t.Helper()
	f := system.NewFake()
	f.Files["/proc/meminfo"] = []byte(text)
	return f
}

func TestReadMemoryCountsHalfTheFreeSwapAtMost64MB(t *testing.T) {
	for _, c := range []struct {
		meminfo                  string
		avail, swap, credit, eff int
	}{
		// GL-MT1300: no swap, as before.
		{"MemTotal: 245000 kB\nMemAvailable:  112640 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n", 110, 0, 0, 110},
		// GL-AR300M with a 512 MB swap file on its USB drive.
		{"MemAvailable:   63488 kB\nSwapTotal:  524284 kB\nSwapFree:   524284 kB\n", 62, 511, 64, 126},
		{"MemAvailable:   63488 kB\nSwapTotal:  524284 kB\nSwapFree:   40960 kB\n", 62, 40, 20, 82},
	} {
		m, ok := ReadMemory(fakeMeminfo(t, c.meminfo))
		if !ok || m.AvailableMB != c.avail || m.SwapFreeMB != c.swap || m.SwapCreditMB != c.credit || m.EffectiveMB != c.eff {
			t.Errorf("%q: %+v", c.meminfo, m)
		}
	}
}

func TestSwapLetsOneNodeStartOnASmallRouter(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	// 62 MB in RAM, 512 MB of free swap: 62 + 64 >= 36 + 60.
	r.f.Files["/proc/meminfo"] = []byte("MemTotal: 125000 kB\nMemAvailable:   63488 kB\nSwapTotal:  524284 kB\nSwapFree:   524284 kB\n")
	if info := r.m.Info(r.cfg, false); !info.CanStartNode || info.MemAvailableMB != 62 || info.SwapFreeMB != 511 || info.SwapCreditMB != 64 || info.MemEffectiveMB != 126 {
		t.Fatalf("%+v", info)
	}
	r.pass()
	r.pass()
	if len(r.spawned("tailscaled --tun=tailscale0")) != 1 {
		t.Fatalf("not started with swap counted:\n%s", r.callsText())
	}
	if ns := r.m.Nodes(r.cfg)["g1"]; !ns.OnSwap {
		t.Fatalf("not marked as running on swap: %+v", ns)
	}
	// With that node running there is no room for a second (26 MB + 64 MB < 96 MB): refused, saying swap was counted.
	r.f.Files["/proc/meminfo"] = []byte("MemAvailable:   26624 kB\nSwapTotal:  524284 kB\nSwapFree:   503808 kB\n")
	if r.m.Info(r.cfg, false).CanStartNode {
		t.Fatal("room for a second node")
	}
	r.setConfig(cfgJSON("", group("g1", "Home", 10, `,"exitNodeIp":"100.101.102.103","shareSubnet":true`),
		group("g2", "Guest", 20, `,"shareSubnet":true`)))
	r.pass()
	r.pass()
	ns := r.m.Nodes(r.cfg)["g2"]
	if ns.State != "refused" || !strings.Contains(ns.Error, "26 MB in RAM + 64 MB counted of 492 MB free swap") {
		t.Fatalf("%+v", ns)
	}
}

func TestWithoutSwapTheGuardIsUnchanged(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.f.Files["/proc/meminfo"] = []byte("MemTotal: 245000 kB\nMemAvailable:    92160 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n")
	r.pass()
	r.pass()
	ns := r.m.Nodes(r.cfg)["g1"]
	if len(r.spawned("tailscaled")) != 0 || ns.State != "refused" || !strings.Contains(ns.Error, "90 MB available (no swap)") {
		t.Fatalf("%+v", ns)
	}
	r.f.Files["/proc/meminfo"] = []byte("MemAvailable:    98304 kB\nSwapTotal: 0 kB\n")
	r.clk.advance(RAMRetry)
	r.pass()
	if len(r.spawned("tailscaled")) != 1 || r.m.Nodes(r.cfg)["g1"].OnSwap {
		t.Fatalf("not started with 96 MB, or marked as on swap:\n%s", r.callsText())
	}
}
