package apply

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The filter of a network whose devices must not see each other (render.Port.DropLocal), on each of its ports. Two
// ways, the same effect:
//   - traffic control (system.SetTcDrop): every kernel, but the modules are in the package kmod-sched-core, which a
//     plain OpenWrt doesn't have (GL's firmware has it, for its QoS);
//   - nftables at the port's egress: from kernel 5.16 on, and OpenWrt 24.10's own kernel has it built in, so
//     nothing is to be installed there.
//
// It goes with the port: hostapd makes its ports anew at every start.
//
// A plain Linux has the same rule in a table of its own, which package linux/wifi alone looks after (PortKeeper): there
// SegAP starts hostapd itself, so the rule can be there first, and no access point runs without it.

const nftPortTable = "segap" // family netdev; the table inet segap is another one

// NftDropChain are the two lines that make a port's chain in a table of family netdev, and its rule: only frames mac80211
// forwards by itself carry this protocol number.
func NftDropChain(table, dev string) (chain, rule string) {
	t := "netdev " + table + " " + dev
	return "add chain " + t + " { type filter hook egress device \"" + dev + "\" priority 0; policy accept; }\n",
		"add rule " + t + " meta protocol 0x0001 drop\n"
}

func nftHasDrop(s system.System, dev string) bool {
	out, err := s.Query("nft", "list", "chain", "netdev", nftPortTable, dev)
	// The device's name too: some kernels keep the chain when its interface goes, bound to nothing.
	return err == nil && strings.Contains(out, "hook egress") && strings.Contains(out, `"`+dev+`"`) && strings.Contains(out, "drop")
}

// nftSetDrop: one transaction, and the same however often it runs.
func nftSetDrop(s system.System, dev string) error {
	t := "netdev " + nftPortTable
	chain, rule := NftDropChain(nftPortTable, dev)
	if err := s.ExecInput("add table "+t+"\n"+chain+"flush chain "+t+" "+dev+"\n"+rule, "nft", "-f", "-"); err != nil {
		return err
	}
	if !nftHasDrop(s, dev) {
		return errors.New("nft: the rule isn't there after setting it")
	}
	return nil
}

// hasPortFilter: one of the two is in place.
func hasPortFilter(s system.System, dev string) bool {
	if on, err := s.TcDrop(dev); on && err == nil {
		return true
	}
	return nftHasDrop(s, dev)
}

// setPortFilter puts the filter on a port, or takes it off, and makes sure of it.
func setPortFilter(s system.System, dev string, on bool) error {
	if on {
		err := s.SetTcDrop(dev, true)
		if err != nil && nftSetDrop(s, dev) == nil {
			return nil
		}
		return err
	}
	err := s.SetTcDrop(dev, false)
	if errors.Is(err, system.ErrNoTc) {
		err = nil // no traffic control, no filter there
	}
	if nftHasDrop(s, dev) {
		if nerr := s.Exec("nft", "delete", "chain", "netdev", nftPortTable, dev); err == nil {
			err = nerr
		}
	}
	return err
}

// FilterNewPort puts the filter on a port hostapd has just made, before anything else happens to it: from the port
// map, so it need not wait for an apply that is still running. Without a map (at boot the Wi-Fi is up before
// segapd) the port gets it too; segapd takes it off again where devices may see each other.
func FilterNewPort(s system.System, portsFile, dev string) error {
	if !IsVlanPort(dev) {
		return nil
	}
	if _, err := s.ReadFile(portsFile); err == nil {
		for _, p := range LoadPorts(s, portsFile) {
			if p.Name == dev && p.DropLocal {
				return setPortFilter(s, dev, true)
			}
		}
		return nil
	}
	return setPortFilter(s, dev, true)
}

// IsVlanPort: dev is named like the ports hostapd makes on SegAP's access points.
func IsVlanPort(dev string) bool {
	return strings.HasPrefix(dev, "segap-") && strings.Contains(dev, "-v")
}

// portState is what is known of a port's filter: for which interface (hostapd's next one has another number), since
// when, whether it is nftables', and why it isn't as it should be.
type portState struct {
	ifindex string
	at      time.Time
	nft     bool
	err     error
}

// portRecheck: how often a port's filter is looked at when that takes a process (nft), or tried again.
const portRecheck = 30 * time.Second

func (e *Engine) now() time.Time {
	if e.Now != nil {
		return e.Now()
	}
	return time.Now()
}

