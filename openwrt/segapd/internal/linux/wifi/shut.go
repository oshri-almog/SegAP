package wifi

import (
	"fmt"
	"slices"
	"strings"
	"time"
)

// After a bad start and another one the access point can also be one that nobody gets into any more: devices find it, and the password
// exchange never comes to its end (the RTL8192CU, 2 of 4 such starts; PI-DESIGN.md 17.10). Mostly that looks like a wrong password, which
// is no reason to start anything. But with a driver known to start badly this is one:
//
//   - a device that was connected in the start before, which SegAP ended itself, began the exchange several times since, and it didn't
//     come to its end;
//   - the passwords are still the same, and hostapd didn't say that the device used another one. (It can tell, once it has the device's
//     answer.)
//   - Nobody else has got in since: so nobody is thrown out either. Afterwards nothing of this counts any more.
//
// What can't be noticed: devices that don't even begin the exchange. Nothing tells them from devices that have gone away. And what can't be
// told apart: somebody without the password who uses the MAC of such a device while nobody is connected. The pauses between starts hold.

// regulars are the devices that were connected in the starts that went badly, and the passwords at that time.
type regulars struct {
	macs map[string]bool
	psk  []pass
}

const regularsMax = 16

// door is a device that waits for the end of the password exchange.
type door struct {
	times int
	last  time.Time
	wrong bool // its password is another one
}

// regular notes who was connected, before the access point is started again.
func (a *ap) regular() {
	if a.knew.macs == nil || !slices.Equal(a.knew.psk, a.psk) {
		a.knew = regulars{map[string]bool{}, slices.Clone(a.psk)}
	}
	for mac, w := range a.try.who {
		if (!w.came.IsZero() || !w.since.IsZero()) && len(a.knew.macs) < regularsMax {
			a.knew.macs[mac] = true
		}
	}
}

func (t *trial) door(mac string) *door {
	if t.doors == nil {
		t.doors = map[string]*door{}
	}
	d := t.doors[mac]
	if d == nil {
		d = &door{}
		t.doors[mac] = d
	}
	return d
}

// wrong: hostapd has the device's answer, and it was made with another password. Only of a regular: anybody in reach can send such answers,
// from as many MACs as he likes, and a trial lasts until the first device stays.
func (t *trial) wrong(mac string) {
	if t.knew[mac] {
		t.door(mac).wrong = true
	}
}

// shutOut is why nobody gets in any more by a fault of the start ("": somebody does, or nobody can tell).
func (m *Manager) shutOut(a *ap, now time.Time) string {
	t, l := &a.try, &m.Limits
	if !t.weak || len(a.knew.macs) == 0 || t.entered || !slices.Equal(a.knew.psk, a.psk) {
		return ""
	}
	if c := a.link(); c != nil && now.Sub(t.shut) >= l.TryDoor {
		t.shut = now
		for mac := range a.knew.macs {
			text, err := c.ask("STA "+mac, l.Command)
			if err != nil {
				break
			}
			s, ok := parseStation(text)
			if !ok || s.Authorized || !s.assoc || s.Signal != nil && *s.Signal < l.TrySignal || m.joinedElsewhere(mac, a.ifname) {
				continue
			}
			if d := t.door(mac); now.Sub(d.last) >= l.TryDoorGap {
				d.times, d.last = d.times+1, now
			}
		}
	}
	var who []string
	for mac, d := range t.doors {
		if a.knew.macs[mac] && !d.wrong && d.times >= l.TryDoors && now.Sub(d.last) <= l.TryDoorIn {
			who = append(who, fmt.Sprintf("%s was connected before, and now the password exchange with it didn't come to its end %d times", mac, d.times))
		}
	}
	slices.Sort(who)
	return strings.Join(who, "; ")
}
