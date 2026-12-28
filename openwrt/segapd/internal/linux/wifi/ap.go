package wifi

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// phase is where an access point is.
type phase int

const (
	phOff       phase = iota // not wanted
	phUnmanaged              // its interface is made; NetworkManager has to leave it alone
	phEnabling               // the unit is started; hostapd has to say ENABLED
	phUp
	phWaiting // it failed or ended: started again at next
	phGone    // its adapter isn't there
	phDriver  // the adapter's driver is being loaded again (driver.go)
)

// ap is one access point. op is held for an operation (Start, Stop, a tick), which alone changes the fields; mu guards
// them against the readers beside it: State, Stations and hostapd's events.
type ap struct {
	ifname string
	op     sync.Mutex
	wanted atomic.Int32 // operations waiting for op

	mu      sync.Mutex
	r       render.OsRadio
	keep    bool // Tick looks after it
	phase   phase
	begun   time.Time // the phase
	reason  string
	note    string
	next    time.Time
	gap     time.Duration // the pause before the start after next (0: the next one is at once)
	channel int
	ctl     *ctrl
	ears    hearing

	conf   conf
	phy    string
	mac    string // the radio's permanent MAC
	ports  []render.Port
	psk    []pass // the passwords hostapd has
	asked  bool   // NetworkManager was asked to let go
	reload bool   // the password file changed while hostapd was starting

	sampled   time.Time
	lookNow   atomic.Bool // don't wait for the next sample
	retryNow  atomic.Bool // don't wait for next
	unwell    time.Time   // hostapd doesn't answer, or isn't ENABLED, since
	portsBad  string      // the last complaint about its ports, so that it is logged once
	portsDue  atomic.Bool
	portsBusy atomic.Bool

	rec      recovery
	restarts []time.Time // for deafness, in the last hour
	limited  bool        // the note says that the hour's limit is reached
	attached int         // samples since the last look whether hostapd still sends its events
	useless  bool        // starting hostapd again didn't cure this radio's deafness last time, the driver did
	un       *usbInterface
	drv      driverWork
}

func (a *ap) set(f func()) {
	a.mu.Lock()
	defer a.mu.Unlock()
	f()
}

func (a *ap) enter(p phase, reason string, now time.Time) {
	a.set(func() { a.phase, a.reason, a.begun = p, reason, now })
}

// retry plans the next start for at.
func (a *ap) retry(at time.Time, reason string) {
	a.set(func() { a.phase, a.reason, a.next = phWaiting, reason, at })
}

func (a *ap) link() *ctrl {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.ctl
}

func (a *ap) disconnect() {
	a.mu.Lock()
	c := a.ctl
	a.ctl = nil
	a.mu.Unlock()
	if c != nil {
		c.close()
	}
}

func (a *ap) unit() string { return Unit(a.ifname) }

// ---------------------------------------------------------------- starting

var errNoRadio = errors.New("the Wi-Fi adapter isn't there")

// find sets the radio: at a Start the one its facts name, later the one with the same permanent MAC, whatever it is
// called now.
func (m *Manager) find(a *ap, byMAC bool) error {
	phy, netdev := "", a.r.Netdev
	if !byMAC || a.mac == "" {
		phy = m.phyOf(netdev)
	}
	if phy == "" {
		phy, netdev = m.radioByMAC(a.mac)
	}
	if phy == "" {
		return fmt.Errorf("%w (%s)", errNoRadio, a.r.Netdev)
	}
	mac := m.permMAC(phy)
	a.set(func() {
		a.phy, a.mac = phy, mac
		if netdev != "" && netdev != a.r.Netdev {
			m.Logf("the Wi-Fi adapter of %s is called %s now (it was %s)", a.ifname, netdev, a.r.Netdev)
			a.r.Netdev = netdev
		}
	})
	return nil
}

// begin takes down what is left of the access point, makes its interface new and leaves the rest to advance.
func (m *Manager) begin(a *ap, byMAC bool) error {
	if a.r.Mode == "flat" {
		return errors.New("several networks on this Wi-Fi radio aren't possible yet: it takes one")
	}
	c, err := m.readConf(a.ifname)
	if err != nil {
		return err
	}
	if m.noCountry(c) {
		return errors.New(needCountry)
	}
	if err := m.find(a, byMAC); err != nil {
		return err
	}
	if err := m.takeDown(a); err != nil {
		return err
	}
	ports := m.wantedPorts(a.ifname)
	// hostapd would make a missing bridge itself, without address, rules or a fixed MAC.
	have := m.devs()
	for _, p := range ports {
		if !have[p.Bridge] {
			return fmt.Errorf("the bridge %s isn't there", p.Bridge)
		}
	}
	var psk []pass
	if c.pskFile != "" {
		if psk, err = m.readPSK(c.pskFile); err != nil {
			return err
		}
	}
	if err := m.addInterface(a.phy, a.ifname, a.mac); err != nil {
		return err
	}
	a.set(func() { a.conf, a.ports, a.psk, a.asked, a.reload, a.unwell = c, ports, psk, false, false, time.Time{} })
	a.enter(phUnmanaged, "it is starting", m.now())
	return nil
}

