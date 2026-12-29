package usb

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// Operations on a board over its console (HotspotController's rc32Op): one per board at a time, shown as busy
// meanwhile; after the board confirms ("OK saved, rebooting") the operation is tracked until the link is back
// (the board restarts about 1.5 s later), at most 60 s. A failure is kept for the UIs.

type op struct {
	Message   string
	Busy      bool
	Confirmed time.Time
	SeenDown  bool
	Err       string
	At        time.Time
}

type probe struct {
	product  string
	tries    int
	inFlight bool
	status   *BoardStatus
	raw      json.RawMessage
	err      string
}

type pendingLink struct {
	link *config.UsbLink
	at   time.Time
}

// PendingGrace is how long a link promised by EnableNetworking waits for its board's USB networking.
const PendingGrace = 2 * time.Minute

// talkFunc is one console exchange; json: the answer is a JSON line (else an OK/ERR line).
type talkFunc func(line string, json bool) (Reply, error)

func (m *Manager) consoleLock(serial string) *sync.Mutex {
	m.mu.Lock()
	defer m.mu.Unlock()
	lk := m.consoles[serial]
	if lk == nil {
		lk = &sync.Mutex{}
		m.consoles[serial] = lk
	}
	return lk
}

// withConsole runs f holding the board's console: one conversation at a time per board (a second reader would
// steal the first one's answer).
func (m *Manager) withConsole(serial string, f func(talk talkFunc) error) error {
	lk := m.consoleLock(serial)
	lk.Lock()
	defer lk.Unlock()
	talk := func(line string, wantJSON bool) (Reply, error) {
		m.mu.Lock()
		tty := ""
		if b := m.scan.Board(serial); b != nil {
			tty = b.Tty
		}
		m.mu.Unlock()
		if tty == "" {
			return Reply{}, errors.New("SegAP can't find the board's USB console - is it plugged in?")
		}
		done := doneResult
		if wantJSON {
			done = doneJSON
		}
		out, err := m.Console.Talk(tty, line, ConsoleWait, done)
		if err != nil {
			return Reply{}, fmt.Errorf("the board's USB console: %v", err)
		}
		return ParseReply(out), nil
	}
	return f(talk)
}

// readStatus asks the board's console for its status.
func readStatus(talk talkFunc) (*BoardStatus, json.RawMessage, error) {
	r, err := talk("status", true)
	if err != nil {
		return nil, nil, err
	}
	st := ParseBoardStatus(r.JSON)
	if st == nil {
		return nil, nil, errors.New("the board on USB didn't answer like a HaLowRouter board")
	}
	return st, r.JSON, nil
}

// confirmed: the board confirmed a "config set". A lone "ERR unknown command" answers the leading newline.
func confirmed(out Reply) error {
	if out.OK() {
		return nil
	}
	errs := 0
	for _, line := range strings.Split(out.Raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "ERR" || strings.HasPrefix(line, "ERR ") {
			errs++
		}
	}
	if msg, ok := out.Err(); ok && (errs >= 2 || !strings.HasPrefix(msg, "unknown command")) {
		if msg == "" {
			msg = "no reason given"
		}
		return errors.New("the board refused: " + msg)
	}
	return errors.New("the board didn't confirm the change (no answer on its USB console)")
}

// talkSet sends a "config set" and checks the confirmation.
func (m *Manager) talkSet(serial, line string) error {
	var res error
	err := m.withConsole(serial, func(talk talkFunc) error {
		res = m.set(talk, line)
		return nil
	})
	if err != nil {
		return err
	}
	return res
}

// set is one "config set" over an open console.
func (m *Manager) set(talk talkFunc, line string) error {
	r, err := talk(line, false)
	if err != nil {
		return err
	}
	return confirmed(r)
}

func hasWanAdmin(cfgJSON json.RawMessage) bool {
	var o struct {
		Usb map[string]json.RawMessage `json:"usb"`
	}
	if json.Unmarshal(cfgJSON, &o) != nil || o.Usb == nil {
		return false
	}
	_, ok := o.Usb["wan_admin"]
	return ok
}

