package wifi

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"maps"
	"net"
	"net/netip"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

// A radio can start badly: devices connect, the password is checked, and then nothing they send or nothing sent to them
// arrives, or both, until the access point is started again (the RTL8192CU, about every third start; PI-DESIGN.md 17.8).
// hostapd shows such a device as connected, and the driver's word that a frame was acknowledged is worth nothing: rtlwifi
// says so of every frame that went out over USB, received or not. So neither the "inactive" time nor an answer to hostapd's
// poll proves anything.
//
// What does is a question that only the device can answer. After each start the access point is on trial: segapd asks
// the devices for their address by ARP, and watches their DHCP. The trial ends for good with the first device that still
// answers some time after it joined. From then on nothing is asked or watched, and whatever single devices do or don't do
// is no reason to start anything again.
//
// Until then nobody is known to have a working connection, so another start costs little. It needs one of:
//
//   - a device asks for an address again and again, and SegAP's answers don't reach it;
//   - a device has an address and is heard, but answers no question;
//   - nothing at all is heard of a device, neither an answer nor any other frame, since it joined or soon after.
//
// The last one says little: a sensor that joins, sends its value and switches its radio off without a goodbye looks the same, and hostapd
// goes on listing it for minutes. So it counts with a driver known to start badly. With any other it takes two devices that never
// answered at all: an adapter that tells the truth about acknowledgements has the cure of a deaf radio (hearing.go).
//
// Who doesn't count: a device with a weak signal, one that was there before the trial, one without the right password (it
// isn't authorized), one that has joined SegAP's other access point since. While any device answers, nothing is done.

// tap sees the ARP and DHCP frames on the access point's ports, and sends some.
type tap interface {
	next() (f tapFrame, ok bool) // never waits
	sides() (map[string]side, error)
	send(port string, frame []byte) error
	close()
}

type tapFrame struct {
	port string
	out  bool // to a device
	data []byte
}

// side is the device's own end of a network.
type side struct {
	mac [6]byte
	net netip.Prefix // the gateway's address with the subnet
}

// witness is a device on an access point that is on trial.
type witness struct {
	there  bool // connected now
	since  time.Time
	old    bool // it was connected before the trial began
	port   string
	ip     netip.Addr
	sure   time.Time // it had ip then: it said so by ARP, or got it from SegAP's DHCP server
	alien  bool      // it uses an address that isn't of the network
	signal int       // 0: not known
	bytes  int64     // received from it
	heard  time.Time
	seen   time.Time     // the last sample it was in
	silent time.Duration // how long nothing was heard of it in earlier visits, one after the other

	asked             int // questions since the last answer
	firstAsk, lastAsk time.Time
	answered          time.Time
	came              time.Time   // the last joining (lost.go)
	exact             bool        // it is from an event
	went              time.Time   // the end of that visit, if hostapd noticed it
	dumb              bool        // SegAP's last question before that had no answer
	missed            bool        // its goodbye said that it didn't hear the access point any more
	again             time.Time   // it joined then, and not for the first time
	sign              time.Time   // the last time something is known to have come from it
	before            time.Time   // the same, without what came since the last tick
	lost              []time.Time // visits that it didn't end itself, by the joining after them
	torn              bool        // the visit before this one was short and ended without a proper goodbye
	named             bool        // the log has it

	given               int // DHCP answers sent to it that it didn't act on
	firstGive, lastGive time.Time
	offered             time.Time
}

type trial struct {
	on    bool
	weak  bool // the adapter's driver is known to start badly
	begun time.Time
	tap   tap
	sides map[string]side
	sided time.Time // sides were looked at
	who   map[string]*witness
	said  bool   // the note says that the next start has to wait
	bad   string // openTap's last error
	told  string // the device that the status says something about, and what (lost.go)
	note  string
	doors map[string]*door // who waits for the end of the password exchange (shut.go)
	shut  time.Time        // it was looked at
	knew  map[string]bool  // ap.knew.macs
	// entered: a device has got in since the access point came up. (who forgets the ones that are away for long.)
	entered bool
}

// tryNew puts an access point that has just come up on trial.
func (m *Manager) tryNew(a *ap) {
	m.tryEnd(a)
	if m.tap == nil {
		return
	}
	a.try = trial{on: true, begun: m.now(), who: map[string]*witness{}}
	a.trying.Store(true)
}