func (m *Manager) readPSK(file string) ([]pass, error) {
	data, err := m.Sys.ReadFile(file)
	if err != nil {
		return nil, fmt.Errorf("the password list can't be read: %w", err)
	}
	return parsePSK(string(data))
}

// advance does what can be done now to get a starting access point up; it never waits.
func (m *Manager) advance(a *ap) (up bool, err error) {
	now := m.now()
	waited := now.Sub(a.begun)
	if a.phase == phUnmanaged {
		state, nm := m.managed(a.ifname)
		switch {
		case !nm || state == "unmanaged":
		case state == "" && waited >= m.Limits.UnmanagedAs: // it doesn't know the interface: nothing to wait for
		case waited >= m.Limits.Unmanaged:
			return false, fmt.Errorf("NetworkManager doesn't leave %s alone (it says %q)", a.ifname, state)
		default:
			if state != "" && waited >= m.Limits.UnmanagedAs && !a.asked {
				a.asked = true
				m.Logf("NetworkManager says %q of %s: asking it to leave it alone", state, a.ifname)
				if err := m.Sys.Exec("nmcli", "device", "set", a.ifname, "managed", "no"); err != nil {
					m.Logf("nmcli: %v", err)
				}
			}
			return false, nil
		}
		if err := m.startUnit(a.unit()); err != nil {
			return false, err
		}
		a.enter(phEnabling, "it is starting", now)
		return false, nil
	}

	// hostapd makes its ports before it is up: they get their settings before a device can join.
	m.fixPorts(a, true)
	state := ""
	if kv, err := m.status(a); err == nil {
		if state = kv["state"]; state == "ENABLED" {
			return true, m.nowUp(a, kv)
		}
	}
	st := m.unit(a.unit())
	switch {
	case st.active == "failed", st.active == "inactive" && waited >= m.Limits.EndedEarly:
		return false, errors.New("hostapd ended at once")
	case waited >= m.Limits.Enable:
		if state != "" {
			state = " (it is at " + state + ")"
		}
		return false, fmt.Errorf("hostapd didn't get the access point up in %d seconds%s", int(m.Limits.Enable.Seconds()), state)
	}
	return false, nil
}

// nowUp: hostapd says ENABLED.
func (m *Manager) nowUp(a *ap, kv map[string]string) error {
	now := m.now()
	m.fixPorts(a, true)
	if a.reload {
		a.reload = false
		if err := m.reloadPasswords(a); err != nil {
			return err
		}
	}
	ch := a.conf.channel
	if _, err := fmt.Sscan(kv["channel"], &ch); err != nil || ch == 0 {
		ch = a.r.Channel
	}
	a.set(func() {
		a.phase, a.reason, a.begun, a.channel, a.unwell = phUp, "", now, ch, time.Time{}
		a.ears.restarted()
		a.sampled = time.Time{}
		if a.rec.step != 0 {
			a.rec.up = now
		}
	})
	m.Logf("%s is up on channel %d", a.ifname, ch)
	return nil
}

// why adds hostapd's own words to an error of the unit's.
func (m *Manager) why(a *ap, err error) error {
	if a.phase != phEnabling {
		return err
	}
	if t := m.explain(a, m.unit(a.unit())); t != "" {
		return errors.New(t)
	}
	return err
}

// takeDown stops hostapd and removes its interfaces.
func (m *Manager) takeDown(a *ap) error {
	a.disconnect()
	if err := m.stopUnit(a.unit()); err != nil {
		return err
	}
	return m.removeInterfaces(a.ifname)
}

// ---------------------------------------------------------------- hostapd's socket