// pushMode tells the board of l to use l's direction (and, for the uplink mode, l's addressing). known: its status
// if just read.
func (m *Manager) pushMode(l *config.UsbLink, known *BoardStatus, talk talkFunc) error {
	st := known
	if st == nil {
		var err error
		if st, _, err = readStatus(talk); err != nil {
			return err
		}
	}
	if st.Paused() {
		return errors.New("the board is in flashing/safe mode - unplug it and plug it in again, then try again")
	}
	sendWanAdmin := false
	if l.IsPhoneRouter() {
		if !st.SupportsUplinkMode() {
			return errors.New("this board's firmware has no USB uplink mode - update it first")
		}
		// Admin from the router over the uplink: on, unless the board already has a setting (the user's choice).
		r, err := talk("config", true)
		if err != nil {
			return err
		}
		sendWanAdmin = !hasWanAdmin(r.JSON)
	}
	return m.set(talk, ModeCommand(l.Mode, l.PeerIP, l.Netmask(), l.Gateway, l.DNS1, l.DNS2, sendWanAdmin))
}

// errOpDone ends an operation that changed nothing the board restarts for: it isn't tracked any further.
var errOpDone = errors.New("done without a restart")

// beginOp marks key (a link id, or a serial) busy with msg; an error if it is busy already.
func (m *Manager) beginOp(key, msg string) (*op, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if o := m.ops[key]; o != nil && o.Busy {
		return nil, fmt.Errorf("wait until the board has finished: %s", strings.ToLower(strings.TrimSuffix(strings.SplitN(o.Message, "...", 2)[0], ".")))
	}
	o := &op{Message: msg, Busy: true, At: m.Now()}
	m.ops[key] = o
	m.Logf("usb %s: %s", key, msg)
	return o, nil
}

// endOp records how operation o of key ended: confirmed (tracked until the board is back), failed (kept for the
// UIs), or errOpDone (forgotten).
func (m *Manager) endOp(key string, o *op, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ops[key] != o {
		return
	}
	switch {
	case errors.Is(err, errOpDone):
		delete(m.ops, key)
	case err != nil:
		o.Busy, o.Err, o.At = false, err.Error(), m.Now()
		m.Logf("usb %s: %v", key, err)
	default:
		o.Confirmed = m.Now()
	}
}

// startOp runs fn in the background as the operation of key (a link id, or a serial).
func (m *Manager) startOp(key, msg string, fn func() error) error {
	o, err := m.beginOp(key, msg)
	if err != nil {
		return err
	}
	m.Go(func() { m.endOp(key, o, fn()) })
	return nil
}

// runOp is startOp in the caller's goroutine: it returns fn's error (errOpDone as nil).
func (m *Manager) runOp(key, msg string, fn func() error) error {
	o, err := m.beginOp(key, msg)
	if err != nil {
		return &PairError{Code: "busy", Message: err.Error()}
	}
	err = fn()
	m.endOp(key, o, err)
	if errors.Is(err, errOpDone) {
		return nil
	}
	return err
}

// trackOps ends the operations whose board is back: the link is up with an address again after the board
// restarted, or 60 s passed (20 s for a change the board applied without restarting). Errors are kept 10 min.
func (m *Manager) trackOps(now time.Time) {
	for key, o := range m.ops {
		if !o.Busy {
			if now.Sub(o.At) > 10*time.Minute {
				delete(m.ops, key)
			}
			continue
		}
		if o.Confirmed.IsZero() {
			continue
		}
		var down, ready bool
		if l := m.cfg.UsbLink(key); l != nil {
			rt := m.links[key]
			down = rt == nil || !rt.info.Up()
			ready = pollable(rt)
		} else {
			b := m.scan.Board(key)
			ready = b != nil && b.Networking()
			down = !ready
		}
		if down {
			o.SeenDown = true
		}
		if now.Sub(o.Confirmed) > 60*time.Second || (ready && (o.SeenDown || now.Sub(o.Confirmed) > 20*time.Second)) {
			delete(m.ops, key)
		}
	}
}