func (m *Manager) tryEnd(a *ap) {
	a.trying.Store(false)
	m.tell(a, "", false)
	a.set(func() { a.marks = nil })
	if a.try.tap != nil {
		a.try.tap.close()
	}
	a.try = trial{}
}

// tryStep goes on with the trial, once a second; it reports whether the access point was started again.
func (m *Manager) tryStep(a *ap, now time.Time) bool {
	t := &a.try
	if !t.on {
		return false
	}
	u, usb := m.usbOf(a.phy)
	t.weak, t.knew = usb && platform.StartsBadly(u.Driver), a.knew.macs
	if t.tap == nil {
		var err error
		if t.tap, t.sides, err = m.tap(a.ports); err != nil {
			t.tap = nil
			if err.Error() != t.bad {
				t.bad = err.Error()
				m.Logf("%s: it can't be watched whether its devices get their data: %v", a.ifname, err)
			}
			return false
		}
		t.sided = now
	}
	if now.Sub(t.sided) >= m.Limits.Sample {
		// A network can get another subnet while its access point goes on. What was asked and answered in the old one says nothing.
		if s, err := t.tap.sides(); err == nil && !maps.Equal(s, t.sides) {
			t.sides, t.who = s, map[string]*witness{}
		}
		t.sided = now
	}
	for i := 0; i < 1000; i++ {
		f, ok := t.tap.next()
		if !ok {
			break
		}
		t.frame(f, now)
	}
	var marks []mark
	a.set(func() { marks, a.marks = a.marks, nil })
	t.visits(&m.Limits, marks)
	if t.proven(&m.Limits, now) {
		if a.duds > 0 {
			m.Logf("%s: its devices get their data now", a.ifname)
			a.duds, a.dudAt, a.knew = 0, time.Time{}, regulars{}
			a.set(func() { a.note = "" })
			m.save(a)
		}
		m.tryEnd(a)
		return false
	}
	t.ask(&m.Limits, now)
	how, why := noData, t.verdict(&m.Limits, now, t.weak)
	mac, times := t.loser(&m.Limits, now, func(mac string) bool { return m.roamed(mac, now.Add(-m.Limits.TryLostIn)) })
	if why == "" && t.weak && mac != "" {
		how, why = losesIt, fmt.Sprintf("%s lost it %d times, each time seconds after it had joined, and came back soon", mac, times)
	}
	if why == "" {
		if why = m.shutOut(a, now); why != "" {
			how = getsNotIn
		}
	}
	if why == "" && t.said && !now.Before(a.dudAt.Add(m.dudPause(a.duds))) {
		t.said = false // the devices left
		a.set(func() { a.note = "" })
	}
	if a.rec.step != 0 { // the cure of a deaf radio is going on: one at a time
		return false
	}
	if why == "" {
		if !t.said && !a.limited {
			m.tell(a, mac, usb)
		}
		return false
	}
	return m.tryAgain(a, now, why, how, u, usb)
}

// badly is how a start went badly, as the status says it: while that goes on (%s is the band), and afterwards.
type badly struct{ present, past string }

var (
	noData    = badly{"Devices connect to SegAP's %sWi-Fi, but get no data", "devices connected, but got no data"}
	losesIt   = badly{"Devices connect to SegAP's %sWi-Fi, but lose it again within seconds", "devices connected, but lost it again within seconds"}        // lost.go
	getsNotIn = badly{"Devices that were connected to SegAP's %sWi-Fi can't connect any more", "devices that had been connected couldn't connect any more"} // shut.go
)

// tryAgain starts an access point again that started badly, if it doesn't have to wait.
func (m *Manager) tryAgain(a *ap, now time.Time, why string, bad badly, u usbInterface, usb bool) bool {
	if next := a.dudAt.Add(m.dudPause(a.duds)); a.duds > 0 && now.Before(next) {
		if !a.try.said {
			a.try.said = true
			note := fmt.Sprintf(bad.present+". Starting it again (%d times) didn't help. SegAP tries it again at %s", band(a), a.duds, next.Format("15:04"))
			if usb {
				note += ". Another USB Wi-Fi adapter may be better"
			}
			a.set(func() { a.note = note })
			m.Logf("%s: %s (%s)", a.ifname, note, why)
		}
		return false
	}
	a.duds, a.dudAt = a.duds+1, now
	a.regular()
	a.restarts = append(a.restarts, now) // the cure of a deaf radio waits after these, too
	// The driver is loaded again with every third one: it isn't known to help a bad start, but some faults of a radio end
	// only then.
	driver := a.duds%3 == 0 && usb && m.otherUse(a.phy, a.ifname) == ""
	how := "it was started again"
	if driver {
		how = "its adapter's driver was loaded again"
	}
	note := fmt.Sprintf("SegAP's %sWi-Fi had started badly: %s. At %s %s", band(a), bad.past, now.Format("15:04"), how)
	a.set(func() { a.note = note })
	m.Logf("%s: %s (%s)", a.ifname, note, why)
	m.save(a)
	if driver {
		m.driverStart(a, u)
	} else if err := m.begin(a, true); err != nil {
		m.failed(a, err)
	}
	return true
}

