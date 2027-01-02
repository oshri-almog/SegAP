package usbport

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// Port is the board's USB port.
type Port struct {
	Sys     system.System
	Logf    func(format string, a ...any)
	Version string // of SegAP, for the console's status
	// What the kernel or time gives, for tests to replace.
	Sleep   func(time.Duration)
	Lock    func(wait time.Duration) (unlock func(), err error)
	FreeTTY func(path string) (stillOpen string) // ends the programs that have a terminal open
	Poke    func(ip string)                      // sends ip one small packet: a living device answers ARP

	// Warning is what the last Set stored but couldn't put to work, for the one who asked ("": nothing).
	Warning string
}

// New is the port on s.
func New(s system.System, logf func(string, ...any)) *Port {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	return &Port{Sys: s, Logf: logf, Sleep: time.Sleep, Lock: fileLock, FreeTTY: freeTTY, Poke: poke}
}

// State is the port as it was brought up (state.json).
type State struct {
	Config  Config `json:"config"`
	Role    string `json:"role"` // as it works: off also for a lan whose address is taken
	Address string `json:"address"`
	Prefix  int    `json:"prefix"`
	Gateway string `json:"gateway"` // wan: the host
	Up      bool   `json:"up"`      // wan: the default route is in
	Onward  bool   `json:"onward"`  // lan: SegAP passes the traffic on
	Board   string `json:"board"`   // the two ends' MACs
	Host    string `json:"host"`
	Trouble string `json:"trouble"` // why it doesn't work as the settings say

	SSH []int `json:"ssh,omitempty"` // openPorts
	Web []int `json:"web,omitempty"`

	Ways    []string `json:"ways,omitempty"`    // lan without internet: the networks the host gets a route to
	Blocked *wan     `json:"blocked,omitempty"` // wan: the address that waits until its network is free
}

func (p *Port) state() *State {
	st := &State{}
	if !readJSON(p.Sys, stateFile, st) || st.Role == "" {
		return nil
	}
	return st
}

func (p *Port) saveState(st *State) error { return writeJSON(p.Sys, stateFile, st) }

func (p *Port) savePending(pd *Pending) error { return writeJSON(p.Sys, pendingFile, pd) }

func (p *Port) warn(err error) {
	if err != nil {
		p.Logf("usb port: %v", err)
	}
}

func (p *Port) lock() (func(), error) { return p.Lock(30 * time.Second) }

// uptime is seconds since boot.
func (p *Port) uptime() float64 {
	v, _ := strconv.ParseFloat(first(readTrim(p.Sys, "/proc/uptime")), 64)
	return v
}

func (p *Port) hostname() string { return readTrim(p.Sys, "/proc/sys/kernel/hostname") }

func (p *Port) model() string { return readTrim(p.Sys, "/proc/device-tree/model") }

// ---------------------------------------------------------------- bring up, take down

// plan is what c means now: the addresses, and off instead of a role that can't work.
func (p *Port) plan(c Config, id identity, now *State) (*State, error) {
	used, err := p.used()
	if err != nil {
		return nil, err
	}
	st := &State{Config: c, Role: c.Role}
	if c.Role == Lan {
		ip := c.Lan.IP
		if ip != "" {
			if n := clash(ip, lanPrefix, used); n != nil {
				st.Role, st.Trouble = Off, fmt.Sprintf("LAN is off because its network is in use already: %s. Choose another address.", n)
			}
		} else {
			mine := ""
			if now != nil {
				mine = now.Address
			}
			if ip, err = autoLan(id.mac(), mine, used); err != nil {
				st.Role, st.Trouble = Off, "LAN is off: "+err.Error()+"."
			}
		}
		st.Address, st.Prefix = ip, lanPrefix
	}
	switch st.Role {
	case Off:
		st.Address, st.Prefix = offIP, offPrefix
		if n := clash(offIP, offPrefix, used); n != nil {
			st.Address, st.Prefix = "", 0
			st.Trouble = strings.TrimSpace(st.Trouble + fmt.Sprintf(" The address %s is in use already (%s): only the console works over USB.", offIP, n))
		}
	case Lan:
		st.Onward = p.onwardThere()
		if !c.Lan.Internet {
			if st.Ways, err = p.ways(c.Lan, used); err != nil {
				return nil, err
			}
		}
	case Wan:
		if w := c.Wan; !w.DHCP {
			st.Address, st.Prefix, st.Gateway = w.IP, w.Prefix, w.Gateway
			st.Trouble = overlap(clash(w.IP, w.Prefix, used))
		}
	}
	st.Board, st.Host = id.macs(Config{Role: st.Role, Wan: c.Wan})
	return st, nil
}

