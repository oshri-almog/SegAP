package apply

import (
	"encoding/json"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
)

// Backend is what differs between OpenWrt (openwrt.go) and a plain Linux (internal/linux/backend). The Engine keeps
// the order of steps, bridges, ports, ip rules, routes, table inet segap, the lease sets and the state files.
type Backend interface {
	Name() string // "openwrt" | "linux"

	// Facts.
	Collect(e *Engine) (*render.SysInfo, error)
	// AdaptSysInfo changes the facts before the renderer gets them.
	AdaptSysInfo(c *config.Config, si *render.SysInfo)
	// Compile completes the rendered plan and may add Problems and Warnings to it. Both see a copy of the facts the
	// controller keeps: si.Suspended is empty when AdaptSysInfo gets them, and si.Platform are the platform's settings to
	// plan with where they aren't the stored ones (a validate, or an apply before its Checkpoint). Settings that can't
	// be used are a Problem.
	Compile(c *config.Config, si *render.SysInfo, p *render.Plan)
	// RefreshUplinks updates si's interfaces and says whether something changed. pinned: the uplinks networks name.
	// Except on a router, both also run while SegAP is stopped, for the status and the management server.
	RefreshUplinks(si *render.SysInfo, pinned []string) bool
	// RefreshRadios updates si's radios and says whether something changed.
	RefreshRadios(si *render.SysInfo) bool

	// The platform's own settings, as part of apply and rollback. Checkpoint keeps the stored ones and then writes next
	// (empty: it only keeps them). It runs once the config is accepted: first with nothing, together with
	// config.prev.json, then, when the change is noted as unconfirmed, with the new settings if there are any. It only
	// writes files; Before puts them in force. Restore writes the kept ones back, also at the start after a change that
	// was cut off.
	Checkpoint(e *Engine, next json.RawMessage) error
	Restore(e *Engine) error

	// Steps of an apply, in this order.
	Before(e *Engine, prev, n *render.Plan) error
	// Observe adds what the device itself holds to into, when the previous plan is not known.
	Observe(e *Engine, n, into *render.Plan)
	DHCP(e *Engine, prev, n *render.Plan, rep *Report) error
	// Firewall: addrs are the access policy's client sets' addresses (compare with e.AclAddrs()); force: a failed
	// apply may have left the firewall half done.
	Firewall(e *Engine, prev, n *render.Plan, addrs map[string][]string, force bool, rep *Report) error
	// SetAcl puts new addresses in the client sets of the plan in effect.
	SetAcl(e *Engine, sets []render.AclSet, addrs map[string][]string) error
	// Leases runs when the anti-spoof sets were filled: elems are the leases by set, without the sets' Fixed.
	Leases(e *Engine, n *render.Plan, elems map[string][]render.Elem) error
	// Wifi returns the radios it (re)started: their ports are new. The port map is written before it.
	Wifi(e *Engine, prev, n *render.Plan, force bool, rep *Report) (reloaded map[string]bool, err error)
	// After runs when everything of n is in place.
	After(e *Engine, n *render.Plan, rep *Report) error

	// Stop works from what the device holds, also after a crash and without the daemon.
	StopWifi(e *Engine) error
	StopDHCP(e *Engine) error
	StopFirewall(e *Engine) error
	StopLast(e *Engine) error // after everything else of SegAP's is gone

	// Ensure is the periodic repair, once a second while SegAP runs (tick counts the seconds). tick 0: nothing to
	// repair, only the verdict is asked (a change was just confirmed).
	Ensure(e *Engine, tick int) Verdict
	// Stations are the devices on SegAP's access points.
	Stations(e *Engine, p *render.Plan) Stations
}

// PortKeeper is a Backend that keeps the devices of a port with render.Port.DropLocal apart by itself. The engine then sets
// no filter on any port, takes none off, and has nothing to say about it (portfilter.go). For every other backend it does.
type PortKeeper interface {
	// PortAppeared: the kernel has just announced the interface dev, any one. It runs beside everything else, also in the
	// middle of an apply.
	PortAppeared(dev string)
}

// Verdict is what the backend asks of the controller. It never acts on the config itself.
type Verdict struct {
	// "" | "rollback" | "stop" | "rerender". The guard can always say "rollback": the controller knows whether there
	// is something to go back to (also after a restart of segapd), and stops SegAP if not. "stop" is for what an older
	// config wouldn't cure.
	Do      string
	Reason  string // for the log, the GUI and the server
	Guarded bool   // the guard's window is still open: a confirmed change stays reversible
	Left    int    // seconds until it closes, for the page
}

// Stations is what SegAP's access points report.
type Stations struct {
	Clients map[string][]status.HostapdClient // by band
	Assoc   map[string]status.Assoc           // by MAC: signal and rates Clients lacks
	Up      map[string]bool                   // by band: the access point answers
	Channel map[string]int                    // by band
	// Warnings are what the user should know at this moment, for the status, after the plan's own.
	Warnings []string
	// Told: Warnings says why this band's access point is down.
	Told map[string]bool
}
