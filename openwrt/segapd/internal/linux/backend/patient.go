package backend

import (
	"errors"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// patiently runs work in the device's own programs, which can take minutes when one of them hangs (NetworkManager, or the root
// helper, which is waited for 5 minutes). Until it ends nothing else of segapd's periodic work runs, so the firewall is looked
// after from here, by the caller's goroutine: f runs beside it, and must touch nothing of l's. p is the plan whose tables are to be
// there (nil: not known).
func (l *Linux) patiently(p *render.Plan, f func() error) error {
	if l.Patience <= 0 {
		return f()
	}
	done := make(chan error, 1)
	go func() { done <- f() }()
	t := time.NewTicker(l.Patience)
	defer t.Stop()
	for {
		select {
		case err := <-done:
			return err
		case <-t.C:
			l.guardAir(p)
		}
	}
}

// inForce is the plan whose tables are loaded before an apply loads others.
func (l *Linux) inForce() *render.Plan {
	if l.eng == nil {
		return nil
	}
	return l.eng.Applied()
}

// guardAir: no access point stays on the air without the firewall. Its tables are loaded again, or the access points go.
func (l *Linux) guardAir(p *render.Plan) {
	if len(l.onAir()) == 0 || l.watch.blocked != "" {
		return
	}
	if l.tablesThere(nil) {
		if _, err := l.Sys.ReadFile(nftChanged); err == nil {
			// Maybe only the table that keeps a network's devices apart. The mark stays: other firewalls are looked at later.
			if err := l.APs.SyncRules(); err != nil {
				l.Logf("%v", err)
			}
		}
		return
	}
	err := errors.New("its tables are gone")
	if p != nil && p.Os != nil && l.eng != nil {
		if err = l.needTables(l.eng, p, l.eng.AclAddrs()); err == nil {
			if err = l.APs.SyncRules(); err == nil {
				return
			}
		}
	}
	if p != nil && p.Os != nil {
		l.block(p, err, l.Now())
		return
	}
	l.Logf("SegAP's firewall isn't there (%v): switching the access points off", err)
	l.APs.Silence()
}
