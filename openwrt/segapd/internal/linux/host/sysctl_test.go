package host

import (
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

// forwardOn is what apply.Engine does before the first bridge.
func forwardOn(b *box) error {
	if b.val(forwardPath) == "0" {
		return b.WriteFile(forwardPath, []byte("1"))
	}
	return nil
}

func mixedBox(t *testing.T) *box {
	b := newBox(t)
	b.Files[confDir+"/eth0/forwarding"] = []byte("1\n") // somebody's own: only between two interfaces
	b.Files[confDir+"/eth0/rp_filter"] = []byte("1\n")
	b.Files[confDir+"/wlan0/rp_filter"] = []byte("1\n")
	b.power["wlan0"] = "on"
	return b
}

func takeAll(b *box) error {
	if _, err := Snapshot(b); err != nil {
		return err
	}
	if err := forwardOn(b); err != nil {
		return err
	}
	if err := LooseUplinks(b, []string{"eth0", "wlan0"}); err != nil {
		return err
	}
	return PowerSaveOff(b, "wlan0")
}

func restore(b *box) error {
	h, err := Load(b)
	if err != nil {
		return err
	}
	return h.Restore(b)
}

func TestRestoreGivesEverythingBack(t *testing.T) {
	b := mixedBox(t)
	before := b.all()
	if err := takeAll(b); err != nil {
		t.Fatal(err)
	}
	if b.val(confDir+"/wlan0/forwarding") != "1" || b.val(confDir+"/all/accept_redirects") != "0" || b.val(confDir+"/wlan0/rp_filter") != "2" || b.power["wlan0"] != "off" {
		t.Fatal("the box doesn't act like a kernel")
	}
	// segapd crashed and started again: the first snapshot counts.
	h, err := Snapshot(b)
	if err != nil || h.Forward != "0" {
		t.Fatalf("snapshot %+v, %v", h, err)
	}
	if err := h.Restore(b); err != nil {
		t.Fatal(err)
	}
	same(t, "restored", b.all(), before)
	if _, ok := b.Files[platform.HostFile]; ok {
		t.Error("the snapshot is still there")
	}
	// Again, by a handle from before: whatever the user set since is theirs.
	b.Files[forwardPath] = []byte("1")
	if err := h.Restore(b); err != nil || b.val(forwardPath) != "1" {
		t.Errorf("the second restore: %v, ip_forward %s", err, b.val(forwardPath))
	}
	if err := (*Saved)(nil).Restore(b); err != nil {
		t.Error(err)
	}
}

// Every call of a restore fails once; the next one finishes the work.
func TestRestoreFailsAnywhere(t *testing.T) {
	for _, after := range []bool{false, true} {
		for n := 1; ; n++ {
			b := mixedBox(t)
			before := b.all()
			if err := takeAll(b); err != nil {
				t.Fatal(err)
			}
			b.iface("wlan1", 9, "02:00:00:00:00:09") // new since: it has the kernel's default of now
			b.arm(n, after)
			_ = restore(b)
			reached := b.calls >= n
			b.arm(0, false)
			if err := restore(b); err != nil {
				t.Errorf("call %d (%s): %v", n, b.broke, err)
			}
			if b.val(confDir+"/wlan1/forwarding") != "0" {
				t.Errorf("call %d (%s): the new interface still forwards", n, b.broke)
			}
			b.gone("wlan1")
			same(t, "call "+b.broke, b.all(), before)
			if t.Failed() {
				t.FailNow()
			}
			if !reached {
				break
			}
		}
	}
}

func TestTakingFailsAnywhere(t *testing.T) {
	everyFailure(t, mixedBox, func(b *box) error {
		// Each step alone, as the backend runs them; what an earlier one did is put back by Restore.
		if err := takeAll(b); err != nil {
			if e := restore(b); e != nil {
				t.Errorf("%s: %v", b.broke, e)
			}
			return err
		}
		return nil
	}, func(b *box) string {
		if b.val(forwardPath) != "1" || b.val(confDir+"/eth0/rp_filter") != "2" {
			return "the settings are not made"
		}
		return ""
	}, restore)
}

func TestLooseUplinksAlone(t *testing.T) {
	everyFailure(t, mixedBox, func(b *box) error { return LooseUplinks(b, []string{"eth0", "wlan0", "usb7"}) },
		func(b *box) string {
			if b.val(confDir+"/eth0/rp_filter") != "2" || b.val(confDir+"/wlan0/rp_filter") != "2" {
				return "an uplink is still strict"
			}
			return ""
		}, restore)
	b := newBox(t)
	b.Files[confDir+"/all/rp_filter"] = []byte("1") // ufw
	b.Files[confDir+"/wlan0/rp_filter"] = []byte("2")
	if err := LooseUplinks(b, []string{"eth0", "wlan0"}); err != nil {
		t.Fatal(err)
	}
	if b.val(confDir+"/eth0/rp_filter") != "2" || b.val(confDir+"/all/rp_filter") != "1" {
		t.Error("eth0 stays strict, or another interface was changed too")
	}
	// The user's own change in between stays.
	b.Files[confDir+"/eth0/rp_filter"] = []byte("0")
	if err := restore(b); err != nil || b.val(confDir+"/eth0/rp_filter") != "0" {
		t.Error("the user's own setting was overwritten", err)
	}
}

func TestInterfacesThatChanged(t *testing.T) {
	b := mixedBox(t)
	if err := takeAll(b); err != nil {
		t.Fatal(err)
	}
	// The cable adapter was plugged in again as eth1, and another one took its name.
	b.gone("eth0")
	b.iface("eth0", 12, "02:00:00:00:00:0c")
	b.iface("eth1", 13, "02:00:00:00:00:02")
	b.Files[confDir+"/eth0/rp_filter"] = []byte("2")
	if err := LooseUplinks(b, []string{"eth1"}); err != nil {
		t.Fatal(err)
	}
	b.gone("wlan0")
	if err := restore(b); err != nil {
		t.Fatal(err)
	}
	if v := b.val(confDir + "/eth0/rp_filter"); v != "2" {
		t.Error("another interface got the old one's setting:", v)
	}
	if b.val(confDir+"/eth0/forwarding") != "0" || b.val(confDir+"/eth1/forwarding") != "0" {
		t.Error("new interfaces still forward")
	}
}

func TestForwardingStaysForOthers(t *testing.T) {
	for name, tc := range map[string]struct {
		set  func(*box)
		want string
	}{
		"nobody":           {func(b *box) {}, "0"},
		"docker":           {func(b *box) { b.iface("docker0", 20, "") }, "1"},
		"a docker network": {func(b *box) { b.iface("br-0123456789ab", 20, "") }, "1"},
		"a user's bridge":  {func(b *box) { b.iface("br-home", 20, "") }, "0"},
		"libvirt":          {func(b *box) { b.iface("virbr0", 20, "") }, "1"},
		"tailscale": {func(b *box) {
			b.iface("tailscale0", 20, "")
			b.prefs = `{"AdvertiseRoutes":null}`
		}, "0"},
		"tailscale, exit node": {func(b *box) {
			b.iface("tailscale0", 20, "")
			b.prefs = `{"AdvertiseRoutes":["0.0.0.0/0","::/0"]}`
		}, "1"},
		"tailscale, no answer": {func(b *box) { b.iface("tailscale0", 20, "") }, "1"},
		"a sysctl file":        {func(b *box) { b.Files["/etc/sysctl.d/99-tailscale.conf"] = []byte("# x\nnet.ipv4.ip_forward = 1\n") }, "1"},
		"a commented one":      {func(b *box) { b.Files["/etc/sysctl.conf"] = []byte("#net.ipv4.ip_forward=1\n") }, "0"},
		"ufw's":                {func(b *box) { b.Files["/etc/ufw/sysctl.conf"] = []byte("net/ipv4/ip_forward=1\n") }, "1"},
		"on, then off": {func(b *box) {
			b.Files["/usr/lib/sysctl.d/10-a.conf"] = []byte("net.ipv4.conf.all.forwarding=1\n")
			b.Files["/etc/sysctl.d/20-b.conf"] = []byte("-net.ipv4.ip_forward=0\n")
		}, "0"},
		"hidden by /etc": {func(b *box) {
			b.Files["/usr/lib/sysctl.d/10-a.conf"] = []byte("net.ipv4.ip_forward=1\n")
			b.Files["/etc/sysctl.d/10-a.conf"] = []byte("")
		}, "0"},
		"a shared connection": {func(b *box) {
			b.Files["/run/nm-dnsmasq-eth0.pid"] = []byte("77\n")
			b.Files["/proc/77/comm"] = []byte("dnsmasq\n")
		}, "1"},
		"an old pid file": {func(b *box) { b.Files["/run/nm-dnsmasq-eth0.pid"] = []byte("77\n") }, "0"},
	} {
		b := newBox(t)
		if _, err := Snapshot(b); err != nil {
			t.Fatal(err)
		}
		if err := forwardOn(b); err != nil {
			t.Fatal(err)
		}
		tc.set(b)
		if err := restore(b); err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if got := b.val(forwardPath); got != tc.want {
			t.Errorf("%s: ip_forward %s, want %s", name, got, tc.want)
		}
		if _, ok := b.Files[platform.HostFile]; ok {
			t.Errorf("%s: the snapshot is still there", name)
		}
	}
	// It was on before SegAP: never off.
	b := newBox(t)
	_ = b.WriteFile(forwardPath, []byte("1"))
	if err := takeAll(b); err != nil {
		t.Fatal(err)
	}
	if err := restore(b); err != nil || b.val(forwardPath) != "1" || b.val(confDir+"/eth0/forwarding") != "1" {
		t.Error("the device's own forwarding is off", err)
	}
}

func TestForwardsOnlyForSegAP(t *testing.T) {
	b := newBox(t)
	ask := func(want bool) {
		t.Helper()
		if got, err := ForwardsOnlyForSegAP(b); err != nil || got != want {
			t.Errorf("got %v, %v, want %v", got, err, want)
		}
	}
	ask(true)
	if _, err := Snapshot(b); err != nil {
		t.Fatal(err)
	}
	_ = forwardOn(b)
	ask(true)
	b.Files["/etc/sysctl.d/99-x.conf"] = []byte("net.ipv4.ip_forward=1")
	ask(false)
	delete(b.Files, "/etc/sysctl.d/99-x.conf")
	delete(b.Files, platform.HostFile)
	ask(false)
}

func TestDamagedSnapshot(t *testing.T) {
	b := newBox(t)
	h, err := Snapshot(b)
	if err != nil {
		t.Fatal(err)
	}
	_ = forwardOn(b)
	b.Files[platform.HostFile] = nil
	if _, err := Snapshot(b); err == nil || !strings.Contains(err.Error(), "restart") {
		t.Error("SegAP's own settings were taken for the device's:", err)
	}
	if err := h.Restore(b); err != nil || b.val(forwardPath) != "0" {
		t.Error("the handle's settings were not used", err)
	}
}