// dudPause is how long to wait after the n-th start in a row that went badly.
func (m *Manager) dudPause(n int) time.Duration {
	if n < m.Limits.InARow {
		return 0
	}
	return min(m.Limits.FirstWait<<min(n-m.Limits.InARow, 10), m.Limits.TryMax)
}

// sample takes hostapd's list of devices. elsewhere: this one has joined another of SegAP's access points since. Phones change the
// band without a goodbye, and hostapd goes on listing them for minutes.
func (t *trial) sample(l *Limits, ifname string, list []station, now time.Time, leases func(mac string) []netip.Addr, elsewhere func(mac string) bool) {
	if !t.on {
		return
	}
	for _, w := range t.who {
		w.there = false
	}
	for _, s := range list {
		if !s.Authorized || s.ConnectedSec < 0 || s.cut || elsewhere(s.MAC) {
			continue
		}
		w := t.witness(s.MAC)
		since := now.Add(-time.Duration(s.ConnectedSec) * time.Second)
		if w.since.IsZero() || since.After(w.since.Add(sameVisit)) { // a new visit
			if w.nothingHeard(l) { // a phone that gets no address leaves after 20 or 30 seconds, and tries it again
				w.silent += w.seen.Sub(w.since)
			} else {
				w.silent = 0
			}
			w.begins(l, since, false)
			t.entered = true
			w.since, w.asked, w.bytes, w.alien = since, 0, 0, false
			w.old = since.Before(t.begun.Add(-sameVisit))
			if w.sure.Before(since.Add(-sameVisit)) {
				w.ip = netip.Addr{}
			}
		}
		looked := w.seen
		w.there, w.seen, w.signal = true, now, 0
		if s.Signal != nil {
			w.signal = *s.Signal
		}
		if w.signal < l.TrySignal {
			w.lost = nil // at the edge of reach
		}
		if s.RxBytes != nil {
			if w.bytes != 0 && *s.RxBytes != w.bytes {
				w.heard = now
				if looked.After(w.sign) { // it may have come right after that
					w.sign = looked
				}
			}
			w.bytes = *s.RxBytes
		}
		port := ifname
		if s.VlanID > 0 {
			port = fmt.Sprintf("%s-v%d", ifname, s.VlanID)
		}
		if w.port != "" && w.port != port {
			w.lost = nil // another network: somebody typed another password, or two devices have the same MAC
		}
		w.port = port
		if !w.ip.IsValid() { // not sure: it may use another one now
			for _, ip := range leases(s.MAC) {
				if t.inside(w.port, ip) {
					w.ip = ip
				}
			}
		}
	}
	for mac, w := range t.who {
		if !w.there && now.Sub(w.lastGive) > time.Minute && now.Sub(w.since) > 10*time.Minute && now.Sub(w.came) > 10*time.Minute {
			delete(t.who, mac)
		}
	}
}

func (t *trial) witness(mac string) *witness {
	w := t.who[mac]
	if w == nil {
		w = &witness{}
		t.who[mac] = w
	}
	return w
}

// inside: ip is an address a device of port's network can have.
func (t *trial) inside(port string, ip netip.Addr) bool {
	s, ok := t.sides[port]
	return ok && ip.IsValid() && s.net.Contains(ip) && ip != s.net.Addr()
}

// nothingHeard: neither in this visit, but for its first moments. (What was received is looked at every few seconds.)
func (w *witness) nothingHeard(l *Limits) bool {
	return !w.since.IsZero() && !w.heard.After(w.since.Add(l.Sample+sameVisit))
}

func (w *witness) answer(now time.Time) { w.answered, w.asked, w.given = now, 0, 0 }

