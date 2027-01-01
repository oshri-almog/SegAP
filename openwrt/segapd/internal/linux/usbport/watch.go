package usbport

import (
	"errors"
	"slices"
	"strconv"
	"strings"
)

// watcher is the one process that changes the port after boot. It makes the change that Pending asks for and undoes it
// when nobody confirms it, and it puts right what other programs or a new network change under the port. It keeps
// nothing it couldn't do without: a new one goes on from the files.
type watcher struct {
	p *Port

	nft bool // the firewall changed
	net bool // an address or a route changed

	next     float64 // when to look again without a reason
	check    float64 // when to look at the firewall without being told
	settle   float64 // when to look at the networks after a change (0: not planned)
	retry    float64 // when to try again to bring the port up
	proof    float64
	gateway  float64
	reload   float64 // when to load the firewall for other settings again, after that failed
	silent   int     // checks in a row without an answer of the gateway
	differs  float64 // since when the plan is another one (0: it isn't)
	stopped  float64 // since when SegAP doesn't pass the traffic on (0: it does)
	rx       string
	heard    float64
	poked    float64
	carrier  string // how often the link has come up
	reported string
}

const (
	lookEvery    = 5.0
	checkEvery   = 60.0 // the kernel reports what changes; this is for what was missed
	settleAfter  = 3.0
	retryEvery   = 10.0
	gatewayEvery = 10.0
	planHolds    = 10.0 // another program's address may come and go while it sets up
	stopHolds    = 60.0 // a restart of the daemon is no reason to take the gateway back
	pokeEvery    = 30.0
)

// tick is every second and after each event. While no change waits and nothing was reported it looks only now and then: a
// small board has better things to do.
func (w *watcher) tick() {
	now := w.p.uptime()
	if !w.nft && !w.net && now < w.next && (w.settle == 0 || now < w.settle) {
		if _, err := w.p.Sys.ReadFile(pendingFile); err != nil {
			return
		}
	}
	w.next = now + lookEvery
	w.step()
}

// step looks once.
func (w *watcher) step() {
	p := w.p
	unlock, err := p.Lock(0)
	if err != nil {
		return // a command works on the port
	}
	defer unlock()
	if _, err := p.Sys.ReadFile(downFile); err == nil {
		return
	}
	pd := loadPending(p.Sys)
	if pd != nil && !w.pending(pd) {
		return
	}
	now := p.uptime()
	st := p.state()
	if st == nil || !p.present() {
		if now >= w.retry {
			w.report(p.bringCurrent())
			w.retry = p.uptime() + retryEvery
			w.reset()
		}
		return
	}
	w.report(nil)
	w.listen(st, now)
	p.forwarding(st)
	w.ports(st, now)
	due := now >= w.check || w.stopped > 0 && now >= w.stopped+stopHolds
	if w.nft || due {
		w.nft = false
		w.firewall(st, now)
	}
	if due {
		w.check = now + checkEvery
		if w.settle == 0 {
			w.settle = now
		}
	}
	if w.net {
		w.net = false
		if w.settle == 0 {
			w.settle = now + settleAfter
		}
	}
	if w.settle > 0 && now >= w.settle {
		w.settle = 0
		w.networks(st, now)
		return // st may be another one now
	}
	if st.Role == Wan {
		w.uplink(st, now)
	}
}

func (w *watcher) reset() { *w = watcher{p: w.p, retry: w.retry, reported: w.reported} }

// ports opens the port that SSH or the web page is set to now, and closes none (openPorts).
func (w *watcher) ports(st *State, now float64) {
	p := w.p
	if now < w.reload {
		return
	}
	if !p.guardCurrent(st) {
		p.Logf("usb port: the port of SSH or of the web page changed: loading the firewall table for it")
		if err := p.loadGuard(st); err != nil {
			p.warn(err)
			w.reload = now + checkEvery
			return
		}
	}
	if ssh, web := p.openPorts(st); !slices.Equal(ssh, st.SSH) || !slices.Equal(web, st.Web) {
		st.SSH, st.Web = ssh, web
		p.warn(p.saveState(st))
	}
}

// report logs a trouble once, not at every try.
func (w *watcher) report(err error) {
	text := ""
	if err != nil {
		text = err.Error()
	}
	if text != w.reported && text != "" {
		w.p.Logf("usb port: %s", text)
	}
	w.reported = text
}

// bringCurrent is the role in force: that of a change that is made and waits, else the stored one.
func (p *Port) bringCurrent() error {
	if pd := loadPending(p.Sys); pd != nil && pd.Switched > 0 && !pd.Undo {
		return p.bring(pd.To)
	}
	return p.bringStored()
}

