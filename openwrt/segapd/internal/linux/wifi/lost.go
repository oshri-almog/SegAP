package wifi

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

// A start can also go half well: a device joins and gets data, a second or two later the access point can't be heard any more, the
// device notices that, looks for it and joins again, without an end (the RTL8192CU, 4 of 10 starts; PI-DESIGN.md 17.9). Each visit begins
// with good answers, so nothing in trial.go's verdict sees it.
//
// What tells it is how the visits end. A device of its own free will answers until it says goodbye, and one that switches its radio off
// stays away for a while. So a visit counts as lost when it was a short one and
//
//   - the device said in its goodbye that it doesn't hear the access point any more (reason 4: its kernel has missed the beacons), and came
//     back within half a minute. So it is with the real RTL8192CU: data gets through until the end, and each question is answered
//     (PI-DESIGN.md 17.10). Somebody who leaves gives another reason. This counts only with a driver known to start badly;
//   - it had left SegAP's last question without an answer, said goodbye, and came back within seconds, or
//   - hostapd didn't notice its leaving, and it joins again although it was heard only seconds before.
//
// Several lost visits of one device within a short time are a bad start, with a driver known for it. With any other they are more likely
// the device's own fault, and the status says so.
//
// Not counted, besides those of trial.go: a device that has changed its network or SegAP's access point lately, or was heard weakly. And
// while another device stays connected, or has just answered, the access point holds its devices: then nothing is said or done. (An answer
// says so only of a device whose last visit ended well: in a half-bad start every device answers at first.)
//
// What can't be told apart: a device that switches its radio off without a goodbye for less than Limits.TryLost, again and again; and with a
// driver known for it one that hears the access point badly by its own fault, although it is heard well itself; and somebody in reach who sends
// goodbyes in a device's name, which needs no password. He throws the devices out anyway. What SegAP adds are three starts and then one after
// each pause (Manager.dudPause), and nothing once he lets one device stay for 20 seconds.

// mark is hostapd's event of a device.
type mark struct {
	mac  string
	at   time.Time
	what markKind
}

type markKind int

const (
	markJoined markKind = iota
	markLeft
	markMissed // it left, and said that it doesn't hear the access point any more
	markWrong  // its password is another one (shut.go)
)

// beaconsMissed is the reason in the goodbye of a device that gave up the access point because it heard nothing of it any more.
const beaconsMissed = 4

// parting is the last goodbye that hostapd told the reason of, just before it said that the device is gone.
type parting struct {
	mac    string
	at     time.Time
	reason int
}

// attach asks hostapd for its events. With an adapter that is known to start badly also for the reasons of goodbyes, which are among what
// it says for the search for faults; each ATTACH sets that back.
func (m *Manager) attach(a *ap, c *ctrl) error {
	if err := c.do("ATTACH", m.Limits.Command); err != nil {
		return err
	}
	if u, usb := m.usbOf(a.phy); usb && platform.StartsBadly(u.Driver) {
		// A hostapd that refuses it is as good. One that didn't answer has cost the connection (ctrl.ask).
		if err := c.do("LEVEL 2", m.Limits.Command); err != nil && !errors.Is(err, errRefused) {
			return err
		}
	}
	return nil
}

// goodbye notes the reason in "STA=<MAC> reason_code=<number>".
func (a *ap) goodbye(text string, at time.Time) {
	var p parting
	for _, f := range strings.Fields(text) {
		switch k, v, _ := strings.Cut(f, "="); k {
		case "STA":
			p.mac = strings.ToLower(v)
		case "reason_code":
			p.reason, _ = strconv.Atoi(v)
		}
	}
	p.at = at
	a.set(func() { a.parted = p })
}

const marksMax = 1000 // between two ticks

// noted keeps such an event for the trial. a.mu is held.
func (a *ap) noted(mac string, at time.Time, what markKind) {
	if p := a.parted; what == markLeft && p.mac == mac && p.reason == beaconsMissed && at.Sub(p.at) <= sameVisit {
		what = markMissed
	}
	if a.trying.Load() && len(a.marks) < marksMax {
		a.marks = append(a.marks, mark{mac, at, what})
	}
}

