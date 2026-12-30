package wifi

import (
	"encoding/json"
	"path"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// wantedPorts are the engine's ports on the access point ifname: hostapd's, one per network, or in single mode the
// access point itself.
func (m *Manager) wantedPorts(ifname string) []render.Port {
	var all, out []render.Port
	if data, err := m.Sys.ReadFile(m.PortsFile); err == nil {
		_ = json.Unmarshal(data, &all)
	}
	for _, p := range all {
		if p.Name == ifname || strings.HasPrefix(p.Name, ifname+"-v") {
			out = append(out, p)
		}
	}
	return out
}

// portsSoon looks at the ports right after hostapd reported a device, once however many events come. While something
// else is being done with the access point the next tick looks.
func (m *Manager) portsSoon(a *ap) {
	a.portsDue.Store(true)
	if !a.portsBusy.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer a.portsBusy.Store(false)
		if a.op.TryLock() {
			defer a.op.Unlock()
			if a.phase == phUp && a.portsDue.Swap(false) {
				m.fixPorts(a, false)
			}
		}
	}()
}

func bit(v bool) string {
	if v {
		return "1"
	}
	return "0"
}

// fixPorts puts the access point's ports in their bridges with hairpin and isolation as planned, and reports what it
// had to do.
//
// The ports are the ones of the plan hostapd was started with (a.ports). The port map may already be that of the next
// plan, in which the same number can be another network: a port whose bridge differs there isn't touched. attach is
// false outside a tick: then a port without a bridge is left alone, as the engine may just have taken it out.
func (m *Manager) fixPorts(a *ap, attach bool) {
	have := m.devs()
	file := map[string]render.Port{}
	for _, p := range m.wantedPorts(a.ifname) {
		file[p.Name] = p
	}
	planned := map[string]bool{}
	bad := ""
	for _, old := range a.ports {
		planned[old.Name] = true
		p, ok := file[old.Name]
		if !ok || p.Bridge != old.Bridge || !have[p.Name] {
			continue
		}
		if !have[p.Bridge] {
			bad = "the bridge " + p.Bridge + " of " + p.Name + " isn't there"
			continue
		}
		in := m.bridgeOf(p.Name)
		if in == "" && !attach {
			continue
		}
		brport := sysNet + "/" + p.Name + "/brport/"
		// hostapd puts a new port into its bridge itself: then only its IPv6 tells that it isn't set up yet. (Without IPv6 in
		// the kernel there is no such file.)
		if in == p.Bridge && m.read(brport+"hairpin_mode") == bit(p.Hairpin) && m.read(brport+"isolated") == bit(p.Isolated) &&
			m.read("/proc/sys/net/ipv6/conf/"+p.Name+"/disable_ipv6") != "0" {
			continue
		}
		if err := apply.PlugPort(m.Sys, p); err != nil {
			bad = p.Name + ": " + err.Error()
			continue
		}
		if in != "" && in != p.Bridge {
			m.Logf("%s was in %s: it is in %s now", p.Name, in, p.Bridge)
		}
	}
	// A port of no network must not be in any bridge.
	for n := range have {
		if strings.HasPrefix(n, a.ifname+"-v") && !planned[n] && m.bridgeOf(n) != "" {
			m.Logf("%s belongs to no network: taking it out of %s", n, m.bridgeOf(n))
			if err := m.Sys.Exec("ip", "link", "set", "dev", n, "nomaster"); err != nil {
				bad = n + ": " + err.Error()
			}
		}
	}
	m.dropOwnBridges(a, have)
	if bad != "" && bad != a.portsBad {
		m.Logf("%s: %s", a.ifname, bad)
	}
	a.portsBad = bad
}

func (m *Manager) bridgeOf(port string) string {
	t, err := m.Sys.Readlink(sysNet + "/" + port + "/master")
	if err != nil {
		return ""
	}
	return path.Base(t)
}

// dropOwnBridges removes the bridges hostapd makes when the VLAN file doesn't name one (brvlan<N>). SegAP's files do, so
// there should be none. One that still holds anything is not hostapd's, or not yet empty, and stays.
func (m *Manager) dropOwnBridges(a *ap, have map[string]bool) {
	for _, p := range a.ports {
		_, n, _ := strings.Cut(p.Name, "-v")
		br := "brvlan" + n
		if n == "" || !have[br] {
			continue
		}
		members, err := m.Sys.ListDir(sysNet + "/" + br + "/brif")
		if err != nil || len(members) > 0 {
			continue
		}
		m.Logf("hostapd made a bridge of its own (%s): removing it", br)
		if err := m.Sys.Exec("ip", "link", "del", br); err != nil {
			m.Logf("%v", err)
		}
	}
}
