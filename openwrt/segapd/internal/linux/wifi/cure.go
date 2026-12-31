package wifi

import (
	"errors"
	"fmt"
	"maps"
	"strconv"
	"strings"
	"time"
)

// The cure of a deaf radio (hearing.go says how one is found): first hostapd is started again. If nothing is heard then,
// the driver of the adapter is taken off its one USB interface and put on again, through /sys. No USB reset, no hub, no
// other device, no module that others may use.
const (
	stepHostapd = 1
	stepDriver  = 2
)

// recovery is a cure that is going on: step was done, and since up the access point is listening for its effect.
type recovery struct {
	step   int
	tried1 bool // hostapd was started again in this round, without effect
	kind   int  // hearing.several
	why    string
	up     time.Time // zero: it isn't up yet
}

// listen takes a sample of a healthy access point and acts when the radio has gone deaf.
func (m *Manager) listen(a *ap) {
	c, err := m.connect(a)
	if err != nil {
		return
	}
	// hostapd stops sending events to a listener that was too slow for it, without a word.
	if a.attached++; a.attached >= 12 {
		a.attached = 0
		if errors.Is(c.do("DETACH", m.Limits.Command), errRefused) {
			m.Logf("%s: hostapd had stopped sending events", a.ifname)
		}
		_ = c.do("ATTACH", m.Limits.Command)
	}
	list, err := walk(c, m.Limits)
	if err != nil {
		return // no sample is better than a wrong one
	}
	seen := time.Duration(-1)
	if text, err := c.ask("TRACK_STA_LIST", m.Limits.Command); err == nil {
		seen = parseSeen(text)
	}
	m.sawAll(a, list, m.now())
	a.try.sample(&m.Limits, a.ifname, list, m.now(), m.leasesOf(), func(mac string) bool { return m.joinedElsewhere(mac, a.ifname) })
	s := sample{at: m.now(), stations: list, rx: m.received(a.ifname), seen: seen}
	there := map[string]time.Time{}
	for _, b := range m.list() {
		if b != a {
			b.set(func() { maps.Copy(there, b.ears.crowd) })
		}
	}
	var why string
	var poll bool
	var kind int
	a.set(func() {
		a.ears.observe(s)
		a.ears.moved(there)
		why, kind = a.ears.deaf(s.at), a.ears.several()
		poll = a.ears.wantsPoll(s.at)
	})
	if poll && why == "" {
		// An answer comes as an event, and sets the device's inactive time back.
		for i, d := range list {
			if d.Authorized && i < 16 {
				_, _ = c.ask("POLL_STA "+d.MAC, m.Limits.Command)
			}
		}
	}
	m.cure(a, s.at, why, kind)
}

// received are the received packets of the access point's interfaces (not of the radio's own wlanN).
func (m *Manager) received(ifname string) map[string]uint64 {
	out := map[string]uint64{}
	for n := range m.devs() {
		if n != ifname && !strings.HasPrefix(n, ifname+"-v") {
			continue
		}
		if v, err := strconv.ParseUint(m.read(sysNet+"/"+n+"/statistics/rx_packets"), 10, 64); err == nil {
			out[n] = v
		}
	}
	return out
}

// cure decides after a sample. Whoever is heard by then has ended the silence, so no restart hits a device that works.
func (m *Manager) cure(a *ap, now time.Time, why string, kind int) {
	if a.rec.step != 0 && !a.rec.up.IsZero() {
		a.mu.Lock()
		heard := a.ears.armed
		a.mu.Unlock()
		window := m.Limits.HelpsHostapd
		if a.rec.step == stepDriver {
			window = m.Limits.HelpsDriver
		}
		switch {
		case heard:
			m.cured(a, true)
		case now.Sub(a.rec.up) < window:
		case a.rec.step == stepHostapd:
			m.step(a, stepDriver, now)
		default:
			m.cured(a, false)
		}
		return
	}
	if why == "" && a.limited {
		a.limited = false
		a.set(func() { a.note = "" })
	}
	if why == "" || a.rec.step != 0 {
		return
	}
	a.rec = recovery{why: why, kind: kind}
	if a.useless {
		// Last time only the driver helped. It is the same fault: don't spend a restart on hostapd.
		if _, usb := m.usbOf(a.phy); usb {
			m.step(a, stepDriver, now)
			return
		}
	}
	m.step(a, stepHostapd, now)
}

