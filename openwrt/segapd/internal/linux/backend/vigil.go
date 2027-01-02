package backend

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// vigil is what Vigil and the periodic work tell each other.
type vigil struct {
	looked   atomic.Int64 // when the periodic work was last there, in ns since began
	reloaded atomic.Bool  // the tables were loaded from their files
	silenced atomic.Bool  // the access points were switched off
}

// began: a step of the device's clock, as at its start, changes nothing in a difference to this.
var began = time.Now()

// overdue is how long the periodic work, which comes every second, may be away before Vigil does the most urgent part of it.
const overdue = 3 * time.Second

// Vigil looks after the firewall while nothing else does: a change, a start or a question to the root helper can wait for minutes when
// NetworkManager or the helper hangs, and the controller's lock with it. Without its tables no access point stays on the air. It runs
// beside everything, until ctx ends, and so goes by the device and by files alone, never by what l knows.
func (l *Linux) Vigil(ctx context.Context) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if time.Since(began)-time.Duration(l.vigil.looked.Load()) >= overdue {
				l.guardAir()
			}
		}
	}
}

// guardAir is one look.
func (l *Linux) guardAir() {
	// (Not onAir: an interface that somebody else gives such a name is none of its business.)
	if !exists(l.Sys, render.APIfname("2g")) && !exists(l.Sys, render.APIfname("5g")) {
		return
	}
	err := error(nil)
	if !l.tablesThere(nil) {
		if err = l.lastTables(); err == nil {
			l.Logf("SegAP's firewall tables were gone while segapd waited for something else: loaded again")
			l.vigil.reloaded.Store(true)
		}
	}
	if err == nil {
		err = l.APs.KeepApart()
	}
	if err == nil {
		return
	}
	if !l.vigil.silenced.Swap(true) { // it comes back every second
		l.Logf("SegAP's firewall is gone and can't be loaded (%v): switching the access points off", err)
	}
	l.APs.Silence()
}

// lastTables loads what was last loaded. Each file replaces its table as a whole, so it does no harm when a change that goes on
// just now loads the same.
func (l *Linux) lastTables() error {
	for _, f := range []string{sgfwFile, Paths().NftFile} {
		if _, err := l.Sys.ReadFile(f); err != nil {
			return err
		}
		if err := l.Sys.Exec("nft", "-f", f); err != nil {
			return fmt.Errorf("%s: %w", f, err)
		}
	}
	if !l.tablesThere(nil) {
		return errors.New("they aren't there after they were loaded")
	}
	return nil
}
