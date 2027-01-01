// Package backend is apply.Backend on a plain Linux: it joins the packages facts, compile, wifi and host.
//
//	plan.go    the facts, and the plan made from them
//	steps.go   an apply: before.., DHCP, firewall, Wi-Fi, ..after
//	stop.go    what a stop takes away and puts back
//	watch.go   the periodic repair and the verdict (what it costs is listed there)
//	status.go  the devices, and what the user should know
//
// Its calls come one at a time, under the controller's lock.
package backend

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/wifi"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Linux is the backend.
type Linux struct {
	Sys   system.System
	APs   *wifi.Manager
	Guard *host.Guard
	Logf  func(format string, a ...any)
	// GuiPort is the web page's port, closed to SegAP's networks (0: platform.GuiPort).
	GuiPort int
	// Now and Sleep are the clock (tests).
	Now   func() time.Time
	Sleep func(time.Duration)
	// Patience is how often the firewall is looked at while a program of the device's is waited for (0: not at all; patiently).
	Patience time.Duration

	eng *apply.Engine // the one that uses it

	draft *draft // the last plan made
	run   *draft // the plan that runs
	step  step   // the apply that is going on
	done  bool   // the last one is finished, and its mark (Paths.DirtyFile) can go: settle

	read   radiosRead
	gone   map[string]time.Time // radios of the running plan that aren't there, by MAC
	ifs    string               // the uplinks' state in /proc at the last look
	ifsAt  time.Time
	told   map[string]toldOf // what a refresh reported and no plan has taken over yet
	ifaces []render.Iface    // as of the last look

	tended      map[string]render.OsRadio // access points package wifi looks after
	held        map[string]bool           // radios taken from NetworkManager since segapd started, by MAC
	boards      []string                  // boards held
	boarded     bool                      // boards is known
	setFor      string                    // the interfaces that systemd's settings were made for; "": not known (systemdOn)
	country     string                    // set by SegAP, and since when nobody else is known to have changed it
	putBack     bool                      // a change is being undone: a stop puts the country back as well
	nothingKept bool                      // Checkpoint failed: Restore has nothing to put back
	later       bool                      // there was no connection to guard: the window opens with the first one

	watch   watch
	coexist []string // warnings about other firewalls
	mixed   string   // a warning about the country
	refused string   // why systemd-networkd can't get SegAP's settings
}

var (
	_ apply.Backend    = (*Linux)(nil)
	_ apply.PortKeeper = (*Linux)(nil)
)

// New makes the backend.
func New(s system.System, logf func(string, ...any)) *Linux {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	l := &Linux{Sys: s, APs: wifi.New(s, logf), Logf: logf, Now: time.Now, Sleep: time.Sleep}
	if platform.Live(s) {
		l.Patience = time.Second
	}
	l.Guard = &host.Guard{Sys: s, Now: func() time.Time { return l.Now() }}
	l.forget()
	return l
}

// forget is the state of a segapd that has set nothing up.
func (l *Linux) forget() {
	l.run, l.step, l.done, l.later, l.putBack, l.country, l.mixed, l.coexist = nil, step{}, false, false, false, "", "", nil
	l.gone, l.told, l.tended, l.held = map[string]time.Time{}, map[string]toldOf{}, map[string]render.OsRadio{}, map[string]bool{}
	l.boards, l.boarded, l.setFor, l.refused = nil, false, "", ""
	l.watch = watch{}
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
		StateFile:      stateFile,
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

const stateFile = platform.RunDir + "/state.json"

// TsPaths are the Tailscale nodes' files: their logins and the downloaded program in platform.StateDir.
func TsPaths() ts.Paths {
	return ts.Paths{
		RunDir: platform.RunDir + "/ts", FlashDir: platform.StateDir + "/ts", RouterDir: platform.RunDir + "/router",
		Storage: "/var/lib", NftOnly: true, Runner: platform.TsNode, CantRun: noNodes,
		Binaries: &ts.Binaries{CLI: []string{"/usr/bin/tailscale", "/usr/sbin/tailscale"}, Daemon: []string{"/usr/sbin/tailscaled", "/usr/bin/tailscaled"}},
	}
}

// noNodes is why no network can have a Tailscale of its own here ("": it can). Without root it takes user namespaces.
func noNodes(s system.System) string {
	if !platform.Unprivileged(s) {
		return ""
	}
	return platform.NoUserNamespaces(s)
}

// Options are the controller's. guiPort is the port the web page is served on (web.Port).
func Options(s system.System, guiPort int, logf func(string, ...any)) apply.Options {
	l := New(s, logf)
	l.GuiPort = guiPort
	return apply.Options{
		Backend: l, TsPaths: TsPaths(), NoTethering: true, Retry: true,
		ForeignUsb: facts.ForeignBoards(s, time.Now),
		Ready: func() bool {
			// Access points that run already (segapd was started again) are looked after at once.
			if _, err := s.ReadFile(stateFile); err == nil {
				return true
			}
			up, err := facts.Uplinks(s)
			return err == nil && len(up) > 0
		},
	}
}

func (*Linux) Name() string { return "linux" }

// PortAppeared: package wifi keeps the devices of a network apart (its egress.go). This is the one call that doesn't wait
// for the others.
func (l *Linux) PortAppeared(dev string) { l.APs.PortAppeared(dev) }

// ---------------------------------------------------------------- the platform's own settings

// noSettings in platform.prev.json: there was no platform.json.
const noSettings = "null\n"

// countryFile is the Wi-Fi country from before the last change that set another one, while that change can be undone.
const countryFile = platform.RunDir + "/country"

// Checkpoint keeps platform.json for Restore, or writes the new one.
func (l *Linux) Checkpoint(e *apply.Engine, next json.RawMessage) error {
	if len(next) > 0 {
		return e.Sys.WriteFile(platform.File, next)
	}
	old, err := e.Sys.ReadFile(platform.File)
	if system.IsNotExist(err) {
		old, err = []byte(noSettings), nil
	}
	if err != nil {
		return err
	}
	// What an older change kept must not come back with this one, also if this fails here.
	l.nothingKept = true
	if err := errors.Join(e.Sys.Remove(countryFile), e.Sys.Remove(platform.PrevFile)); err != nil {
		return err
	}
	if err := e.Sys.WriteFile(platform.PrevFile, old); err != nil {
		return err
	}
	l.nothingKept = false
	return nil
}

// Restore puts the kept platform.json back. The country in force follows with the start of the old plan, or when SegAP
// stops because it didn't run before (StopLast).
func (l *Linux) Restore(e *apply.Engine) error {
	if l.nothingKept {
		return nil
	}
	l.putBack = true
	old, err := e.Sys.ReadFile(platform.PrevFile)
	if system.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if strings.TrimSpace(string(old)) == strings.TrimSpace(noSettings) {
		return e.Sys.Remove(platform.File)
	}
	if now, err := e.Sys.ReadFile(platform.File); err == nil && string(now) == string(old) {
		return nil
	}
	return e.Sys.WriteFile(platform.File, old)
}
