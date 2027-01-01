package host

import (
	"fmt"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const (
	// GuardWindow is how long the guard watches after a change; GuardWindowCountry after one that also changed the
	// Wi-Fi country: the kernel drops a connection on a channel that is forbidden there 60 seconds later.
	GuardWindow        = 60 * time.Second
	GuardWindowCountry = 150 * time.Second

	// silence: a gateway that hasn't answered for so long is gone. The same time is given to a cable that was plugged in
	// again, for its address.
	silence = 20 * time.Second
	// settle: a route or address must be missing for so long. NetworkManager takes a route away and sets it again when
	// its metric changes.
	settle = 3 * time.Second
	// comeBack is how long a connection that a change broke may take after the change was undone.
	comeBack = 45 * time.Second
	// overtime ends a window in any case: a change must not stay open because the device can't be read.
	overtime = 60 * time.Second

	lookEvery = 2 * time.Second // a whole look is a few commands
	askEvery  = 5 * time.Second // each gateway; every look while it is silent
)

// Guard watches after a change that the device's own connections still work. Nothing else about them matters: a new
// uplink, another metric and an unplugged cable are not SegAP's doing. A network adapter that vanishes can be: one more
// radio that sends may be too much for the USB hub's power.
type Guard struct {
	Sys system.System
	Now func() time.Time

	mu     sync.Mutex
	open   bool
	until  time.Time
	looked time.Time
	failed string // the verdict stands until the next Open
	watch  []*watched
}

// watched is one route or address and how it has been doing.
type watched struct {
	route *Default
	local *Local

	index   int       // the interface's, last; another one: it was plugged in again
	out     bool      // its cable is out
	back    time.Time // when the cable or the adapter came back
	broken  time.Time // it may be missing until then: an undone change broke it
	missing time.Time // since when it isn't there (zero: it is)
	asked   time.Time // the gateway, last
	silent  time.Time // since when it hasn't answered
	misses  int
}

func (g *Guard) now() time.Time {
	if g.Now == nil {
		return time.Now()
	}
	return g.Now()
}

// Open starts to watch for d; before are the routes from before the change. The window is kept with them for Resume.
func (g *Guard) Open(before Routes, d time.Duration) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.start(before, d)
	if up, err := uptime(g.Sys); err == nil {
		// Without the file only a restart of segapd within the window goes unguarded.
		_ = saveKept(g.Sys, keptRoutes{Uptime: up, Until: up + d.Seconds(), Routes: before})
	}
}

// OpenAfterUndo is Open after a change was undone; before are still the routes from before that change. What it broke needs
// a while to come back (a Wi-Fi connection is made anew), and counts as lost only after that.
func (g *Guard) OpenAfterUndo(before Routes, d time.Duration) {
	g.Open(before, d)
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, x := range g.watch {
		x.broken = g.now().Add(comeBack)
	}
}

func (g *Guard) start(before Routes, d time.Duration) {
	g.open, g.until, g.looked, g.failed, g.watch = true, g.now().Add(d), time.Time{}, "", nil
	for i := range before.Defaults {
		if before.Defaults[i].Works {
			r := before.Defaults[i]
			g.watch = append(g.watch, &watched{route: &r, index: r.Index})
		}
	}
	for i := range before.Locals {
		l := before.Locals[i]
		g.watch = append(g.watch, &watched{local: &l, index: l.Index})
	}
}

// Resume goes on with a window that was open when segapd ended, for the rest of its time but long enough to judge.
// False: there was none.
func (g *Guard) Resume() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	k, err := loadKept(g.Sys)
	if err != nil || k == nil || k.Until == 0 {
		return false
	}
	up, err := uptime(g.Sys)
	if err != nil {
		return false
	}
	g.start(k.Routes, max(time.Duration((k.Until-up)*float64(time.Second)), silence+askEvery))
	return true
}

// Close ends the watch: SegAP stops.
func (g *Guard) Close() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.close()
}