// sameLink: going from a to b needs no re-plug, the host doesn't notice it.
func sameLink(a, b *State) bool {
	if a == nil || a.Role != b.Role || a.Board != b.Board || a.Host != b.Host {
		return false
	}
	if a.Role == Wan {
		return a.Config.Wan.inForce() == b.Config.Wan.inForce()
	}
	return a.Address == b.Address && a.Prefix == b.Prefix &&
		(a.Role != Lan || a.Config.Lan.gateway() == b.Config.Lan.gateway() && !takesBack(a, b)) // the host asks anew after a re-plug
}

// takesBack: a route that the host got is not there any more in b. Windows never drops one that it isn't told of again.
func takesBack(a, b *State) bool {
	return a.Onward && slices.ContainsFunc(a.Ways, func(w string) bool { return !b.Onward || !has(b.Ways, w) })
}

// bring puts the port into the role of c. The guard is loaded before the new device is on the cable.
func (p *Port) bring(c Config) error {
	udc, err := p.prepare()
	if err != nil {
		return err
	}
	id, err := p.identity()
	if err != nil {
		return err
	}
	now := p.state()
	before := State{}
	if now != nil {
		before = *now
	}
	if now != nil && !p.present() {
		now = nil
	}
	st, err := p.plan(c, id, now)
	if err != nil {
		return err
	}
	st.SSH, st.Web = p.openPorts(&before)
	if sameLink(now, st) {
		if st.Role == Wan {
			st.Address, st.Prefix, st.Gateway, st.Up, st.Trouble = now.Address, now.Prefix, now.Gateway, now.Up, now.Trouble
			st.Blocked = now.Blocked
		}
		if err := p.loadGuard(st); err != nil {
			return err
		}
		if st.Role != Wan && st.Address != "" {
			if err := p.serve(st); err != nil {
				return err
			}
		}
		p.forwarding(st)
		return p.saveState(st)
	}

	p.Logf("usb port: %s, address %q", st.Role, st.Address)
	if err := p.programs(c); err != nil {
		return err
	}
	// Nothing says "this is how it is" while it changes: after a crash in here the port is built again.
	_ = p.Sys.Remove(stateFile)
	p.warn(p.Sys.Exec("systemctl", "stop", unitDHCP, unitClient))
	p.dropDNS()
	for _, f := range []string{leaseFile, wanFile, seenFile} {
		_ = p.Sys.Remove(f)
	}
	if err := p.loadGuard(st); err != nil {
		return err
	}
	if err := p.plug(udc, id, st.Board, st.Host); err != nil {
		return err
	}
	p.sysctl(st)
	if err := p.Sys.Exec("ip", "link", "set", "dev", Dev, "up"); err != nil {
		return err
	}
	fixed := wan{IP: st.Address, Prefix: st.Prefix, Gateway: st.Gateway, DNS: servers(c.Wan)}
	if st.Role == Wan {
		// Known before the client starts, whose events look for it.
		st.Address, st.Prefix, st.Gateway = "", 0, ""
	} else if st.Address != "" {
		if err := p.address(st.Address, st.Prefix); err != nil {
			return err
		}
		if err := p.serve(st); err != nil {
			return err
		}
	}
	if err := p.saveState(st); err != nil {
		return err
	}
	// It waits for the terminal, which systemd may learn of a moment later.
	p.warn(p.Sys.Exec("systemctl", "start", "--no-block", unitConsole))
	switch {
	case st.Role != Wan:
		return nil
	case c.Wan.DHCP:
		return p.Sys.Exec("systemctl", "restart", unitClient)
	}
	return p.setWan(st, &fixed)
}

// serve starts the DHCP server. Off works without it, too: it is the last way in, for somebody who sets the address by hand.
func (p *Port) serve(st *State) error {
	err := p.startServer(st)
	if err == nil || st.Role == Lan {
		return err
	}
	p.warn(err)
	st.Trouble = strings.TrimSpace(st.Trouble + " The connected computer gets no address: " + sentence(err) +
		" Give it 10.55.0.2 with the mask 255.255.255.240, or use the console.")
	return nil
}

