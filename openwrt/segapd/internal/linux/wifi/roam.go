package wifi

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// A device that has a copy of another one's MAC, and the password of another network, throws the real one out each time it
// joins, and the real one comes back and throws out the copy. No firewall rule can stop that, but it can be told from
// outside: the MAC changes its network again and again. Somebody who types another password changes it once.

// visit is where a MAC was last seen joining. A network is known by its bridge: its number changes with the settings.
type visit struct {
	bridge  string
	ap      string // the access point
	joined  time.Time
	seen    time.Time
	roamed  time.Time // it changed the access point
	changes []change
}

type change struct {
	at       time.Time
	from, to string
}

// sameVisit is how far two readings of when a device joined can be apart: hostapd counts whole seconds.
const sameVisit = 2 * time.Second

// visited notes that mac is in the network of bridge since joined. sure: hostapd just reported it. Else it is from the list
// of devices, where one that went to the other access point without a goodbye stays for minutes: only a later joining
// counts.
func (m *Manager) visited(mac, ap, bridge string, joined time.Time, sure bool) {
	if bridge == "" {
		return
	}
	now := m.now()
	m.mu.Lock()
	defer m.mu.Unlock()
	if now.Sub(m.swept) >= time.Minute {
		m.swept = now
		for k, v := range m.visits {
			if now.Sub(v.seen) >= m.Limits.JumpsIn {
				delete(m.visits, k)
			}
		}
	}
	v := m.visits[mac]
	if v == nil {
		m.visits[mac] = &visit{bridge: bridge, ap: ap, joined: joined, seen: now}
		return
	}
	v.seen = now
	if !sure && !joined.After(v.joined.Add(sameVisit)) || joined.Before(v.joined) {
		return // (The two access points' events are taken by two goroutines.)
	}
	if bridge != v.bridge {
		v.changes = append(v.recent(now, m.Limits.JumpsIn), change{now, v.bridge, bridge})
	}
	if ap != v.ap {
		v.roamed = now
	}
	v.bridge, v.ap, v.joined = bridge, ap, joined
}

// roamed: mac has changed from one access point to another since then.
func (m *Manager) roamed(mac string, since time.Time) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	v := m.visits[mac]
	return v != nil && v.roamed.After(since)
}

// joinedElsewhere: the last access point that mac joined isn't ap.
func (m *Manager) joinedElsewhere(mac, ap string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	v := m.visits[mac]
	return v != nil && v.ap != ap
}

func (v *visit) recent(now time.Time, in time.Duration) []change {
	return slices.DeleteFunc(slices.Clone(v.changes), func(c change) bool { return now.Sub(c.at) >= in })
}

// Jumper is a MAC that keeps changing its network.
type Jumper struct {
	MAC     string
	Bridges []string // of the networks
	Changes int      // in the last Limits.JumpsIn
	In      time.Duration
	Last    time.Time
}

// Jumpers are the MACs that changed their network at least Limits.Jumps times lately, for the status.
func (m *Manager) Jumpers() []Jumper {
	now := m.now()
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Jumper
	for mac, v := range m.visits {
		c := v.recent(now, m.Limits.JumpsIn)
		if len(c) < m.Limits.Jumps {
			continue
		}
		j := Jumper{MAC: mac, Changes: len(c), In: m.Limits.JumpsIn, Last: c[len(c)-1].at}
		for _, x := range c {
			j.Bridges = append(j.Bridges, x.from, x.to)
		}
		slices.Sort(j.Bridges)
		j.Bridges = slices.Compact(j.Bridges)
		out = append(out, j)
	}
	slices.SortFunc(out, func(a, b Jumper) int { return strings.Compare(a.MAC, b.MAC) })
	return out
}

// Warning is the text for the user; name gives a bridge's network ("": it is gone).
func (j Jumper) Warning(name func(bridge string) string) string {
	var names []string
	for _, b := range j.Bridges {
		if n := name(b); n != "" {
			names = append(names, n)
		}
	}
	where := ""
	if len(names) > 1 {
		where = " (" + strings.Join(names, ", ") + ")"
	}
	return fmt.Sprintf("The device %s changed its network%s %d times in %d minutes. Another device may use a copy of its MAC address: whenever one of them joins, the other is thrown out. "+
		"If you don't know why, give these networks new passwords", j.MAC, where, j.Changes, int(j.In.Minutes()))
}

// bridgeOfVlan is the bridge of the network with hostapd's number vid. a.mu is held.
func (a *ap) bridgeOfVlan(vid int) string {
	name := a.ifname // single mode: no number
	if vid > 0 {
		name = fmt.Sprintf("%s-v%d", a.ifname, vid)
	}
	if i := slices.IndexFunc(a.ports, func(p render.Port) bool { return p.Name == name }); i >= 0 {
		return a.ports[i].Bridge
	}
	return ""
}

// sawAll takes the list of a sample.
func (m *Manager) sawAll(a *ap, list []station, at time.Time) {
	for _, s := range list {
		if !s.Authorized || s.ConnectedSec < 0 {
			continue
		}
		bridge := ""
		a.set(func() { bridge = a.bridgeOfVlan(s.VlanID) })
		m.visited(s.MAC, a.ifname, bridge, at.Add(-time.Duration(s.ConnectedSec)*time.Second), false)
	}
}

// joinedSoon asks hostapd in which network mac is now: its event doesn't say it. Not in the reader's goroutine, which has
// to read the answer. More events meanwhile are done by the same goroutine, with a pause, whatever number comes.
func (m *Manager) joinedSoon(a *ap, mac string, at time.Time) {
	a.set(func() {
		if a.fresh == nil {
			a.fresh = map[string]time.Time{}
		}
		a.fresh[mac] = at
	})
	if a.asking.CompareAndSwap(false, true) {
		go m.askJoined(a)
	}
}

func (m *Manager) askJoined(a *ap) {
	next := func() (mac string, at time.Time) {
		a.set(func() {
			for mac, at = range a.fresh {
				delete(a.fresh, mac)
				return
			}
		})
		return mac, at
	}
	for {
		for mac, at := next(); mac != ""; mac, at = next() {
			c := a.link()
			if c == nil {
				break // the next sample has the list
			}
			if text, err := c.ask("STA "+mac, m.Limits.Command); err == nil {
				if s, ok := parseStation(text); ok && s.Authorized {
					bridge := ""
					a.set(func() { bridge = a.bridgeOfVlan(s.VlanID) })
					m.visited(s.MAC, a.ifname, bridge, at, true)
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		a.asking.Store(false)
		more := false
		a.set(func() { more = len(a.fresh) > 0 && a.ctl != nil })
		if !more || !a.asking.CompareAndSwap(false, true) {
			return
		}
	}
}
