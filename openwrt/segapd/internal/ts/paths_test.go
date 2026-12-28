package ts

import (
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func otherPaths() Paths {
	return Paths{RunDir: "/run/segap/ts", FlashDir: "/var/lib/segap/ts", RouterDir: "/run/segap/router", Storage: "/var/lib", NftOnly: true,
		Binaries: &Binaries{CLI: []string{"/usr/bin/tailscale"}, Daemon: []string{"/usr/sbin/tailscaled"}}}
}

func TestEachTailscaleProgramIsLookedUpByItself(t *testing.T) {
	f, p := system.NewFake(), otherPaths()
	f.Files["/proc/mounts"] = []byte("/dev/mmcblk0p2 / ext4 rw,noatime 0 0\n")
	st := p.storage(f, "/mnt/ignored")
	if !st.Usable() || st.Path != "/var/lib" || st.NoExec || st.FS != "ext4" {
		t.Fatalf("%+v", st)
	}
	f.Files["/usr/bin/tailscale"] = []byte("x")
	if b := p.binary(f, st); b != nil {
		t.Fatalf("the CLI alone: %+v", b)
	}
	f.Files["/var/lib/segap/tailscale/tailscale"], f.Files["/var/lib/segap/tailscale/tailscaled"] = []byte("x"), []byte("x")
	if b := p.binary(f, st); b == nil || b.Source != "storage" {
		t.Fatalf("%+v", b)
	}
	f.Files["/usr/sbin/tailscaled"] = []byte("x")
	if b := p.binary(f, st); b == nil || b.CLI != "/usr/bin/tailscale" || b.Daemon != "/usr/sbin/tailscaled" {
		t.Fatalf("%+v", b)
	}
	if b := FindBinary(f, nil); b != nil {
		t.Fatalf("a router takes both from one folder: %+v", b)
	}
	if !p.nftOnly(f) || DefaultPaths().nftOnly(f) {
		t.Fatal("nftables")
	}
}

func TestTheNodesFilesFollowThePaths(t *testing.T) {
	p := otherPaths()
	ti := p.info()
	ti.Storage = p.Storage
	n := render.NewTsNode(&config.Group{ID: "g1", Name: "Home"}, 1, ti)
	if n.RunDir != "/run/segap/ts/g1" || n.Socket != p.socket("g1") || n.StateDir != "/var/lib/segap/ts/g1" || n.StateView != n.StateDir {
		t.Fatalf("%+v", n)
	}
	argv := strings.Join(routerDaemonArgv(p, "/usr/sbin/tailscaled", "/var/lib/segap/ts/router", false, true), " ")
	if strings.Contains(argv, "/var/run/") || !strings.Contains(argv, "--socket=/run/segap/router/tailscaled.sock") {
		t.Fatal(argv)
	}
	if ti := DefaultPaths().info(); ti.RunDir != "" || ti.FlashDir != "" {
		t.Fatalf("%+v", ti)
	}
	if DefaultPaths().socket("g1") != render.TsSocket("g1") || DefaultPaths().routerSocket() != RouterSocket {
		t.Fatal("the router's sockets moved")
	}
}