// step does one step of the cure, if it doesn't have to wait.
func (m *Manager) step(a *ap, step int, now time.Time) {
	var u usbInterface
	if step == stepDriver {
		var usb bool
		if u, usb = m.usbOf(a.phy); !usb {
			m.cured(a, false)
			return
		}
		if n := m.otherUse(a.phy, a.ifname); n != "" {
			a.set(func() {
				a.note = "The Wi-Fi adapter seems deaf, but its driver isn't loaded again: " + n + " has a connection on it"
			})
			m.cured(a, false)
			return
		}
	}
	ok, next := m.mayRestart(a, now)
	if !ok {
		if !a.limited { // said once, not with every sample
			note := fmt.Sprintf("USB connection disturbed: the Wi-Fi adapter hears nothing (%s), and starting it again helped only for a while. The next "+
				"try is at %s. Another USB port, a hub with its own power supply, or more distance to a HaLow board may help", a.rec.why, next.Format("15:04"))
			a.limited = true
			a.set(func() { a.note = note })
			m.Logf("%s: %s", a.ifname, note)
		}
		if step == stepHostapd || !a.rec.tried1 && a.rec.step == 0 {
			a.rec = recovery{} // asked again with the next sample
		}
		return
	}
	a.limited = false
	a.restarts = append(a.restarts, now)
	what := "hostapd was started again"
	if step == stepDriver {
		what = "its driver was loaded again"
	}
	note := fmt.Sprintf("The Wi-Fi adapter seemed deaf (%s): %s at %s", a.rec.why, what, now.Format("15:04"))
	a.set(func() { a.note = note })
	m.Logf("%s: %s", a.ifname, note)
	a.rec.tried1 = a.rec.tried1 || a.rec.step == stepHostapd
	a.rec.step, a.rec.up = step, time.Time{}
	m.save(a)
	if step == stepDriver {
		m.driverStart(a, u)
		return
	}
	if err := m.begin(a, true); err != nil {
		m.failed(a, err)
	}
}

// cured ends a round.
func (m *Manager) cured(a *ap, ok bool) {
	if ok {
		if a.rec.step == stepDriver && a.rec.tried1 {
			a.useless = true
		}
		m.Logf("%s hears again", a.ifname)
	} else {
		m.Logf("%s: still nothing heard; waiting until something is", a.ifname)
	}
	kind := a.rec.kind
	a.set(func() {
		a.ears.helped(kind, ok)
		if !ok {
			a.ears.armed = false
		}
	})
	a.rec = recovery{}
}

// ---------------------------------------------------------------- loading the driver again

// driverWork is an unbind and bind in progress. Each write to /sys can take long (the driver talks to a device that may
// not answer), and nothing can break it off: it runs beside the tick, which only looks whether it is done.
type driverWork struct {
	binding bool
	done    chan error // nil: no write is running
	at      time.Time  // the write began, or ended
	tries   int
	came    time.Time // the radio is back since
}

const (
	driverPause = 2 * time.Second // between unbind and bind, and before the new radio is used (udev may rename it)
	bindRetry   = 10 * time.Second
	bindMax     = 5 * time.Minute
)

// driverStart begins with the access point still up. The interface's name is on file before its driver is gone.
func (m *Manager) driverStart(a *ap, u usbInterface) {
	if err := m.takeDown(a); err != nil {
		m.failed(a, err)
		return
	}
	a.un = &u
	m.save(a)
	now := m.now()
	a.drv = driverWork{at: now}
	m.write(a, usbDrv+"/"+u.Driver+"/unbind", u.Name)
	a.enter(phDriver, "the driver of its Wi-Fi adapter is being loaded again", now)
}