// programs says which one is missing for c.
func (p *Port) programs(c Config) error {
	switch {
	case c.Role == Lan && p.which(dnsmasqPaths) == "":
		return errors.New("the program dnsmasq is missing (apt install dnsmasq-base)")
	case c.Role == Wan && c.Wan.DHCP && p.clientArgv() == nil:
		return errors.New("the program udhcpc is missing (apt install udhcpc)")
	}
	return nil
}

// present: the port's device and interface are there.
func (p *Port) present() bool {
	return readTrim(p.Sys, gadget+"/UDC") != "" && system.Exists(p.Sys, sysNet+"/"+Dev)
}

func (p *Port) sysctl(st *State) {
	p.warn(p.write("/proc/sys/net/ipv6/conf/"+Dev+"/accept_ra", "0"))
	if st.Role == Wan {
		p.warn(p.write("/proc/sys/net/ipv4/conf/"+Dev+"/rp_filter", "2"))
	}
	p.forwarding(st)
}

// forwarding is the second lock after the guard: the kernel passes on nothing that comes in from the cable while the
// port isn't meant to. Another program that switches routing on sets it for every interface, so the watcher looks again.
func (p *Port) forwarding(st *State) {
	const file = "/proc/sys/net/ipv4/conf/" + Dev + "/forwarding"
	want := "0"
	if st.Role == Lan && st.Onward {
		want = "1"
	} else if st.Role == Wan {
		want = readTrim(p.Sys, "/proc/sys/net/ipv4/ip_forward")
	}
	if now := readTrim(p.Sys, file); now != "" && want != "" && now != want {
		p.warn(p.write(file, want))
	}
}

// Up brings the port into its stored role: at boot, and after down.
func (p *Port) Up() error {
	unlock, err := p.lock()
	if err != nil {
		return err
	}
	defer unlock()
	_ = p.Sys.Remove(downFile)
	// The unit's Wants= isn't enough: in a restart of the unit, systemd sees the watcher that Down is about to stop and
	// plans no start. (--no-block: the watcher is ordered after the unit that runs this.)
	p.warn(p.Sys.Exec("systemctl", "start", "--no-block", unitWatch))
	if pd := loadPending(p.Sys); pd != nil && !pd.Undo {
		return nil // a change is under way, the watcher does the rest
	}
	return p.bringStored()
}

// bringStored is the stored role, or off when that doesn't work: some way in has to be there.
func (p *Port) bringStored() error {
	c, err := Load(p.Sys)
	p.warn(err)
	if err = p.bring(c); err == nil || c.Role == Off {
		return err
	}
	p.warn(err)
	c.Role = Off
	if e := p.bring(c); e != nil {
		return errors.Join(err, e)
	}
	p.notice("The port works as Off: " + sentence(err))
	return nil
}

// Down takes the port away with everything that belongs to it, the console too.
func (p *Port) Down() error {
	unlock, err := p.lock()
	if err != nil {
		return err
	}
	defer unlock()
	if err := p.Sys.WriteFile(downFile, []byte("\n")); err != nil {
		return err
	}
	p.warn(p.Sys.Exec("systemctl", "stop", unitWatch, unitDHCP, unitClient, unitConsole, unitLogin))
	p.dropDNS()
	if err := p.scrap(); err != nil {
		return err
	}
	for _, f := range []string{stateFile, pendingFile, leaseFile, wanFile, seenFile, noticeFile} {
		_ = p.Sys.Remove(f)
	}
	return p.Sys.ExecInput(guardDel, "nft", "-f", "-")
}

// ---------------------------------------------------------------- change, keep, go back

func (p *Port) notice(text string) {
	if text == "" {
		_ = p.Sys.Remove(noticeFile)
		return
	}
	p.Logf("usb port: %s", text)
	p.warn(p.Sys.WriteFile(noticeFile, []byte(text+"\n")))
}

func sentence(err error) string {
	s := strings.TrimSuffix(strings.TrimSpace(err.Error()), ".")
	return s + "."
}