// pending moves a change on; false: leave the port alone in this step.
func (w *watcher) pending(pd *Pending) bool {
	p := w.p
	now := p.uptime()
	switch {
	case pd.Undo:
		if now >= w.retry {
			w.goBack(pd)
		}
		return false
	case pd.Switched == 0:
		if now < pd.Made+switchDelay {
			return true
		}
		if pd.Tries++; pd.Tries > 2 {
			// The watcher itself ended twice while it made this change.
			pd.Why = "The change to " + roleName(pd.To.Role) + " didn't work."
			w.goBack(pd)
			return false
		}
		err := p.savePending(pd)
		if err == nil {
			err = p.bring(pd.To)
		}
		if st := p.state(); err == nil && (st == nil || st.Role != pd.To.Role) {
			err = errors.New("its network is in use now")
		}
		w.reset()
		if err != nil {
			pd.Why = "The change to " + roleName(pd.To.Role) + " didn't work: " + sentence(err)
			w.goBack(pd)
			return false
		}
		pd.Switched = p.uptime()
		pd.Deadline = pd.Switched + pd.wait()
		if err := p.savePending(pd); err != nil {
			p.warn(err)
			w.goBack(pd)
			return false
		}
		// Off is what a host asks for when it leaves the board: it doesn't use the link after that, and off always has
		// its known address and SSH.
		if pd.By == ByHost && pd.To.Role == Off {
			p.warn(p.keep(pd))
		}
	case pd.By == ByHost && now >= w.proof && now < pd.Deadline:
		w.proof = now + 2
		if p.proven() {
			p.warn(p.keep(pd))
		}
	case now >= pd.Deadline:
		if pd.Why == "" {
			pd.Why = map[string]string{ByHost: "the connected device didn't use the new link", ByUser: "nobody pressed Keep in time"}[pd.By]
			pd.Why = "The change to " + roleName(pd.To.Role) + " was undone: " + pd.Why + "."
			if st := p.state(); st != nil && st.Trouble != "" {
				pd.Why += " " + st.Trouble
			}
		}
		w.goBack(pd)
		return false
	}
	return true
}

func roleName(role string) string {
	if role == Off {
		return "Off"
	}
	return strings.ToUpper(role)
}

// goBack brings the stored role back. The note stays until that has worked.
func (w *watcher) goBack(pd *Pending) {
	p := w.p
	pd.Undo = true
	p.warn(p.savePending(pd))
	err := p.bringStored()
	w.reset()
	w.report(err)
	if err != nil {
		w.retry = p.uptime() + retryEvery
		return
	}
	why := pd.Why
	if old := readTrim(p.Sys, noticeFile); old != "" {
		why += " " + old // bringStored had to say something, too
	}
	p.notice(why)
	p.warn(p.Sys.Remove(pendingFile))
}

// proven: the device on the cable uses the new link. The state of the USB controller is no proof: the board can't feel
// an unplug, and the last state stays.
func (p *Port) proven() bool {
	st := p.state()
	if st == nil {
		return false
	}
	ip := st.Gateway
	if st.Role != Wan {
		ip = p.client().addr // of a lease given since the re-plug
	}
	return ip != "" && p.answers(ip)
}

// answers asks ip now. Many computers ignore a ping, but none can ignore the ARP request before it.
func (p *Port) answers(ip string) bool {
	_ = p.Sys.Exec("ip", "neigh", "flush", "dev", Dev)
	if _, err := p.Sys.Query("ping", "-c", "1", "-W", "1", "-I", Dev, ip); err == nil {
		return true
	}
	return p.neighbour(ip, "REACHABLE")
}

func (p *Port) neighbour(ip string, states ...string) bool {
	out, err := p.Sys.Query("ip", "neigh", "show", ip, "dev", Dev)
	if err != nil {
		return false
	}
	for _, f := range strings.Fields(out) {
		if has(states, f) {
			return true
		}
	}
	return false
}

// listen notes when the host was heard last, and makes a quiet one speak.
func (w *watcher) listen(st *State, now float64) {
	p := w.p
	rx := readTrim(p.Sys, sysNet+"/"+Dev+"/statistics/rx_packets")
	if rx != w.rx && w.rx != "" { // what a new watcher finds first says nothing about when
		if w.heard == 0 || now-w.heard >= 15 {
			p.warn(p.Sys.WriteFile(seenFile, []byte(strconv.FormatFloat(now, 'f', 0, 64)+"\n")))
			w.heard = now
		}
	} else if now-w.heard >= pokeEvery && now-w.poked >= pokeEvery {
		w.poked = now
		ip := st.Gateway
		if st.Role != Wan {
			ip = p.client().addr
		}
		if ip != "" {
			p.Poke(ip)
		}
	}
	w.rx = rx
}

