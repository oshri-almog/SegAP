package ts

import (
	"strings"
	"testing"
	"time"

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

// A device whose distribution has Tailscale installed but not running: the router node runs from that package, and
// nothing is downloaded.
func TestTheRouterNodeRunsFromAnInstalledPackage(t *testing.T) {
	r := newRig(t, false)
	r.m.Paths = otherPaths()
	r.m.SetSleep(r.clk.advance) // a download never ends here: it is given up
	r.f.Files["/proc/mounts"] = []byte("/dev/mmcblk0p2 / ext4 rw,noatime 0 0\n")
	r.f.Files["/usr/bin/tailscale"], r.f.Files["/usr/sbin/tailscaled"] = []byte("ELF"), []byte("ELF")
	r.f.Queries["/usr/bin/tailscale version"] = "1.90.1\n"
	r.f.Queries["sh -c /usr/bin/tailscale set --help 2>&1; true"] = help1066Set
	r.f.Queries["sh -c /usr/bin/tailscale up --help 2>&1; true"] = help1066Up
	r.f.Queries["sh -c /usr/sbin/tailscaled --help 2>&1; true"] = helpDaemon
	if why, own := r.m.RouterPossible(); why != "" || own {
		t.Fatal(why, own)
	}
	r.m.RouterStart(routerKey, "pi", r.clk.now().Add(time.Hour))
	for i := 0; i < 720; i++ {
		r.routerPass()
		r.clk.advance(10 * time.Second)
	}
	if n := len(r.spawned("tailscaled --tun")); n != 1 || !r.has("mkdir -p /run/segap/router /var/lib/segap/ts/router") {
		t.Fatalf("%d starts:\n%s", n, r.callsText())
	}
	if len(r.spawned(".tgz")) != 0 || r.m.Info(nil, false).Install != nil {
		t.Fatalf("downloaded:\n%s", r.callsText())
	}
	if st := r.m.RouterStatus(); st == nil || st.State != "starting" || st.Version != "1.90.1" {
		t.Fatalf("%+v", st)
	}
	// The package is removed: the pinned build is installed.
	delete(r.f.Files, "/usr/bin/tailscale")
	delete(r.f.Files, "/usr/sbin/tailscaled")
	r.clk.advance(time.Minute)
	r.routerPass()
	if r.m.Info(nil, false).Install == nil || r.m.router.pid != 0 {
		t.Fatal("no install without the package")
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