// Set stores c, or starts the change to it when it touches how the board is reached: the watcher then makes the change,
// and undoes it unless it is confirmed in time (Pending.By says how). What is stored is no error, also when the port
// doesn't take it now: see Warning.
func (p *Port) Set(c Config, by string) (*Pending, error) {
	p.Warning = ""
	c = c.normal()
	if err := c.Check(); err != nil {
		return nil, err
	}
	unlock, err := p.lock()
	if err != nil {
		return nil, err
	}
	defer unlock()
	if loadPending(p.Sys) != nil {
		return nil, errors.New("another change of the USB port waits: keep it or go back first")
	}
	now, _ := Load(p.Sys)
	if !now.needsConfirm(c) {
		st := p.state()
		if equal(now, c) && (st == nil || !st.lags(c)) {
			return nil, nil
		}
		if err := p.store(c); err != nil {
			return nil, err
		}
		if st != nil && p.present() {
			if err := p.bring(c); err != nil { // the same link with the new settings
				p.Warning = lagging + " " + sentence(err)
				p.Logf("usb port: %s", p.Warning)
			}
		}
		return nil, nil
	}
	if ok, reason, _ := p.support(); !ok {
		return nil, errors.New(reason)
	}
	if err := p.busy(); err != nil {
		return nil, err
	}
	id, err := p.identity()
	if err != nil {
		return nil, err
	}
	st, err := p.plan(c, id, p.state())
	if err != nil {
		return nil, err
	}
	switch {
	case c.Role == Lan && st.Role != Lan:
		return nil, errors.New(st.Trouble)
	case c.Role == Wan && !c.Wan.DHCP && st.Trouble != "":
		return nil, errors.New("the address for WAN is in a network the board uses already")
	}
	if err := p.programs(c); err != nil {
		return nil, err
	}
	pd := &Pending{From: now, To: c, By: by, Made: p.uptime(), Address: st.Address}
	if err := p.savePending(pd); err != nil {
		return nil, err
	}
	_ = p.Sys.Remove(downFile)
	// It runs already, or a change must not begin: nobody would undo it.
	if err := p.Sys.Exec("systemctl", "start", unitWatch); err != nil {
		_ = p.Sys.Remove(pendingFile)
		return nil, fmt.Errorf("nothing changed, because the way back can't be secured: %w", err)
	}
	p.notice("")
	p.Logf("usb port: %s to %s, asked for by the %s", now.Role, c.Role, by)
	return pd, nil
}

// lagging is said while the port doesn't have settings that are stored without a confirm. The watcher tries again.
const lagging = "The settings are stored, but the port doesn't have them yet."

// lags: the port doesn't have c yet, which it could take without a confirm. (Off in the place of a role that doesn't
// work is another thing, and has its own words.)
func (st *State) lags(c Config) bool { return !equal(st.Config, c) && !st.Config.needsConfirm(c) }

func equal(a, b Config) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return string(x) == string(y)
}

// store makes c the board's settings and keeps the ones before.
func (p *Port) store(c Config) error {
	if old, err := p.Sys.ReadFile(File); err == nil {
		if err := p.Sys.WriteFile(PrevFile, old); err != nil {
			return err
		}
	}
	return writeJSON(p.Sys, File, c)
}

// busy: a change of SegAP's settings waits for its confirm, or the connection guard still watches one. Two changes that
// can go back must not mix.
func (p *Port) busy() error {
	var pd struct {
		Token  string `json:"token"`
		BootID string `json:"bootId"`
	}
	if data, err := p.readSegapd(platform.EtcDir + "/pending.json"); err == nil && json.Unmarshal(data, &pd) == nil && pd.Token != "" &&
		pd.BootID == readTrim(p.Sys, "/proc/sys/kernel/random/boot_id") {
		return errors.New("a change of SegAP's settings waits: keep it or go back first")
	}
	return nil
}

// Keep confirms the change that waits.
func (p *Port) Keep() error {
	unlock, err := p.lock()
	if err != nil {
		return err
	}
	defer unlock()
	pd := loadPending(p.Sys)
	switch {
	case pd == nil || pd.Undo:
		return errors.New("no change of the USB port waits for you")
	case pd.Switched == 0:
		return errors.New("the change isn't made yet: wait a moment")
	}
	return p.keep(pd)
}