// Direction switches link target.ID to target.Mode: the board is told first, and the link is saved (OnLinkMode)
// only after it confirms.
func (m *Manager) Direction(target *config.UsbLink) error {
	msg := "Switching the board to LAN mode... (about 15 s)"
	if target.IsPhoneRouter() {
		msg = "Switching the board to uplink mode... (about 15 s)"
	}
	return m.startOp(target.ID, msg, func() error {
		err := m.withConsole(target.Serial, func(talk talkFunc) error { return m.pushMode(target, nil, talk) })
		if err != nil {
			return err
		}
		if m.OnLinkMode != nil {
			return m.OnLinkMode(target.ID, target.Mode)
		}
		return nil
	})
}

// SetUp writes link l's direction into its board again without changing the link ("set up the board"; after a
// router-is-the-router link's addressing changed).
func (m *Manager) SetUp(l *config.UsbLink) error {
	msg := "Switching the board to LAN mode... (about 15 s)"
	if l.IsPhoneRouter() {
		msg = "Setting up the board... (about 15 s)"
	}
	return m.startOp(l.ID, msg, func() error {
		return m.withConsole(l.Serial, func(talk talkFunc) error { return m.pushMode(l, nil, talk) })
	})
}

// EnableNetworking turns USB networking on for a board without it (USB id 1001) in the direction of existing (its
// link) or of suggested, and adds suggested once the board is back with USB networking (within 2 minutes).
func (m *Manager) EnableNetworking(serial string, existing, suggested *config.UsbLink) error {
	key := serial
	if existing != nil {
		key = existing.ID
	}
	return m.startOp(key, "Turning on the board's USB networking... (about 15 s)", func() error {
		var link *config.UsbLink
		err := m.withConsole(serial, func(talk talkFunc) error {
			st, _, err := readStatus(talk)
			if err != nil {
				return err
			}
			link = existing
			if link == nil {
				link = suggested.Clone()
				if strings.TrimSpace(st.Hostname) != "" && (link.Name == "" || link.Name == link.ID) {
					link.Name = st.Hostname
				}
			}
			return m.pushMode(link, st, talk)
		})
		if err != nil || existing != nil {
			return err
		}
		m.mu.Lock()
		m.pending[serial] = pendingLink{link: link, at: m.Now()}
		m.mu.Unlock()
		return nil
	})
}

// pendingReady: the promised links whose board now has USB networking (the controller adds them).
func (m *Manager) pendingReady(now time.Time) []*config.UsbLink {
	var out []*config.UsbLink
	for serial, p := range m.pending {
		if now.Sub(p.at) > PendingGrace {
			delete(m.pending, serial)
			continue
		}
		if b := m.scan.Board(serial); b == nil || !b.Networking() {
			continue
		}
		delete(m.pending, serial)
		out = append(out, p.link)
	}
	return out
}

// ResetPassword sets the board's admin password over its console (no login needed there), then keeps it as
// SegAP's login.
func (m *Manager) ResetPassword(serial, key, pass string) error {
	if p := AdminPassProblem(pass); p != "" {
		return errors.New(p)
	}
	return m.startOp(key, "Setting the board's password... (it restarts, about 15 s)", func() error {
		if err := m.talkSet(serial, PasswordCommand(pass)); err != nil {
			return err
		}
		return m.Logins.Set(serial, m.Logins.Get(serial).User, pass)
	})
}

// MoveSubnet moves a board's USB LAN to 192.168.k.0/24.
func (m *Manager) MoveSubnet(l *config.UsbLink, k int) error {
	return m.startOp(l.ID, fmt.Sprintf("Moving the board to 192.168.%d.0/24... (about 15 s)", k), func() error {
		return m.talkSet(l.Serial, MoveSubnetCommand(k))
	})
}

