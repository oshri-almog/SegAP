// Package wifi runs SegAP's access points on a plain Linux: hostapd in a systemd unit per band, its control socket, the
// ports it makes and the devices on it.
//
// The Manager keeps what it started running: Tick, called once a second, starts hostapd again when it ends, follows an
// adapter that is plugged in again, and cures one that went deaf. Nothing it does in Tick waits for long: a start that
// takes 10 seconds is spread over many ticks.
package wifi

import (
	"errors"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

var (
	// ErrCanceled: a Stop, another Start or Close ended the wait.
	ErrCanceled = errors.New("canceled")
	// ErrNotRunning: there is no such access point, or it isn't up at the moment.
	ErrNotRunning = errors.New("the access point isn't running")
)

// Manager runs the access points. Its methods may be called from several goroutines.
type Manager struct {
	Sys  system.System
	Logf func(format string, a ...any)

	Limits    Limits
	PortsFile string // the engine's port map (apply.Paths.PortsFile): ports, bridges, hairpin, isolation
	RunDir    string // segapd's own ends of the control sockets, and what a restarted segapd has to know
	CtrlDir   string // where hostapd's sockets are, if not where its config says (tests)
	// Now and Sleep are the clock (tests).
	Now   func() time.Time
	Sleep func(time.Duration)

	// tap opens a view of the ARP and DHCP frames on ports, and says which networks they are in (trial.go; nil: there is none).
	tap func(ports []render.Port) (tap, map[string]side, error)

	mu     sync.Mutex
	aps    map[string]*ap
	visits map[string]*visit // by MAC (roam.go)
	swept  time.Time
	nft    sync.Mutex  // the table in egress.go: one reads and changes it at a time
	early  atomic.Bool // this kernel takes the chains of ports that aren't there, and keeps them
	closed chan struct{}
	once   sync.Once
}

// New makes a Manager.
func New(s system.System, logf func(string, ...any)) *Manager {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	m := &Manager{Sys: s, Logf: logf, Limits: DefaultLimits(), PortsFile: platform.RunDir + "/ports.json", RunDir: platform.RunDir,
		Now: time.Now, aps: map[string]*ap{}, visits: map[string]*visit{}, closed: make(chan struct{})}
	if platform.Live(s) {
		m.tap = openTap
	}
	return m
}

func (m *Manager) now() time.Time { return m.Now() }

func (m *Manager) sleep(d time.Duration) {
	if m.Sleep != nil {
		m.Sleep(d)
		return
	}
	time.Sleep(d)
}

// get is the access point ifname; make says whether to make one that isn't known yet.
func (m *Manager) get(ifname string, make bool) *ap {
	m.mu.Lock()
	defer m.mu.Unlock()
	a := m.aps[ifname]
	if a == nil && make {
		a = &ap{ifname: ifname}
		a.ears.l = &m.Limits
		m.aps[ifname] = a
	}
	return a
}

func (m *Manager) list() []*ap {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []*ap
	for _, a := range m.aps {
		out = append(out, a)
	}
	slices.SortFunc(out, func(a, b *ap) int { return strings.Compare(a.ifname, b.ifname) })
	return out
}

// take gets the access point for one operation. A Start that is still waiting ends at once for it.
func (a *ap) take() {
	a.wanted.Add(1)
	a.op.Lock()
	a.wanted.Add(-1)
}

// Start starts r's access point, or starts it again; it returns once hostapd says that it is up. A failure leaves
// nothing of it behind and says why; the access point is then not started again by itself (Adopt asks for that).
//
// The bridges, r's files (Plan.Os.Files) and the port map have to be in place. The radio is the one with r.MAC, whatever
// it is called now.
func (m *Manager) Start(r render.OsRadio) error {
	a := m.get(r.Ifname, true)
	a.take()
	defer a.op.Unlock()
	m.suspected(a)
	a.set(func() { a.r, a.gap, a.keep, a.rec, a.useless, a.note = r, 0, false, recovery{}, false, "" })
	a.enter(phOff, "it is starting", m.now())
	m.loadState(a)
	a.duds, a.dudAt, a.knew = 0, time.Time{}, regulars{} // somebody asked for this start
	err := m.bindBack(a)
	if err == nil {
		err = m.begin(a, false)
	}
	for err == nil {
		var up bool
		if up, err = m.advance(a); up && err == nil {
			a.set(func() { a.keep = true })
			m.save(a)
			return nil
		}
		if err == nil {
			err = m.pause(a)
		}
	}
	if !errors.Is(err, ErrCanceled) {
		err = m.why(a, err)
	}
	if down := m.takeDown(a); down != nil {
		m.Logf("%s: cleaning up: %v", a.ifname, down)
	}
	a.enter(phOff, err.Error(), m.now())
	m.dropState(a)
	return err
}

// pause waits a moment; it fails when somebody else wants the access point or the Manager is closed.
func (m *Manager) pause(a *ap) error {
	select {
	case <-m.closed:
		return ErrCanceled
	default:
	}
	if a.wanted.Load() > 0 {
		return ErrCanceled
	}
	m.sleep(m.Limits.Poll)
	return nil
}

// Adopt takes charge of an access point that should be running: after a restart of segapd, whose hostapd went on, or
// after a Start that failed and should be tried again. One that runs is left alone (true); any other is started by the
// next Ticks.
func (m *Manager) Adopt(r render.OsRadio) bool {
	a := m.get(r.Ifname, true)
	a.take()
	defer a.op.Unlock()
	if a.phase == phUp && a.r == r {
		return true
	}
	m.loadState(a)
	a.set(func() { a.r, a.keep = r, true })
	known := a.psk != nil
	if a.un == nil && m.join(a) {
		m.Logf("%s runs already", a.ifname)
		// The password file may have changed just before the old segapd ended, or it isn't known what hostapd has.
		if now, err := m.readPSK(a.conf.pskFile); err == nil && (!known || !slices.Equal(now, a.psk)) {
			if err := m.reloadPasswords(a); err != nil {
				m.Logf("%s: %v", a.ifname, err)
			}
		}
		// Nor is it known which block list it has.
		if a.conf.denyFile != "" {
			if err := m.reloadBlocked(a); err != nil {
				m.Logf("%s: %v", a.ifname, err)
			}
		}
		m.save(a)
		return true
	}
	a.retry(m.now(), "it isn't running")
	m.save(a)
	return false
}

// SetTxPower changes the limit of the transmit power (dBm; 0: none) of a running access point. One that isn't up gets it
// when it starts.
func (m *Manager) SetTxPower(ifname string, dBm int) error {
	a := m.get(ifname, false)
	if a == nil {
		return ErrNotRunning
	}
	a.op.Lock()
	defer a.op.Unlock()
	a.set(func() { a.r.TxPower = dBm })
	if a.phase != phUp {
		return nil
	}
	return m.applyTxPower(a)
}

// Stop takes the access point ifname down; one that isn't there is no error. It works from what the device holds, also
// in another process than the one that started it.
func (m *Manager) Stop(ifname string) error {
	a := m.get(ifname, true)
	a.take()
	defer a.op.Unlock()
	m.loadState(a)
	m.suspected(a)
	err := errors.Join(m.takeDown(a), m.bindBack(a))
	a.enter(phOff, "", m.now())
	a.set(func() { a.keep = false })
	if err == nil {
		m.dropState(a)
	}
	return err
}

// Silence takes every access point off the air at once, without hostapd's end: stopping that is the root helper's and systemd's
// work, and can take long when one of them hangs. Stop or StopAll comes next.
func (m *Manager) Silence() {
	for n := range m.devs() {
		if strings.HasPrefix(n, "segap-") && !strings.Contains(n, "-v") {
			if err := m.Sys.Exec("ip", "link", "set", "dev", n, "down"); err != nil {
				m.Logf("%s can't be switched off: %v", n, err)
			}
		}
	}
}

// StopAll stops every access point there is, or was.
func (m *Manager) StopAll() error {
	names := map[string]bool{"segap-2g": true, "segap-5g": true}
	for n := range m.devs() {
		if strings.HasPrefix(n, "segap-") && !strings.Contains(n, "-v") {
			names[n] = true
		}
	}
	for _, a := range m.list() {
		names[a.ifname] = true
	}
	var list []string
	for n := range names {
		list = append(list, n)
	}
	slices.Sort(list)
	var errs []error
	for _, n := range list {
		errs = append(errs, m.Stop(n))
	}
	return errors.Join(errs...)
}

// Close ends every wait and leaves the access points as they are: segapd ends, or starts again.
func (m *Manager) Close() {
	m.once.Do(func() { close(m.closed) })
	for _, a := range m.list() {
		a.disconnect()
	}
}

// Tick looks after the access points: call it once a second while SegAP runs, not during an apply. It returns quickly
// except when it has to stop a hostapd that doesn't want to (10 s at most, with commands all the time).
func (m *Manager) Tick() {
	for _, a := range m.list() {
		if !a.op.TryLock() {
			continue
		}
		m.tick(a)
		a.op.Unlock()
	}
}

// Retry makes an access point that waits for its next try start at the next Tick: what kept it down is gone (the
// firewall's tables are back, the country is set).
func (m *Manager) Retry(ifname string) {
	if a := m.get(ifname, false); a != nil {
		a.mu.Lock()
		defer a.mu.Unlock()
		if a.phase == phWaiting {
			a.retryNow.Store(true)
		}
	}
}

// State is an access point as the status shows it.
type State struct {
	Ifname, Band, Netdev string
	Up                   bool
	Channel              int
	Reason               string    // why it isn't up; "" while it is, or was stopped
	Note                 string    // the last cure of a deaf radio, and anything else worth knowing while it is up
	NextTry              time.Time // when it is started again (zero: not planned)
	Off                  bool      // it isn't wanted: never started, stopped, or its Start failed
	Loading              bool      // its adapter's driver is being loaded again: the radio is gone for some seconds
}

// State is the state of ifname (zero: not known).
func (m *Manager) State(ifname string) State {
	a := m.get(ifname, false)
	if a == nil {
		return State{}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	st := State{Ifname: a.ifname, Band: a.r.Band, Netdev: a.r.Netdev, Up: a.phase == phUp, Channel: a.channel, Reason: a.reason, Note: a.note, Off: a.phase == phOff, Loading: a.phase == phDriver}
	if a.phase == phWaiting {
		st.NextTry = a.next
	}
	return st
}

// Stations are the devices on ifname, also those that are still joining (not Authorized).
func (m *Manager) Stations(ifname string) ([]status.HostapdClient, error) {
	a := m.get(ifname, false)
	if a == nil {
		return nil, ErrNotRunning
	}
	c := a.link()
	if c == nil {
		return nil, ErrNotRunning
	}
	list, err := walk(c, m.Limits)
	if err != nil && !errors.Is(err, errPartial) {
		return nil, err
	}
	out := make([]status.HostapdClient, 0, len(list))
	for _, s := range list {
		if s.known || s.Authorized {
			out = append(out, s.HostapdClient)
		}
	}
	return out, nil
}