func (g *Guard) close() {
	g.open, g.failed, g.watch = false, "", nil
	_ = ForgetRoutes(g.Sys)
}

// Left is how long it still watches (0: it doesn't). A window that ends while something is in doubt goes on until that
// is decided, but not longer than overtime.
func (g *Guard) Left() time.Duration {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.open {
		return 0
	}
	return max(g.until.Sub(g.now()), time.Second)
}

// Check looks now (or answers from the last look, if that is less than 2 seconds old); ok is false when something that
// worked is gone, and why. It may be called at any pace.
func (g *Guard) Check() (ok bool, reason string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.open || g.failed != "" {
		return g.failed == "", g.failed
	}
	now := g.now()
	if !g.looked.IsZero() && now.Sub(g.looked) < lookEvery {
		return true, ""
	}
	g.looked = now
	w, err := readWorld(g.Sys)
	if err != nil {
		if now.Sub(g.until) >= overtime {
			g.close()
		}
		return true, "" // not seen is not gone; the window stays open
	}
	doubt := false
	for _, x := range g.watch {
		reason, unsure := x.look(g.Sys, w, now)
		if reason != "" {
			g.failed = reason
			return false, reason
		}
		doubt = doubt || unsure
	}
	if !now.Before(g.until) && (!doubt || now.Sub(g.until) >= overtime) {
		g.close()
	}
	return true, ""
}

// look judges one route or address: a reason when it is lost, or that it is too early to say.
func (x *watched) look(s system.System, w *world, now time.Time) (reason string, unsure bool) {
	link := x.link()
	cur, there := w.find(link)
	if (there && unplugged(s, cur)) || (!there && x.out) {
		*x = watched{route: x.route, local: x.local, index: x.index, out: true, broken: x.broken}
		return "", false
	}
	if there && (x.out || cur.Index != x.index) {
		x.out, x.index, x.back = false, cur.Index, now
	}
	patience := settle
	if !there && link.Kind == "cable" {
		patience = silence // the hub may find it again
	}
	fresh := !x.back.IsZero() && now.Sub(x.back) < silence || now.Before(x.broken)
	if !there || !x.present(w, cur) {
		if x.missing.IsZero() {
			x.missing = now
		}
		if fresh || now.Sub(x.missing) < patience {
			return "", true
		}
		if x.local != nil {
			return fmt.Sprintf("the address %s (%s) is gone, over which %s was in use", x.local.Addr, link.Dev, x.local.What), false
		}
		return "the " + config.DeviceWord + "'s own connection over " + x.route.String() + " is gone", false
	}
	x.missing = time.Time{}
	if x.route == nil || x.route.Gateway == "" {
		return "", false
	}
	if x.silent.IsZero() && !x.asked.IsZero() && now.Sub(x.asked) < askEvery {
		return "", false
	}
	x.asked = now
	d := *x.route
	d.Link = cur
	if taken(s, d) {
		return fmt.Sprintf("a network of SegAP has the same addresses as the %s's own at %s", config.DeviceWord, x.route), false
	}
	switch answer, pings := askGateway(s, d); answer {
	case "yes", "":
		x.route.Pings = x.route.Pings || pings
		x.silent, x.misses = time.Time{}, 0
		return "", false
	}
	if x.silent.IsZero() {
		x.silent = now
	}
	x.misses++
	if fresh || now.Sub(x.silent) < silence || x.misses < 4 {
		return "", true
	}
	return fmt.Sprintf("the gateway %s has not answered for %d seconds", x.route, int(now.Sub(x.silent).Seconds())), false
}

func (x *watched) link() Link {
	if x.route != nil {
		return x.route.Link
	}
	return x.local.Link
}

func (x *watched) present(w *world, cur Link) bool {
	if x.route != nil {
		d := *x.route
		d.Link = cur
		return w.hasDefault(d)
	}
	for _, a := range w.addrs[cur.Dev] {
		if a.Local == x.local.Addr {
			return true
		}
	}
	return false
}