// FreeOctet is a free 192.168.K.0/24 for a board's USB LAN, K in 170..249 like the board's own choice (never
// 178, which HaLowRouter skips too): one that overlaps no network, link subnet or network behind a board, no
// address on a link now, and none of the router's networks. id's current subnet is avoided too.
func (m *Manager) FreeOctet(id string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cfg == nil {
		return 0, errors.New("SegAP is not running")
	}
	var taken []netEntry
	add := func(cidr string) {
		if ip, p, ok := config.ParseCIDR(cidr); ok {
			taken = append(taken, netEntry{ip: ip, prefix: p})
		}
	}
	for _, g := range m.cfg.Groups {
		add(g.CIDR())
	}
	for _, l := range m.cfg.UsbLinks {
		add(l.CIDR())
		for _, r := range l.RemoteSubnets {
			add(r)
		}
	}
	for _, rt := range m.links {
		if rt.info.IP != "" && rt.info.Prefix > 0 {
			add(fmt.Sprintf("%s/%d", rt.info.IP, rt.info.Prefix))
		}
	}
	taken = append(taken, m.liveNets()...)
	for k := 170; k <= 249; k++ {
		if k == 178 {
			continue
		}
		base, _ := config.ParseIPv4(fmt.Sprintf("192.168.%d.0", k))
		free := true
		for _, t := range taken {
			if config.Overlaps(base, 24, t.ip, t.prefix) {
				free = false
				break
			}
		}
		if free {
			return k, nil
		}
	}
	return 0, errors.New("no free subnet in 192.168.170-249.x")
}

// probeBoards asks each new board without a link (and each without USB networking) for its status over its
// console, once per plug-in (once more if it didn't answer): the UIs name it and offer what fits.
func (m *Manager) probeBoards() {
	present := map[string]bool{}
	for _, b := range m.scan.Boards {
		present[b.Serial] = true
		if (m.cfg.UsbLinkBySerial(b.Serial) != nil && b.Networking()) || b.Tty == "" || b.Foreign {
			continue
		}
		p := m.probes[b.Serial]
		if p != nil && p.product != b.Product {
			p = nil // restarted in another mode: ask again
		}
		if p == nil {
			p = &probe{product: b.Product}
			m.probes[b.Serial] = p
		}
		if p.inFlight || p.status != nil || p.tries >= 2 {
			continue
		}
		if o := m.ops[b.Serial]; o != nil && o.Busy {
			continue
		}
		p.inFlight = true
		p.tries++
		serial := b.Serial
		m.Go(func() {
			var st *BoardStatus
			var raw json.RawMessage
			err := m.withConsole(serial, func(talk talkFunc) error {
				var err error
				st, raw, err = readStatus(talk)
				return err
			})
			m.mu.Lock()
			defer m.mu.Unlock()
			if m.probes[serial] != p {
				return
			}
			p.inFlight = false
			if err != nil {
				p.err = err.Error()
				return
			}
			p.status, p.raw, p.err = st, raw, ""
		})
	}
	for serial := range m.probes {
		if !present[serial] {
			delete(m.probes, serial)
		}
	}
}

// ConsoleResult is one console exchange as the CLI shows it.
type ConsoleResult struct {
	Result string          `json:"result,omitempty"` // the last OK/ERR line
	JSON   json.RawMessage `json:"json,omitempty"`   // the last JSON line
	Raw    string          `json:"raw"`              // everything the board printed
}

// ConsoleLine sends one line to a board's console (the root-only `segapd ctl usb_console`, for tests and
// support: it needs no login, so it is not in the ubus object). One conversation at a time per board.
func (m *Manager) ConsoleLine(serial, line string) (*ConsoleResult, error) {
	s := config.NormalizeSerial(serial)
	if s == "" {
		return nil, fmt.Errorf("'%s' is not a board serial number", serial)
	}
	if strings.ContainsAny(line, "\r\n") || strings.TrimSpace(line) == "" {
		return nil, errors.New("one line, not empty")
	}
	m.mu.Lock()
	if len(m.scan.Boards) == 0 {
		m.scan = m.scanUSB()
	}
	m.mu.Unlock()
	var res *ConsoleResult
	err := m.withConsole(s, func(talk talkFunc) error {
		want := strings.HasPrefix(line, "status") || line == "config" || strings.HasPrefix(line, "clients") || strings.HasPrefix(line, "config get")
		r, err := talk(line, want)
		if err != nil {
			return err
		}
		res = &ConsoleResult{Result: r.Result, JSON: r.JSON, Raw: r.Raw}
		return nil
	})
	return res, err
}
