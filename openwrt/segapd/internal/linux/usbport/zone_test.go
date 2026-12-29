package usbport

import (
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

func TestLanZone(t *testing.T) {
	b := newBoard(t)
	b.Files["/etc/ssh/sshd_config"] = []byte("Port 2222\n")
	b.must(b.p.Up())
	none := func(when string) {
		t.Helper()
		if z := LanZone(b); z != nil || z.String() != "" {
			t.Errorf("%s: %v", when, z)
		}
		if _, ok := LanNet(b); ok != (b.p.state() != nil && b.p.state().Role == Lan) {
			t.Errorf("%s: LanNet", when)
		}
	}
	none("off")
	_, err := b.p.Set(with(Lan, func(c *Config) { c.Lan.CanReach, c.Lan.HomeNetwork = []string{"g2"}, false }), ByUser)
	b.must(err)
	none("not made yet")
	b.run(5)
	const want = `{"net":"192.168.198.0/24","address":"192.168.198.1","ports":[2222,8443],"internet":true,"homeNetwork":false,"canReach":["g2"]}`
	if z := LanZone(b); z.String() != want {
		t.Errorf("waits for Keep, but works: %s", z)
	}
	b.Files[platform.WebFile] = []byte(`{"port":9443}`)
	const both = "8443,9443" // segapd serves the old one until it starts again
	if z := LanZone(b); z.String() != strings.Replace(want, "8443", both, 1) {
		t.Errorf("the web page's port: %s", z)
	}
	b.run(6)
	b.Files[platform.WebFile] = []byte(`{"port":"9443"}`)
	if z := LanZone(b); z.String() != strings.Replace(want, "8443", both, 1) {
		t.Errorf("a broken webui.json: %s", z)
	}
	if net, ok := LanNet(b); net != "192.168.198.0/24" || !ok {
		t.Error(net, ok)
	}
	pd := loadPending(b)
	pd.Undo = true
	b.must(b.p.savePending(pd))
	none("on its way back to off")
	pd.Undo = false
	b.must(b.p.savePending(pd))
	b.must(b.p.Keep())
	_, err = b.p.Set(with(Lan, func(c *Config) { c.Manage = false }), ByUser)
	b.must(err)
	b.run(5)
	if z := LanZone(b); z == nil || len(z.Ports) != 0 {
		t.Errorf("%s", z)
	}
	b.must(b.p.Revert())
	b.run(5)
	// Another interface has the network of a fixed address: the port works as off.
	b.must(b.p.store(with(Lan, func(c *Config) { c.Lan.IP = "192.0.2.1" })))
	b.must(b.p.bringStored())
	none("works as off")
	b.must(b.p.Down())
	none("down")
}