func (p *Port) keep(pd *Pending) error {
	if err := p.store(pd.To); err != nil {
		return err
	}
	p.Logf("usb port: %s is kept", pd.To.Role)
	return p.Sys.Remove(pendingFile)
}

// Revert goes back now instead of when the time is over.
func (p *Port) Revert() error {
	unlock, err := p.lock()
	if err != nil {
		return err
	}
	defer unlock()
	pd := loadPending(p.Sys)
	switch {
	case pd == nil || pd.Undo:
		return errors.New("no change of the USB port waits for you")
	case pd.Switched == 0:
		return p.Sys.Remove(pendingFile)
	}
	pd.Deadline, pd.Why = p.uptime()+switchDelay, "You went back."
	return p.savePending(pd)
}

// ---------------------------------------------------------------- status

// PendingInfo is a change that waits, for the page.
type PendingInfo struct {
	From        string `json:"from"`
	To          string `json:"to"`
	SecondsLeft int    `json:"secondsLeft"`
	NewAddress  string `json:"newAddress"`
}

// Info says how long pd still waits (nil for none).
func (p *Port) Info(pd *Pending) *PendingInfo {
	if pd == nil || pd.Undo {
		return nil
	}
	end := pd.Deadline
	if pd.Switched == 0 {
		end = pd.Made + switchDelay + pd.wait()
	}
	return &PendingInfo{From: pd.From.Role, To: pd.To.Role, NewAddress: pd.Address,
		SecondsLeft: max(int(math.Ceil(end-p.uptime())), 0)}
}

// Status is usb_port_get.
type Status struct {
	Supported bool         `json:"supported"`
	Reason    string       `json:"reason"`
	Hint      string       `json:"hint"`
	Config    Config       `json:"config"` // the stored settings; of a change that is made, the new ones
	State     Live         `json:"state"`
	Pending   *PendingInfo `json:"pending"`
}

// Live is the port as it is now.
type Live struct {
	Role        string `json:"role"`
	Address     string `json:"address"`
	Prefix      int    `json:"prefix"`
	HostName    string `json:"hostName"`
	HostAddress string `json:"hostAddress"`
	Link        string `json:"link"`     // never | seen | now-unknown: the board can't feel an unplug
	SSHOnly     bool   `json:"sshOnly"`  // of the board's ways in, only SSH is open over USB (besides the console)
	Internet    string `json:"internet"` // on | off | stopped (lan: SegAP isn't running) | none (nowhere to get it from)
	Notice      string `json:"notice"`
}

const seenFor = 90.0 // a living host is heard of within this many seconds

// Get is the port's state; it changes nothing and needs no lock.
func (p *Port) Get() *Status {
	out := &Status{Config: Current(p.Sys), Pending: p.Info(loadPending(p.Sys))}
	out.Supported, out.Reason, out.Hint = p.support()
	l := &out.State
	l.Role, l.Link, l.Internet = Off, "never", "none"
	l.Notice = readTrim(p.Sys, noticeFile)
	st := p.state()
	if st == nil || !p.present() {
		if out.Supported && l.Notice == "" {
			l.Notice = "The USB port is not running."
		}
		return out
	}
	l.Role, l.Address, l.Prefix, l.SSHOnly = st.Role, st.Address, st.Prefix, st.Role == Off
	l.Notice = strings.TrimSpace(st.Trouble + " " + l.Notice)
	if st.lags(out.Config) {
		l.Notice = strings.TrimSpace(l.Notice + " " + lagging)
	}
	if seen, err := strconv.ParseFloat(readTrim(p.Sys, seenFile), 64); err == nil {
		l.Link = "now-unknown"
		if p.uptime()-seen < seenFor {
			l.Link = "seen"
		}
	}
	if st.Role == Wan {
		l.HostAddress = st.Gateway
		if st.Up {
			l.Internet = "on"
		}
		return out
	}
	c := p.client()
	l.HostName, l.HostAddress = c.name, c.addr
	if st.Role == Lan {
		switch {
		case !st.Config.Lan.Internet:
			l.Internet = "off"
		case !st.Onward:
			l.Internet = "stopped"
			l.Notice = strings.TrimSpace(l.Notice + " No internet over USB while SegAP is stopped.")
		case p.otherUplink():
			l.Internet = "on"
		}
	}
	return out
}
