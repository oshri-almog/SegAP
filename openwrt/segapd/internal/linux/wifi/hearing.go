package wifi

import (
	"fmt"
	"strings"
	"time"
)

// A USB adapter can go deaf: it still sends beacons, so the network is seen, but its driver no longer gets anything
// from the air (rtw88_usb after four USB errors). hostapd notices nothing. hearing decides from what was last heard
// whether that is the case.
//
// Proof that a radio hears, any of it is enough:
//   - a device's inactive time (mac80211 sets it back at every frame and every acknowledgement); with a driver that
//     claims acknowledgements it never saw, a change of what was received from the device instead,
//   - the received packets of the access point's interfaces,
//   - hostapd's list of devices it saw probe or authenticate, also strangers' (TRACK_STA_LIST),
//   - hostapd's events of a device that joined or answered a poll.
//
// Silence alone proves nothing: a radio with nobody around is silent too. So a radio is only called deaf when
//   - it was heard before (armed), since its start and since the last attempt to cure it, and
//   - devices were connected when it was last heard, and none of them said goodbye. A device that is polled and doesn't
//     answer counts as lost, one that leaves the network is heard doing so. With nobody connected, only a long silence
//     where strangers used to be heard counts.
//
// The one case that looks the same from here is the last device being carried out of reach. It costs one restart of an
// access point nobody uses: nothing more happens until something is heard again, and each time a restart brought
// nobody back, the silence that counts doubles.
type hearing struct {
	l         *Limits
	last      time.Time            // the last proof
	armed     bool                 // there was one since restarted
	crowd     map[string]time.Time // the devices connected at the last proof -> when each was last heard
	listed    int                  // devices hostapd lists now
	rx        map[string]uint64    // the interfaces' received packets
	polls     int                  // since the last proof
	pollWorks bool                 // this driver reports answers to a poll
	claims    bool                 // it reports acknowledgements of other frames that it doesn't know of (Manager.claimsAcks)
	bytes     map[string]int64     // the devices' received bytes
	learned   time.Time            // the last poll that was only to find that out
	patience  [2]int               // the factor on the silences: for one device or nobody, for several
	strangers int                  // samples that heard somebody while nobody was connected
	longest   time.Duration        // the longest silence with nobody connected that ended by itself
}

// sample is one look at a running access point.
type sample struct {
	at       time.Time
	stations []station
	rx       map[string]uint64 // interface -> received packets
	seen     time.Duration     // since hostapd last saw any device's probe; -1: none, or not known
}

// jitter: a silent device's "inactive for" and the clock never agree to the millisecond.
const jitter = time.Second

// proof notes that something was heard at t.
func (h *hearing) proof(t time.Time) bool {
	if !t.After(h.last.Add(jitter)) && h.armed {
		return false
	}
	if t.Before(h.last) {
		return false
	}
	if len(h.crowd) == 0 && h.armed && !h.last.IsZero() {
		h.longest = max(h.longest, t.Sub(h.last))
	}
	h.last, h.armed, h.polls = t, true, 0
	return true
}

func (h *hearing) observe(s sample) {
	var heard time.Time
	later := func(t time.Time) {
		if t.After(heard) {
			heard = t
		}
	}
	now, bytes := map[string]time.Time{}, map[string]int64{}
	for _, d := range s.stations {
		if !d.Authorized {
			continue
		}
		t := h.crowd[d.MAC]
		// (Without answers to polls a sleeping device's inactive time is the only sign of it, for what it is worth.)
		if h.claims && h.pollWorks && d.RxBytes != nil {
			if t.IsZero() && d.ConnectedSec >= 0 {
				t = s.at.Add(-time.Duration(d.ConnectedSec) * time.Second)
			}
			if old, had := h.bytes[d.MAC]; !had || old == *d.RxBytes {
				d.inactive = -1 // (Else it is what it can be at least.)
			}
		}
		if d.RxBytes != nil {
			bytes[d.MAC] = *d.RxBytes
		}
		if d.inactive >= 0 {
			if a := s.at.Add(-d.inactive); a.After(t) {
				t = a
			}
			later(s.at.Add(-d.inactive))
		}
		now[d.MAC] = t
	}
	for name, n := range s.rx {
		if old, had := h.rx[name]; had && n > old {
			later(s.at)
		}
	}
	h.rx, h.bytes = s.rx, bytes
	stranger := false
	if s.seen >= 0 {
		stranger = true
		later(s.at.Add(-s.seen))
	}
	h.listed = len(now)
	if heard.IsZero() || !h.proof(heard) {
		return
	}
	h.crowd = now
	if len(now) == 0 && stranger {
		h.strangers++
	}
}

// joined: hostapd reported at that some device answered it.
func (h *hearing) joined(at time.Time) { h.proof(at) }