// frame takes one of a port's frames.
func (t *trial) frame(f tapFrame, now time.Time) {
	s, ok := t.sides[f.port]
	if !ok || len(f.data) < 14 {
		return
	}
	from := net.HardwareAddr(f.data[6:12]).String()
	body := f.data[14:]
	switch binary.BigEndian.Uint16(f.data[12:]) {
	case etherARP:
		w := t.who[from]
		if f.out || w == nil || len(body) < 28 {
			return
		}
		w.heard = now
		w.signed(now)
		ip, _ := netip.AddrFromSlice(body[14:18])
		if !t.inside(f.port, ip) {
			w.alien = w.alien || !ip.IsUnspecified()
			return
		}
		w.ip, w.sure, w.alien = ip, now, false
		if binary.BigEndian.Uint16(body[6:]) == 2 && bytes.Equal(body[18:24], s.mac[:]) {
			w.answer(now)
		}
	case 0x0800:
		d, ok := parseDHCP(body)
		if !ok {
			return
		}
		if !f.out {
			w := t.witness(d.mac)
			w.heard = now
			w.signed(now)
			// It takes the offer that it was just sent: so it got it.
			if d.kind == dhcpRequest && d.server == s.net.Addr() && w.given > 0 && now.Sub(w.offered) <= 15*time.Second {
				w.answer(now)
			}
			return
		}
		if d.kind != dhcpOffer && d.kind != dhcpAck {
			return
		}
		w := t.witness(d.mac)
		if now.Sub(w.lastGive) >= time.Minute {
			w.given = 0 // another conversation
		}
		if w.given == 0 {
			w.firstGive = now
		}
		if w.given == 0 || now.Sub(w.lastGive) >= time.Second {
			w.given++
		}
		w.lastGive = now
		if d.kind == dhcpOffer {
			w.offered = now
		} else if t.inside(f.port, d.ip) {
			w.ip, w.sure = d.ip, now
		}
	}
}

// ask sends each device its question.
func (t *trial) ask(l *Limits, now time.Time) {
	for mac, w := range t.who {
		s, ok := t.sides[w.port]
		pause := l.TryAsk
		if now.Sub(w.again) < l.TryWell {
			pause = l.TrySoon // it came back: was it lost?
		}
		if w.asked >= l.TryMost {
			pause *= 10 // while the next start has to wait: it may get well by itself
		}
		if !ok || !w.there || w.went.After(w.came) || !t.inside(w.port, w.ip) || now.Sub(w.since) < time.Second || now.Sub(w.lastAsk) < pause {
			continue
		}
		to, err := net.ParseMAC(mac)
		if err != nil || t.tap.send(w.port, arpRequest(s, to, w.ip)) != nil {
			continue
		}
		if w.asked == 0 {
			w.firstAsk = now
		}
		w.asked, w.lastAsk = w.asked+1, now
	}
}

// proven: a device still answers some time after it joined, and after the access point came up.
func (t *trial) proven(l *Limits, now time.Time) bool {
	for _, w := range t.who {
		if w.there && !w.answered.Before(w.since.Add(l.TryWell)) && !w.answered.Before(t.begun.Add(l.TryWell)) {
			return true
		}
	}
	return false
}