// visits takes the events since the last tick, after the frames since then.
func (t *trial) visits(l *Limits, marks []mark) {
	for _, e := range marks {
		if e.what == markWrong {
			t.wrong(e.mac)
			continue
		}
		if w := t.witness(e.mac); e.what == markJoined {
			w.begins(l, e.at, true)
			t.entered = true
		} else if w.came.Before(e.at) {
			w.went, w.dumb, w.asked = e.at, w.asked > 0 && e.at.Sub(w.firstAsk) >= l.TryReply, 0
			w.missed = t.weak && e.what == markMissed
		}
	}
}

// signed: a frame of the device arrived since the last tick.
func (w *witness) signed(now time.Time) {
	if !now.Equal(w.sign) {
		w.before, w.sign = w.sign, now
	}
}

// begins: the device joined at that time. exact: hostapd just said so. Else it is from the list of devices, in whole seconds, and may be
// what an event has told or will tell.
func (w *witness) begins(l *Limits, at time.Time, exact bool) {
	if !w.came.IsZero() && !(exact && w.exact) && at.Sub(w.came) <= sameVisit {
		if exact {
			w.came, w.exact = at, true
		}
		return
	}
	if !w.came.IsZero() {
		last, end, bye := w.came, at, false
		if w.sign.After(at) { // it may be of the new visit
			w.sign = w.before
		}
		if w.sign.After(last) {
			last = w.sign
		}
		lost := at.Sub(last) <= l.TryLost
		if at.Sub(w.went) >= l.TryAnew && w.went.After(w.came) { // (Else hostapd noticed only now that it was gone.)
			end, lost, bye = w.went, w.dumb && at.Sub(w.went) <= l.TryBack || w.missed && at.Sub(w.went) <= l.TryAway, !w.dumb && !w.missed
		}
		w.torn = !bye && end.Sub(w.came) < l.TryWell
		if end.Sub(w.came) >= l.TryWell {
			w.lost = nil
		} else if lost {
			w.lost = append(w.lost, at)
		}
		w.again = at
	}
	w.came, w.exact, w.went, w.dumb, w.missed, w.asked = at, exact, time.Time{}, false, false, 0
}

// loser is the device that loses the access point again and again, and how often it did lately ("": none). roamed: this one has changed
// SegAP's access point lately.
func (t *trial) loser(l *Limits, now time.Time, roamed func(mac string) bool) (who string, times int) {
	for mac, w := range t.who {
		if w.there && !w.heard.Before(w.since.Add(l.TryWell)) {
			return "", 0 // it stays
		}
		if len(w.lost) > 0 && roamed(mac) {
			w.lost = nil
		}
		w.lost = slices.DeleteFunc(w.lost, func(at time.Time) bool { return now.Sub(at) > l.TryLostIn })
		n := len(w.lost)
		if n < l.TryLosses && (n == 0 || mac != t.told) { // (What was said stays until nothing is left of it.)
			if !w.torn && !w.answered.IsZero() && now.Sub(w.answered) <= l.TryFresh {
				return "", 0
			}
			continue
		}
		if w.signal == 0 || w.signal < l.TrySignal || w.alien || !w.ip.IsValid() && w.answered.IsZero() {
			continue
		}
		// (The status goes on naming the same one.)
		if who == "" || mac == t.told || who != t.told && (n > times || n == times && mac < who) {
			who, times = mac, n
		}
	}
	return who, times
}

// tell says in the status that the device mac loses the access point again and again; "": none does any more.
func (m *Manager) tell(a *ap, mac string, usb bool) {
	t := &a.try
	if mac == t.told {
		return
	}
	a.set(func() {
		if t.note != "" && a.note == t.note {
			a.note = ""
		}
	})
	t.told, t.note = mac, ""
	if mac == "" {
		return
	}
	note := fmt.Sprintf("The device %s loses SegAP's %sWi-Fi again and again, seconds after it connected. If only this device has that, the fault is probably its own. "+
		"If others have it too, stop SegAP and start it again", mac, band(a))
	if usb {
		note += "; if that doesn't help, another USB Wi-Fi adapter may be better"
	}
	t.note = note
	a.set(func() { a.note = note })
	if w := t.witness(mac); !w.named {
		w.named = true
		m.Logf("%s: %s", a.ifname, note)
	}
}

func band(a *ap) string { return map[string]string{"2g": "2.4 GHz ", "5g": "5 GHz "}[a.r.Band] }