// connect opens the control socket and asks for hostapd's events.
func (m *Manager) connect(a *ap) (*ctrl, error) {
	if c := a.link(); c != nil {
		select {
		case <-c.dead: // it was closed after a command without an answer
			a.disconnect()
		default:
			return c, nil
		}
	}
	dropStale(m.RunDir, a.ifname)
	c, err := dialCtrl(a.conf.dir+"/"+a.ifname, m.RunDir, a.ifname, func(text string) { m.event(a, text) })
	if err != nil {
		return nil, err
	}
	if err := c.do("ATTACH", m.Limits.Command); err != nil {
		c.close()
		return nil, err
	}
	// Remember who was heard probing, also strangers: the best sign that a radio hears. Only the times are used.
	_ = c.do("SET track_sta_max_num 32", m.Limits.Command)
	a.set(func() { a.ctl = c })
	return c, nil
}

func (m *Manager) ask(a *ap, cmd string) (string, error) {
	c, err := m.connect(a)
	if err != nil {
		return "", err
	}
	return c.ask(cmd, m.Limits.Command)
}

func (m *Manager) status(a *ap) (map[string]string, error) {
	text, err := m.ask(a, "STATUS")
	if err != nil {
		return nil, err
	}
	kv, _, _ := kvLines(text)
	return kv, nil
}

// event handles one of hostapd's events, in the reader's goroutine: it only takes notes.
func (m *Manager) event(a *ap, text string) {
	name, rest, _ := strings.Cut(text, " ")
	mac, _, _ := strings.Cut(rest, " ")
	mac = strings.ToLower(mac)
	now := m.now()
	switch name {
	case "AP-STA-CONNECTED":
		a.set(func() { a.ears.joined(now) })
		m.portsSoon(a)
	case "EAPOL-4WAY-HS-COMPLETED", "AP-STA-POSSIBLE-PSK-MISMATCH":
		a.set(func() { a.ears.joined(now) })
	case "AP-STA-POLL-OK":
		a.set(func() { a.ears.pollWorks = true; a.ears.joined(now) })
	case "AP-STA-DISCONNECTED":
		a.set(func() { a.ears.left(mac, now) })
	case "CTRL-EVENT-TERMINATING", "AP-DISABLED", "INTERFACE-DISABLED":
		a.lookNow.Store(true)
	}
}

// ---------------------------------------------------------------- looking after it

func (m *Manager) tick(a *ap) {
	if !a.keep {
		return
	}
	now := m.now()
	switch a.phase {
	case phUnmanaged, phEnabling:
		if up, err := m.advance(a); err != nil {
			m.failed(a, m.why(a, err))
		} else if up {
			m.save(a)
		}
	case phWaiting:
		if a.retryNow.Swap(false) || !now.Before(a.next) {
			m.again(a)
		}
	case phGone:
		phy, netdev := m.radioByMAC(a.mac)
		if a.mac == "" { // it was never seen: only its name is known
			phy, netdev = m.phyOf(a.r.Netdev), a.r.Netdev
		}
		if phy != "" && netdev != "" {
			m.Logf("the Wi-Fi adapter of %s is back", a.ifname)
			a.set(func() { a.gap = 0 })
			a.retry(now.Add(m.Limits.RetryFirst), "its adapter was plugged in: it is starting") // udev may still rename it
		}
	case phDriver:
		m.driverStep(a)
	case phUp:
		m.watch(a)
	}
}

// again starts the access point after a failure.
func (m *Manager) again(a *ap) {
	if a.un != nil { // segapd ended in the middle of loading the driver again
		m.driverBind(a)
		return
	}
	if err := m.begin(a, true); err != nil {
		m.failed(a, err)
	}
}

// failed cleans up after an access point that ended or didn't start, and plans the next try.
func (m *Manager) failed(a *ap, err error) {
	now := m.now()
	if down := m.takeDown(a); down != nil {
		m.Logf("%s: cleaning up: %v", a.ifname, down)
	}
	if errors.Is(err, errNoRadio) || a.mac != "" && m.missing(a) {
		m.Logf("%s: the Wi-Fi adapter (%s) is gone", a.ifname, a.r.Netdev)
		a.enter(phGone, "the Wi-Fi adapter ("+a.r.Netdev+") isn't plugged in", now)
		return
	}
	wait := a.gap
	if wait == 0 {
		wait = m.Limits.RetryFirst
	}
	gap := min(max(2*a.gap, m.Limits.RetryMin), m.Limits.RetryMax)
	a.set(func() { a.gap = gap })
	a.retry(now.Add(wait), err.Error())
	m.Logf("%s is down: %v; it is started again in %s", a.ifname, err, wait)
}

func (m *Manager) missing(a *ap) bool {
	phy, _ := m.radioByMAC(a.mac)
	return phy == ""
}