// left: hostapd reported at that mac is gone. Soon after it was heard that is a goodbye (or hostapd sent it away); a
// deaf radio loses its devices only after many frames without an answer, which takes 10 seconds or more.
func (h *hearing) left(mac string, at time.Time) {
	if t, ok := h.crowd[mac]; ok && at.Sub(t) <= h.l.Goodbye {
		delete(h.crowd, mac)
	}
}

// sentOff: segapd itself disconnected mac.
func (h *hearing) sentOff(mac string) { delete(h.crowd, mac) }

// moved: these devices are on another of SegAP's access points, where they were heard at the given times. One that was
// heard there later than here has changed the band, which phones do without a goodbye.
func (h *hearing) moved(there map[string]time.Time) {
	for mac, t := range there {
		if here, ok := h.crowd[mac]; ok && t.After(here) {
			delete(h.crowd, mac)
		}
	}
}

// restarted: the access point is up again, with new counters. Nothing counts until something is heard, and who was here
// before may not have the password any more.
func (h *hearing) restarted() {
	h.armed, h.rx, h.bytes, h.listed, h.polls, h.crowd = false, nil, nil, 0, 0, nil
}

// suspect is why a radio that isn't called deaf yet may be ("": nothing speaks for it).
func (h *hearing) suspect(now time.Time) string {
	silence := now.Sub(h.last)
	if !h.armed || len(h.crowd) == 0 || silence < h.l.Suspect || h.pollWorks && h.listed > 0 && h.polls < h.l.Polls {
		return ""
	}
	return fmt.Sprintf("it had heard nothing of its %d devices for %d seconds, and nothing since", len(h.crowd), int(silence.Seconds()))
}

// several is the index in patience: losing several devices at once is a much better sign than losing one, so a false
// alarm of one kind doesn't slow the other down.
func (h *hearing) several() int {
	if len(h.crowd) >= 2 {
		return 1
	}
	return 0
}

// helped says after a cure of the given kind (several) whether it brought somebody back.
func (h *hearing) helped(kind int, ok bool) {
	if ok {
		h.patience[kind] = 1
		return
	}
	h.patience[kind] = min(2*max(h.patience[kind], 1), h.l.Patience)
	h.crowd = nil
}

// wantsPoll: the listed devices should be asked for a sign of life. Once a minute they are also asked while all is well,
// until an answer shows that this driver reports them.
func (h *hearing) wantsPoll(now time.Time) bool {
	if !h.armed || h.listed == 0 {
		return false
	}
	if now.Sub(h.last) >= h.l.PollAfter {
		h.polls++
		return true
	}
	if !h.pollWorks && now.Sub(h.learned) >= time.Minute {
		h.learned = now
		return true
	}
	return false
}

// deaf is why the radio is taken for deaf at now ("": it isn't).
func (h *hearing) deaf(now time.Time) string {
	if !h.armed {
		return ""
	}
	silence, n := now.Sub(h.last), len(h.crowd)
	need := h.l.SilentOne
	switch {
	case n >= 2:
		need = h.l.SilentMany
	case n == 0:
		if h.listed > 0 || h.strangers < h.l.Strangers {
			return ""
		}
		need = max(h.l.SilentNobody, 4*h.longest)
	}
	need *= time.Duration(max(h.patience[h.several()], 1))
	if h.listed > 0 {
		// hostapd still lists devices. If this driver reports answers to a poll, they have to miss some; if not, a
		// sleeping phone looks the same, and hostapd is left to drop them first (it does so after 5 minutes).
		if h.pollWorks && h.polls < h.l.Polls {
			return ""
		}
		if !h.pollWorks {
			need = max(need, h.l.SilentListed)
		}
	}
	if silence < need {
		return ""
	}
	minutes := int(silence.Minutes())
	switch n {
	case 0:
		return fmt.Sprintf("it has heard nothing for %d minutes, not even other people's devices", minutes)
	case 1:
		return fmt.Sprintf("it lost its only device and has heard nothing for %d minutes", minutes)
	}
	return fmt.Sprintf("it lost all %d devices at once and has heard nothing for %d minutes", n, minutes)
}

// parseSeen is the age of the newest entry of TRACK_STA_LIST ("<mac> <seconds> <signal>" per line); -1: none.
func parseSeen(text string) time.Duration {
	best := time.Duration(-1)
	for _, l := range strings.Split(text, "\n") {
		var mac string
		var sec, sig int
		if n, _ := fmt.Sscanf(l, "%s %d %d", &mac, &sec, &sig); n < 2 || sec < 0 || len(mac) != 17 {
			continue
		}
		if d := time.Duration(sec) * time.Second; best < 0 || d < best {
			best = d
		}
	}
	return best
}
