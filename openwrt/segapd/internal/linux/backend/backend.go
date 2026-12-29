// Package backend is apply.Backend on a plain Linux: it joins the packages facts, compile, wifi and host.
package backend

import (
	"encoding/json"
	"errors"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/wifi"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

var errNotYet = errors.New("SegAP can't run on this system yet")

// Linux is the backend.
type Linux struct {
	Sys   system.System
	APs   *wifi.Manager
	Guard *host.Guard
}

var _ apply.Backend = (*Linux)(nil)

// New makes the backend.
func New(s system.System, logf func(string, ...any)) *Linux {
	return &Linux{Sys: s, APs: wifi.New(s, logf), Guard: &host.Guard{Sys: s}}
}

// Paths are the engine's and the USB loop's files.
func Paths() apply.Paths {
	run := platform.RunDir
	return apply.Paths{
		ConfigFile:     platform.EtcDir + "/config.json",
		PrevConfigFile: platform.EtcDir + "/config.prev.json",
		StoppedMarker:  platform.EtcDir + "/stopped",
		PendingFile:    platform.EtcDir + "/pending.json",
		RadioOrigFile:  run + "/radio-orig.json",
		RadioOrderFile: run + "/radio-order.json",
		RunDir:         run,
		StateFile:      run + "/state.json",
		PortsFile:      run + "/ports.json",
		DirtyFile:      run + "/dirty",
		NftFile:        run + "/segap.nft",
		UCISaveDir:     run + "/.uci",
		Socket:         platform.Socket,
		LeaseFile:      platform.LeaseFile,
		Usb: usb.Paths{
			RunDir:       run,
			StateFile:    run + "/usb.json",
			LoginsFile:   platform.EtcDir + "/rc32.json",
			TetherMarker: run + "/tethering-off",
			UCISaveDir:   run + "/.uci",
			DhcpScript:   "/usr/lib/segap/udhcpc.sh",
		},
	}
}

// TsPaths are the Tailscale nodes' files: their logins and the downloaded program in platform.StateDir.
func TsPaths() ts.Paths {
	return ts.Paths{
		RunDir: platform.RunDir + "/ts", FlashDir: platform.StateDir + "/ts", RouterDir: platform.RunDir + "/router",
		Storage: "/var/lib", NftOnly: true,
		Binaries: &ts.Binaries{CLI: []string{"/usr/bin/tailscale", "/usr/sbin/tailscale"}, Daemon: []string{"/usr/sbin/tailscaled", "/usr/bin/tailscaled"}},
	}
}

// Options are the controller's.
func Options(s system.System, logf func(string, ...any)) apply.Options {
	return apply.Options{
		Backend: New(s, logf), TsPaths: TsPaths(), NoTethering: true, Retry: true,
		ForeignUsb: func(netdev string) bool { return facts.ForeignBoard(s, netdev) },
		Ready: func() bool {
			up, err := facts.Uplinks(s)
			return err == nil && len(up) > 0
		},
	}
}

func (*Linux) Name() string { return "linux" }

func (l *Linux) Collect(e *apply.Engine) (*render.SysInfo, error) { return facts.Collect(e.Sys) }

// AdaptSysInfo and Compile plan with platform.Planned(l.Sys, si.Platform).
func (l *Linux) AdaptSysInfo(c *config.Config, si *render.SysInfo) {}

func (l *Linux) Compile(c *config.Config, si *render.SysInfo, p *render.Plan) {
	p.Problems = append(p.Problems, config.Problem{Message: errNotYet.Error()})
}

func (l *Linux) RefreshUplinks(si *render.SysInfo, pinned []string) bool { return false }

func (l *Linux) RefreshRadios(si *render.SysInfo) bool { return false }

func (l *Linux) Checkpoint(e *apply.Engine, next json.RawMessage) error { return nil }

func (l *Linux) Restore(e *apply.Engine) error { return nil }

func (l *Linux) Before(e *apply.Engine, prev, n *render.Plan) error { return errNotYet }

func (l *Linux) Observe(e *apply.Engine, n, into *render.Plan) {}

func (l *Linux) DHCP(e *apply.Engine, prev, n *render.Plan, rep *apply.Report) error {
	return errNotYet
}

func (l *Linux) Firewall(e *apply.Engine, prev, n *render.Plan, addrs map[string][]string, force bool, rep *apply.Report) error {
	return errNotYet
}

func (l *Linux) SetAcl(e *apply.Engine, sets []render.AclSet, addrs map[string][]string) error {
	return errNotYet
}

func (l *Linux) Leases(e *apply.Engine, n *render.Plan, elems map[string][]render.Elem) error {
	return nil
}

func (l *Linux) Wifi(e *apply.Engine, prev, n *render.Plan, force bool, rep *apply.Report) (map[string]bool, error) {
	return nil, errNotYet
}

func (l *Linux) After(e *apply.Engine, n *render.Plan, rep *apply.Report) error { return nil }

func (l *Linux) StopWifi(e *apply.Engine) error { return nil }

func (l *Linux) StopDHCP(e *apply.Engine) error { return nil }

func (l *Linux) StopFirewall(e *apply.Engine) error { return nil }

func (l *Linux) StopLast(e *apply.Engine) error { return nil }

func (l *Linux) Ensure(e *apply.Engine, tick int) apply.Verdict { return apply.Verdict{} }

func (l *Linux) Stations(e *apply.Engine, p *render.Plan) apply.Stations { return apply.Stations{} }