// driverBind goes on where another segapd stopped, or a bind failed.
func (m *Manager) driverBind(a *ap) {
	a.drv = driverWork{binding: true, at: m.now().Add(-driverPause)}
	a.enter(phDriver, "the driver of its Wi-Fi adapter is being loaded again", m.now())
}

func (m *Manager) write(a *ap, file, text string) {
	done := make(chan error, 1)
	a.drv.done, a.drv.at = done, m.now()
	s := m.Sys
	go func() { done <- s.WriteFile(file, []byte(text)) }()
}

// driverStep goes on with it; it never waits.
func (m *Manager) driverStep(a *ap) {
	now := m.now()
	d := &a.drv
	if d.done != nil {
		select {
		case err := <-d.done:
			d.done, d.at = nil, now
			if err != nil {
				m.Logf("%s: the driver of %s: %v", a.ifname, a.un.Name, err)
			}
		default:
			if now.Sub(d.at) >= m.Limits.StopGive {
				a.set(func() {
					a.reason = "the driver of its Wi-Fi adapter doesn't answer: unplug the adapter and plug it in again"
				})
			}
			return
		}
	}
	if !m.plugged(a.un.Name) {
		// It was unplugged meanwhile. Plugged in again it gets its driver from the kernel.
		m.driverDone(a)
		a.enter(phGone, "the Wi-Fi adapter ("+a.r.Netdev+") isn't plugged in", now)
		return
	}
	if m.driverOf(a.un.Name) == "" {
		wait := driverPause
		if d.tries > 0 {
			wait = min(bindRetry<<min(d.tries-1, 5), bindMax)
		}
		if now.Sub(d.at) >= wait {
			d.binding = true
			d.tries++
			m.write(a, usbDrv+"/"+a.un.Driver+"/bind", a.un.Name)
		}
		return
	}
	if !d.binding { // the unbind was refused: the driver is still there, so there is nothing more to try
		m.driverDone(a)
		m.failed(a, errors.New("the driver of its Wi-Fi adapter can't be loaded again"))
		return
	}
	phy, netdev := m.radioByMAC(a.mac)
	switch {
	case phy == "" || netdev == "":
		if now.Sub(d.at) >= m.Limits.RadioWait {
			m.driverDone(a)
			m.failed(a, errNoRadio)
		}
	case d.came.IsZero():
		d.came = now
	case now.Sub(d.came) >= driverPause:
		m.driverDone(a)
		if err := m.begin(a, true); err != nil {
			m.failed(a, err)
		}
	}
}

func (m *Manager) driverDone(a *ap) {
	a.un, a.drv = nil, driverWork{}
	m.save(a)
}

// bindBack gives the adapter its driver back before a Start or Stop that came in the middle.
func (m *Manager) bindBack(a *ap) error {
	if a.un == nil {
		return nil
	}
	if a.phase != phDriver && a.drv.done == nil {
		a.drv = driverWork{binding: true}
	}
	begun := m.now()
	for {
		if a.drv.done != nil {
			select {
			case err := <-a.drv.done:
				a.drv.done = nil
				if err != nil {
					m.Logf("%s: the driver of %s: %v", a.ifname, a.un.Name, err)
				}
			default:
			}
		} else {
			gone := !m.plugged(a.un.Name)
			if gone || m.driverOf(a.un.Name) != "" {
				if phy, netdev := m.radioByMAC(a.mac); gone || phy != "" && netdev != "" || m.now().Sub(begun) >= m.Limits.DriverWait {
					m.driverDone(a)
					return nil
				}
			} else if a.drv.tries == 0 || m.now().Sub(a.drv.at) >= driverPause {
				a.drv.tries++
				m.write(a, usbDrv+"/"+a.un.Driver+"/bind", a.un.Name)
			}
		}
		if m.now().Sub(begun) >= m.Limits.DriverWait {
			return errors.New("the driver of the Wi-Fi adapter can't be loaded again: unplug the adapter and plug it in again")
		}
		// A command, as a sign of life for the watchdog.
		_, _ = m.Sys.Query("systemctl", "is-active", a.unit())
		m.sleep(m.Limits.Poll)
	}
}