// verdict is why the start is taken for a bad one ("": it isn't, or nobody can tell). weak: the driver is known for it.
func (t *trial) verdict(l *Limits, now time.Time, weak bool) string {
	why, silent := "", 0 // silent: devices that nothing was ever heard of
	for mac, w := range t.who {
		if !w.answered.IsZero() && now.Sub(w.answered) <= l.TryFresh {
			return "" // the access point works for this one
		}
		if w.old || w.signal == 0 || w.signal < l.TrySignal {
			continue
		}
		if w.given >= l.TryGiven && w.lastGive.Sub(w.firstGive) >= l.TryGiving && now.Sub(w.lastGive) <= 20*time.Second {
			why = fmt.Sprintf("%s was sent an address %d times and didn't get it", mac, w.given)
			continue
		}
		if !w.there || w.alien {
			continue
		}
		if !w.ip.IsValid() {
			from := w.since
			if w.heard.After(from) {
				from = w.heard
			}
			if quiet := w.silent + now.Sub(from); w.nothingHeard(l) && now.Sub(w.since) > l.Sample+sameVisit && quiet >= l.TryNoneFor {
				if silent++; weak || silent >= 2 {
					why = fmt.Sprintf("%s connected, and then nothing was heard of it for %d seconds", mac, int(quiet.Seconds()))
				}
			}
			continue
		}
		if w.asked == 0 {
			continue
		}
		// What was received from it is looked at every few seconds, so it may have come before the question.
		heard := w.heard.After(w.firstAsk.Add(l.Sample + sameVisit))
		quiet := now.Sub(w.firstAsk)
		if w.heard.After(w.firstAsk) {
			quiet = now.Sub(w.heard)
		}
		sure := !w.sure.Before(w.since.Add(-sameVisit))
		switch first := w.answered.Before(w.since.Add(-sameVisit)); {
		case first && heard && sure && w.asked >= l.TryHalf && now.Sub(w.firstAsk) >= l.TryHalfFor:
			why = fmt.Sprintf("%s is heard, but answered none of %d questions", mac, w.asked)
		case first && w.asked >= l.TryNone && quiet >= l.TryNoneFor:
			if silent++; weak || silent >= 2 {
				why = fmt.Sprintf("nothing was heard of %s for %d seconds, and it answered none of %d questions", mac, int(quiet.Seconds()), w.asked)
			}
		case !first && weak && w.asked >= l.TryGone && quiet >= l.TryGoneFor:
			why = fmt.Sprintf("nothing more was heard of %s for %d seconds, and it answered none of %d questions", mac, int(quiet.Seconds()), w.asked)
		}
	}
	return why
}

// leasesOf finds a device's addresses in dnsmasq's file: "<until> <MAC> <address> <name> <id>" in each line. It can have
// some in several networks.
func (m *Manager) leasesOf() func(mac string) []netip.Addr {
	text := ""
	read := false
	return func(mac string) (out []netip.Addr) {
		if !read {
			read, text = true, m.read(platform.LeaseFile)
		}
		for _, l := range strings.Split(text, "\n") {
			if f := strings.Fields(l); len(f) >= 3 && strings.EqualFold(f[1], mac) {
				if ip, err := netip.ParseAddr(f[2]); err == nil {
					out = append(out, ip)
				}
			}
		}
		return out
	}
}

// ---------------------------------------------------------------- frames

const etherARP = 0x0806

// arpRequest asks the device with the MAC to, and nobody else, whether it has ip.
func arpRequest(s side, to net.HardwareAddr, ip netip.Addr) []byte {
	f := append(append(append(make([]byte, 0, 60), to...), s.mac[:]...), 0x08, 0x06, 0, 1, 0x08, 0, 6, 4, 0, 1)
	f = append(append(f, s.mac[:]...), s.net.Addr().AsSlice()...)
	f = append(append(f, 0, 0, 0, 0, 0, 0), ip.AsSlice()...)
	return f[:60] // the shortest frame there is
}

const (
	dhcpOffer   = 2
	dhcpRequest = 3
	dhcpAck     = 5
)

type dhcp struct {
	kind   byte
	mac    string
	ip     netip.Addr // the one the server gives
	server netip.Addr // the server a device chose
}

// parseDHCP reads a DHCP message in an IPv4 packet.
func parseDHCP(p []byte) (dhcp, bool) {
	if len(p) < 20 || p[0]>>4 != 4 || p[9] != 17 {
		return dhcp{}, false
	}
	head := int(p[0]&15) * 4
	if head < 20 || len(p) < head+8+240 {
		return dhcp{}, false
	}
	p = p[head+8:]
	if p[1] != 1 || p[2] != 6 || !bytes.Equal(p[236:240], []byte{99, 130, 83, 99}) {
		return dhcp{}, false
	}
	d := dhcp{mac: net.HardwareAddr(p[28:34]).String()}
	d.ip, _ = netip.AddrFromSlice(p[16:20])
	for o := p[240:]; len(o) > 0 && o[0] != 255; {
		if o[0] == 0 {
			o = o[1:]
			continue
		}
		if len(o) < 2 || len(o) < 2+int(o[1]) {
			break
		}
		switch v := o[2 : 2+int(o[1])]; {
		case o[0] == 53 && len(v) == 1:
			d.kind = v[0]
		case o[0] == 54 && len(v) == 4:
			d.server, _ = netip.AddrFromSlice(v)
		}
		o = o[2+int(o[1]):]
	}
	return d, d.kind != 0
}