// watch looks at a running access point.
func (m *Manager) watch(a *ap) {
	now := m.now()
	if !m.devs()[a.ifname] {
		m.failed(a, errors.New("its network interface disappeared"))
		return
	}
	if a.gap != 0 && now.Sub(a.begun) >= m.Limits.RetryReset {
		a.set(func() { a.gap = 0 })
	}
	if !a.lookNow.Swap(false) && !a.sampled.IsZero() && now.Sub(a.sampled) < m.Limits.Sample {
		if a.portsDue.Swap(false) {
			m.fixPorts(a, true)
		}
		return
	}
	a.set(func() { a.sampled = now })
	a.portsDue.Store(false)
	m.fixPorts(a, true)

	kv, err := m.status(a)
	if errors.Is(err, errGone) {
		// Somebody may have restarted the unit (it follows nftables.service): then there is a new socket.
		if st := m.unit(a.unit()); st.down() {
			why := m.explain(a, st)
			if why == "" {
				why = "hostapd ended"
			}
			m.failed(a, errors.New(why))
			return
		}
		a.set(func() { a.psk = nil }) // the new one read the file as it is
		if m.join(a) {
			m.save(a)
			m.Logf("%s: hostapd was started again by something else", a.ifname)
			return
		}
	}
	if err != nil || kv["state"] != "ENABLED" {
		if a.unwell.IsZero() {
			a.set(func() { a.unwell = now })
		}
		if now.Sub(a.unwell) >= m.Limits.Hang {
			why := "hostapd doesn't answer"
			if err == nil {
				why = "hostapd took the access point down (" + kv["state"] + ")"
			}
			m.failed(a, errors.New(why))
		}
		return
	}
	a.set(func() { a.unwell = time.Time{} })
	m.listen(a)
}

// join connects to a hostapd that is already running and reports whether its access point is up.
func (m *Manager) join(a *ap) bool {
	c, err := m.readConf(a.ifname)
	if err != nil || !m.devs()[a.ifname] || m.find(a, false) != nil {
		return false
	}
	if phy := m.phyOf(a.ifname); phy != a.phy {
		return false // it runs on another radio than the plan's
	}
	a.disconnect()
	a.set(func() { a.conf = c })
	kv, err := m.status(a)
	if err != nil || kv["state"] != "ENABLED" {
		a.disconnect()
		return false
	}
	a.set(func() { a.ports = m.wantedPorts(a.ifname) })
	if a.psk == nil && c.pskFile != "" {
		psk, _ := m.readPSK(c.pskFile)
		a.set(func() { a.psk = psk })
	}
	a.reload = false
	return m.nowUp(a, kv) == nil
}

// ---------------------------------------------------------------- what a restarted segapd has to know

// saved is an access point's file in RunDir.
type saved struct {
	MAC string `json:"mac"`
	// Psk are the passwords hostapd was given: the difference to the file says whose devices to disconnect.
	Psk []pass `json:"psk,omitempty"`
	// Unbound is an adapter whose driver segapd is loading again: without it here, a segapd that ends at the wrong
	// moment would leave the adapter without a driver.
	Unbound  *usbInterface `json:"unbound,omitempty"`
	Restarts []int64       `json:"restarts,omitempty"` // for deafness: the limit per hour holds across restarts of segapd
}

func (m *Manager) stateFile(a *ap) string { return m.RunDir + "/ap-" + a.ifname + ".json" }

func (m *Manager) save(a *ap) {
	s := saved{MAC: a.mac, Psk: a.psk, Unbound: a.un}
	for _, t := range a.restarts {
		s.Restarts = append(s.Restarts, t.Unix())
	}
	data, _ := json.Marshal(s)
	if old, err := m.Sys.ReadFile(m.stateFile(a)); err == nil && string(old) == string(data) {
		return
	}
	if err := m.Sys.WriteFile(m.stateFile(a), data); err != nil {
		m.Logf("%s: can't save its state: %v", a.ifname, err)
	}
}

func (m *Manager) loadState(a *ap) {
	data, err := m.Sys.ReadFile(m.stateFile(a))
	var s saved
	if err != nil || json.Unmarshal(data, &s) != nil {
		return
	}
	now := m.now()
	a.set(func() {
		if a.mac == "" {
			a.mac = s.MAC
		}
		if a.psk == nil {
			a.psk = s.Psk
		}
		if a.un == nil && a.phase != phDriver {
			a.un = s.Unbound
		}
		if a.restarts == nil {
			for _, u := range s.Restarts {
				if t := time.Unix(u, 0); t.Before(now) {
					a.restarts = append(a.restarts, t)
				} else {
					a.restarts = append(a.restarts, now) // the clock was set back
				}
			}
		}
	})
}

