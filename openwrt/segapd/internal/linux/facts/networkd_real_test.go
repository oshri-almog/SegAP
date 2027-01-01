package facts

import (
	"os"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// TestRealBoardFacts only reads, on a test board that systemd-networkd runs: SEGAP_NETWORKD_REAL=1.
func TestRealBoardFacts(t *testing.T) {
	if os.Getenv("SEGAP_NETWORKD_REAL") != "1" {
		t.Skip("only on a test board")
	}
	s := system.Real{}
	links, err := Links(s)
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range links {
		t.Logf("%s: %s bus=%s board=%v up=%v default=%v metric=%d addrs=%v", l.Name, l.Kind, l.Bus, l.Board, l.Up, l.Default, l.Metric, l.Addrs)
		if l.Board {
			t.Logf("%s: foreign=%v stray=%v file=%s", l.Name, ForeignBoard(s, l.Name), networkdStray(s, links, l.Name), networkdFile(s, l.Name))
		}
	}
	up := uplinks(links)
	if len(up) == 0 {
		t.Fatal("no uplink")
	}
	if out, err := s.Query("ip", "-4", "route", "get", "192.0.2.1"); err != nil || !strings.Contains(out, " dev "+up[0].Name+" ") {
		t.Errorf("the first uplink is %s, but the kernel says %s %v", up[0].Name, out, err)
	}
	if !networkdRan(s) {
		t.Error("networkd isn't seen")
	}
	list, err := Radios(s)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range list {
		t.Logf("%s %s %s ap=%v apvlan=%v in use by %q", r.Netdev, r.Driver, r.Bus, r.Ap, r.ApVlan, r.InUse)
		if strings.Contains(r.InUse, "NetworkManager") {
			t.Error("there is no NetworkManager here")
		}
	}
	t.Log("names the device:", DeviceMAC(s) != "")
}