func (e *Engine) ifindex(dev string) string {
	data, _ := e.Sys.ReadFile("/sys/class/net/" + dev + "/ifindex")
	return strings.TrimSpace(string(data))
}

func (e *Engine) setPortState(dev string, nft bool, err error) {
	if e.ports == nil {
		e.ports = map[string]portState{}
	}
	e.ports[dev] = portState{e.ifindex(dev), e.now(), nft, err}
}

// keeper is the backend if the ports' filters are its own work (nil: they are the engine's).
func (e *Engine) keeper() PortKeeper {
	k, _ := e.backend().(PortKeeper)
	return k
}

// attach is AttachPort, and keeps what came of the filter for the status.
func (e *Engine) attach(p render.Port) error {
	if e.keeper() != nil {
		return PlugPort(e.Sys, p)
	}
	ferr, err := AttachPort(e.Sys, p)
	tc, _ := e.Sys.TcDrop(p.Name)
	e.noteFilter(p, p.DropLocal && !tc, ferr)
	return err
}

// noteFilter keeps the state of a port's filter, and logs when it changes.
func (e *Engine) noteFilter(p render.Port, nft bool, ferr error) {
	old, known := e.ports[p.Name]
	e.setPortState(p.Name, nft, ferr)
	switch {
	case ferr != nil && (!known || old.err == nil || old.err.Error() != ferr.Error()):
		e.Logf("%s: the filter that keeps its devices apart is not as it should be: %v", p.Name, ferr)
	case ferr == nil && old.err != nil:
		e.Logf("%s: the filter that keeps its devices apart is right now", p.Name)
	}
}

// brportRight: a port in its bridge has its settings there.
func (e *Engine) brportRight(p render.Port) bool {
	brport := "/sys/class/net/" + p.Name + "/brport/"
	for f, want := range map[string]bool{"hairpin_mode": p.Hairpin, "isolated": p.Isolated} {
		if data, err := e.Sys.ReadFile(brport + f); err == nil && strings.TrimSpace(string(data)) != b01(want) {
			return false
		}
	}
	return true
}

// keepFilter sees to the filter of a port that is in its bridge (none where devices may see each other). What failed
// is tried again every 30 s, the filter alone and without a log line each time: on a router without the kernel
// modules that goes on for good.
func (e *Engine) keepFilter(p render.Port) {
	st, known := e.ports[p.Name]
	recent := known && st.ifindex == e.ifindex(p.Name) && e.now().Sub(st.at) < portRecheck
	if recent && st.err != nil {
		return
	}
	tc, err := e.Sys.TcDrop(p.Name)
	theirs := errors.Is(err, system.ErrForeignFilter) // SegAP's is there, but not the first
	switch {
	case tc && p.DropLocal:
		if !known || st.err != nil || st.nft {
			e.noteFilter(p, false, nil)
		}
		return
	case tc, theirs && !p.DropLocal: // to be taken off
	case recent && p.DropLocal == st.nft:
		return
	case st.err == nil && nftHasDrop(e.Sys, p.Name) == p.DropLocal:
		e.noteFilter(p, p.DropLocal, nil)
		return
	}
	s := e.Sys
	if l, ok := s.(system.Logged); ok && st.err != nil {
		s = l.System
	}
	err = setPortFilter(s, p.Name, p.DropLocal)
	tc, _ = s.TcDrop(p.Name)
	e.noteFilter(p, p.DropLocal && !tc, err)
}

// OpenBridges are the networks (by bridge) whose devices should be kept apart and aren't, on at least one port: why,
// and what to do.
func (e *Engine) OpenBridges() map[string]string {
	out := map[string]string{}
	if e.applied == nil || len(e.ports) == 0 {
		return out
	}
	have := e.presentDevs()
	for _, p := range e.applied.Ports {
		if st := e.ports[p.Name]; have[p.Name] && p.DropLocal && st.err != nil && out[p.Bridge] == "" {
			out[p.Bridge] = openReason(st.err)
		}
	}
	return out
}

func openReason(err error) string {
	if errors.Is(err, system.ErrNoTc) {
		return "the router lacks the kernel modules for it. Install the package kmod-sched-core (about 70 KB of flash): " +
			"LuCI, System, Software, or: opkg update && opkg install kmod-sched-core. SegAP then separates them within a minute " +
			"(if it is installed already, restart the router)"
	}
	return fmt.Sprintf("the filter for it can't be set (%v). SegAP keeps trying", err)
}