func (m *Manager) dropState(a *ap) {
	if a.un != nil {
		m.save(a)
		return
	}
	_ = m.Sys.Remove(m.stateFile(a))
	dropStale(m.RunDir, a.ifname)
}

// ---------------------------------------------------------------- passwords

// ReloadPasswords makes ifname's hostapd read its password file again; devices whose password is gone or changed are
// disconnected, the others stay. A list with a mistake is refused before hostapd sees it. An access point that isn't up
// reads the file when it starts.
//
// Only passwords can change this way: a network that is new or gone, or a changed number, needs a Start.
func (m *Manager) ReloadPasswords(ifname string) error {
	a := m.get(ifname, false)
	if a == nil {
		return ErrNotRunning
	}
	a.take()
	defer a.op.Unlock()
	switch a.phase {
	case phOff:
		return ErrNotRunning
	case phUp:
		err := m.reloadPasswords(a)
		m.save(a)
		return err
	case phEnabling:
		a.reload = true // hostapd may have read the old file just now
	}
	return nil
}

func (m *Manager) reloadPasswords(a *ap) error {
	if a.conf.pskFile == "" {
		return errors.New("this access point has no password list: it has to be started again")
	}
	psk, err := m.readPSK(a.conf.pskFile)
	if err != nil {
		return err
	}
	gone := removed(a.psk, psk)
	c, err := m.connect(a)
	if err != nil {
		return err
	}
	before := map[string]station{}
	if len(gone) > 0 {
		list, err := walk(c, m.Limits)
		if err != nil && !errors.Is(err, errPartial) {
			return err
		}
		for _, s := range list {
			before[s.MAC] = s
		}
	}
	if err := c.do("RELOAD_WPA_PSK", m.Limits.Command); err != nil {
		return fmt.Errorf("hostapd can't read the new passwords: %w", err)
	}
	reloaded := m.now()
	a.set(func() { a.psk = psk })
	if len(gone) == 0 {
		return nil
	}
	return m.sendOff(a, c, gone, before, reloaded)
}

// sendOff disconnects the devices that came in with one of the passwords in gone. hostapd disconnects those whose
// password it no longer has at all; one that moved to another network it lets stay in the old one.
func (m *Manager) sendOff(a *ap, c *ctrl, gone []pass, before map[string]station, reloaded time.Time) error {
	begun, sent := m.now(), map[string]bool{}
	for {
		list, err := walk(c, m.Limits)
		if err != nil && !errors.Is(err, errPartial) {
			return err
		}
		age := int64(m.now().Sub(reloaded).Seconds()) // compared with hostapd's connected_time, whole seconds too
		var left []string
		for _, s := range list {
			if !s.known && !s.Authorized {
				continue // disconnected; hostapd keeps the entry for some seconds
			}
			b, was := before[s.MAC]
			switch {
			case sent[s.MAC]:
				continue // what is there now is a new visit
			case !s.Authorized:
				// Its network isn't known yet. If it was joining before, perhaps with the old password, it has to try again.
				if !was || b.Authorized {
					continue
				}
			case !affected(s, gone):
				continue
			case was && b.ConnectedSec >= 0 && s.ConnectedSec >= 0 && s.ConnectedSec < b.ConnectedSec+age-1:
				continue // it came back meanwhile, with the new password
			case !was && s.ConnectedSec >= 0 && s.ConnectedSec < age:
				continue // it joined after the reload
			}
			left = append(left, s.MAC)
		}
		if len(left) == 0 && err == nil {
			return nil
		}
		if m.now().Sub(begun) >= m.Limits.Kick {
			return fmt.Errorf("%d devices with an old password couldn't be disconnected", max(len(left), 1))
		}
		for _, mac := range left {
			a.set(func() { a.ears.sentOff(mac) })
			switch err := c.do("DEAUTHENTICATE "+mac, m.Limits.Command); {
			case err == nil:
				sent[mac] = true
			case !errors.Is(err, errRefused):
				return err
			}
		}
		m.sleep(m.Limits.Poll)
	}
}

// ---------------------------------------------------------------- the hour's restarts

// mayRestart reports whether another restart for deafness is allowed now, else when.
func (m *Manager) mayRestart(a *ap, now time.Time) (bool, time.Time) {
	a.restarts = slices.DeleteFunc(a.restarts, func(t time.Time) bool { return now.Sub(t) >= time.Hour })
	if len(a.restarts) < m.Limits.PerHour {
		return true, time.Time{}
	}
	return false, a.restarts[len(a.restarts)-m.Limits.PerHour].Add(time.Hour)
}
