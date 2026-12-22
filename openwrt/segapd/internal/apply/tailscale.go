package apply

import (
	"errors"
	"sort"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
)

// Tailscale per network (P3): the controller runs the nodes' pass every second. When its facts change (a node got
// its slot, an exit node became usable or stopped being usable), the running config is rendered again: usually
// only ip rules change (fw4 only when a node is added or removed). A network whose exit node stopped being used
// has its connections through it flushed once its rules are back to normal.

func (c *Controller) tsPass() {
	var cfg *config.Config
	if c.running {
		cfg = c.cfg
	}
	res := c.Ts.Pass(cfg, c.running && cfg != nil, c.pending != nil)
	if res.Changed && c.running {
		c.reapplyLocked("Tailscale nodes changed")
	}
	if len(res.Fallback) > 0 && c.running {
		c.flushConntrack(res.Fallback)
	}
}

// flushConntrack drops the connections of the groups' devices (their leases and fixed IPs): flows that went
// through the exit node are not NATed by the router, and would leave the normal uplink with a private source.
// OpenWrt's kernel flushes an address's connections when it is written to /proc/net/nf_conntrack; elsewhere
// conntrack(8) does it.
func (c *Controller) flushConntrack(ids []string) {
	p := c.Engine.Applied()
	if p == nil {
		return
	}
	leases := c.Engine.leaseElems(p)
	for _, id := range ids {
		var ips []string
		for _, s := range p.Sets {
			if s.Group != id {
				continue
			}
			for _, e := range append(append([]render.Elem{}, s.Fixed...), leases[s.Name]...) {
				ips = append(ips, e.IP)
			}
		}
		sort.Strings(ips)
		n := 0
		for i, ip := range ips {
			if i > 0 && ips[i-1] == ip {
				continue
			}
			if err := c.Sys.WriteFile("/proc/net/nf_conntrack", []byte(ip)); err != nil {
				if err := c.Sys.Exec("conntrack", "-D", "-s", ip); err != nil {
					continue
				}
			}
			n++
		}
		c.Logf("exit %s: connections of %d device(s) flushed", id, n)
	}
}

// fileOrRunningConfig is the config the Tailscale methods work on: the running one, else the file's.
func (c *Controller) tsConfig() *config.Config {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.statusConfig()
}

// TsInfo is ts_info.
func (c *Controller) TsInfo() ts.Info { return c.Ts.Info(c.tsConfig(), true) }

// TsInstall is ts_install.
func (c *Controller) TsInstall(version string) error { return c.Ts.Install(version) }

// TsGC is ts_gc: the nodes of networks the config doesn't have are signed out and removed.
func (c *Controller) TsGC() ([]string, error) {
	cfg := c.tsConfig()
	if cfg == nil {
		return nil, errors.New("there is no config")
	}
	out := c.Ts.GC(cfg)
	if out == nil {
		out = []string{}
	}
	return out, nil
}