// firewall: the guard is there, and the port offers a way on only while there is one.
func (w *watcher) firewall(st *State, now float64) {
	p := w.p
	if !p.guardThere() {
		p.Logf("usb port: its firewall table is gone: loading it again")
		p.warn(p.loadGuard(st))
	}
	if st.Role != Lan {
		return
	}
	on := p.onwardThere()
	switch {
	case on == st.Onward:
		w.stopped = 0
		return
	case !on && w.stopped == 0:
		w.stopped = now
		return
	case !on && now-w.stopped < stopHolds:
		return
	}
	w.stopped = 0
	next := *st
	next.Onward = on
	if takesBack(st, &next) {
		err := p.bring(st.Config)
		w.reset()
		w.report(err)
		return
	}
	if err := errors.Join(p.loadGuard(&next), p.startServer(&next)); err != nil {
		p.warn(err)
		return
	}
	*st = next
	p.forwarding(st)
	p.warn(p.saveState(st))
}

// networks: another interface has got the port's network, or gives it back; the networks the host gets a route to have
// changed; and the board's DNS over the cable.
func (w *watcher) networks(st *State, now float64) {
	p := w.p
	if want := Current(p.Sys); st.lags(want) {
		err := p.bring(want) // Set stored them, and it didn't work then
		w.reset()
		w.report(err)
		return
	}
	if st.Role == Wan {
		w.wanNetwork(st)
		return
	}
	id, err := p.identity()
	if err != nil {
		p.warn(err)
		return
	}
	next, err := p.plan(st.Config, id, st)
	if err == nil && next.Role == Lan {
		next.Onward = st.Onward // that is for firewall to say, which waits longer
	}
	switch {
	case err != nil:
		p.warn(err)
	case sameLink(st, next) && slices.Equal(st.Ways, next.Ways):
		w.differs = 0
	case w.differs == 0:
		w.differs = now
		w.settle = now + planHolds
	case now-w.differs < planHolds:
		w.settle = w.differs + planHolds
	default:
		p.Logf("usb port: the networks around it changed")
		err := p.bring(st.Config)
		w.reset()
		w.report(err)
	}
}

// wanNetwork takes the address in wan away while another interface has its network, and sets it again after that.
func (w *watcher) wanNetwork(st *State) {
	p := w.p
	have := wan{}
	if st.Blocked != nil {
		have = *st.Blocked
	} else if !readJSON(p.Sys, wanFile, &have) {
		return
	}
	used, err := p.used()
	if err != nil {
		p.warn(err)
		return
	}
	if n := clash(have.IP, have.Prefix, used); (n != nil) != (st.Blocked != nil) {
		if n != nil {
			p.Logf("usb port: %s", overlap(n))
		}
		p.warn(p.setWan(st, &have))
	} else if n == nil {
		p.setDNS(st, have.DNS)
	}
}

// uplink keeps the default route of the role wan only while the gateway is there: the board can't feel that the cable is
// out, and with "USB first" a dead route would cut off the board's other connection.
func (w *watcher) uplink(st *State, now float64) {
	p := w.p
	carrier := readTrim(p.Sys, sysNet+"/"+Dev+"/carrier_up_count") // the link itself can be down for a moment only
	if carrier != w.carrier && w.carrier != "" && st.Config.Wan.DHCP {
		// Perhaps another host.
		p.warn(p.Sys.Exec("systemctl", "restart", unitClient))
	}
	w.carrier = carrier
	if st.Gateway == "" || now < w.gateway {
		return
	}
	w.gateway = now + gatewayEvery
	alive := p.neighbour(st.Gateway, "REACHABLE", "STALE", "DELAY", "PROBE", "PERMANENT", "NOARP")
	p.Poke(st.Gateway) // the answer counts at the next look
	if alive {
		w.silent = 0
	} else if w.silent++; w.silent < 2 {
		return
	}
	if alive != st.Up {
		p.Logf("usb port: the gateway %s %s", st.Gateway, map[bool]string{true: "answers", false: "doesn't answer any more"}[alive])
		p.warn(p.setDefault(st, alive))
		p.warn(p.saveState(st))
	}
}
