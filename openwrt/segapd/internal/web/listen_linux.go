package web

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The server has one listener per address of the interfaces it may be on, and each is bound to its interface
// (SO_BINDTODEVICE). So the kernel itself refuses everything else: a device in a SegAP network that asks for the
// device's home address comes in through another interface and finds a closed port. A listener on all addresses that
// looks at the connection afterwards would have shaken hands already, and could be fooled that way: the address is
// right, only the interface is not.

const (
	lookEvery = 5 * time.Second // at the addresses, which costs one question to the kernel
	fullEvery = time.Minute     // at everything, which starts programs
	maxConns  = 100
	maxFrom   = 20        // per visitor's address: a browser opens 6
	usbPort   = "usbotg0" // linux/usbport.Dev: the device's own USB port; its firewall closes the page there on request
)

// place is where a listener is. dev is an interface with its index: one that was plugged in again is a new one.
type place struct {
	dev   string
	index int
	addr  netip.Addr
}

// doors is a net.Listener for all places at once.
type doors struct {
	sys     system.System
	port    int
	logf    func(string, ...any)
	foreign func(netdev string) bool
	addrs   func() (map[int][]netip.Addr, error)
	conns   chan net.Conn
	closed  chan struct{}
	once    sync.Once

	mu    sync.Mutex
	open  map[place]*door
	total int
	from  map[netip.Addr]int
	said  map[string]bool // what was logged already
}

type door struct {
	net.Listener
	conns map[*conn]bool
	gone  bool // its address or interface is: a connection that was just taken must not stay
}

func newDoors(s system.System, port int, logf func(string, ...any)) *doors {
	return &doors{sys: s, port: port, logf: logf, foreign: facts.ForeignBoards(s, time.Now), addrs: kernelAddrs, conns: make(chan net.Conn), closed: make(chan struct{}),
		open: map[place]*door{}, from: map[netip.Addr]int{}, said: map[string]bool{}}
}

// wanted says whether the page may be on an interface: the device's own ports and radios, and its Tailscale. Never on
// SegAP's networks, containers, virtual machines and VPNs, nor on a HaLow board, unless the board is the device's own
// way to the internet.
func (d *doors) wanted(l facts.Link, all []facts.Link) bool {
	if strings.HasPrefix(l.Name, "br-sg") { // also br-sgh<hash>, a network with a long id (render.BridgeName)
		return false
	}
	switch l.Kind {
	case facts.KindTailscale, facts.KindWifi:
		return true
	case facts.KindEthernet:
		if l.Board {
			return d.foreign(l.Name)
		}
		// Without hardware behind it: a VLAN or a bond is fine; the end of a container's cable only if it is the way out
		// (SegAP itself runs in a container).
		return l.Bus != "" || l.Default || d.layer(l.Name)
	case facts.KindBridge: // the user's: with a real port in it
		for _, p := range all {
			if p.Master == l.Name && (p.Kind == facts.KindWifi || p.Kind == facts.KindEthernet && p.Bus != "" && !p.Board) {
				return true
			}
		}
	}
	return l.Name == usbPort
}

func (d *doors) layer(dev string) bool {
	data, _ := d.sys.ReadFile("/sys/class/net/" + dev + "/uevent")
	return strings.Contains(string(data), "DEVTYPE=vlan") || strings.Contains(string(data), "DEVTYPE=bond")
}

var (
	cgnat     = netip.MustParsePrefix("100.64.0.0/10")
	tailscale = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
)

// private: not an address of the internet. Behind such a one strangers would have the login page.
func private(a netip.Addr, tailnet bool) bool {
	if tailnet {
		return cgnat.Contains(a) || tailscale.Contains(a.WithZone(""))
	}
	return a.IsPrivate() || a.IsLinkLocalUnicast()
}

// places are where the listeners should be. Programs on the device itself come through the loopback interface, also to
// its other addresses: each address has a second listener there.
func (d *doors) places(links []facts.Link, addrs map[int][]netip.Addr) (want map[place]bool, tailnet bool) {
	want = map[place]bool{}
	var lo facts.Link
	for _, l := range links {
		if l.Kind == facts.KindLoopback {
			lo = l
		}
	}
	for _, l := range links {
		if !d.wanted(l, links) {
			continue
		}
		tailnet = tailnet || l.Kind == facts.KindTailscale
		for _, a := range addrs[l.Index] {
			if !private(a, l.Kind == facts.KindTailscale) {
				if a.Is4() && l.Kind != facts.KindTailscale {
					d.say(fmt.Sprintf("web: %s (%s) isn't a private address: the page isn't there", a, l.Name))
				}
				continue
			}
			if a.Is6() && a.IsLinkLocalUnicast() {
				want[place{l.Name, l.Index, a.WithZone(l.Name)}] = true
				continue
			}
			want[place{l.Name, l.Index, a}] = true
			if lo.Name != "" {
				want[place{lo.Name, lo.Index, a}] = true
			}
		}
	}
	return want, tailnet
}

// pageAddrs are the addresses for the certificate. Everybody can read it before the login: it names only those where the
// page is, not SegAP's networks or containers. None if they can't be read; browsers warn about the certificate anyway.
func (d *doors) pageAddrs() []netip.Addr {
	addrs, err := d.addrs()
	if err != nil {
		return nil
	}
	links, err := facts.Links(d.sys)
	if err != nil {
		return nil
	}
	var out []netip.Addr
	want, _ := d.places(links, addrs)
	for p := range want {
		if p.addr.IsPrivate() && !slices.Contains(out, p.addr) {
			out = append(out, p.addr)
		}
	}
	slices.SortFunc(out, netip.Addr.Compare)
	return out
}

// say logs a line once.
func (d *doors) say(line string) {
	if !d.said[line] && len(d.said) < 200 {
		d.said[line] = true
		d.logf("%s", line)
	}
}

// watch opens and closes the listeners as the addresses change, until ctx ends. looked runs after each full look.
func (d *doors) watch(ctx context.Context, looked func(tailnet bool)) {
	defer d.Close()
	t := time.NewTicker(lookEvery)
	defer t.Stop()
	var before string
	var last time.Time
	for {
		addrs, err := d.addrs()
		if err != nil {
			d.say(fmt.Sprintf("web: can't read the addresses: %v", err))
		} else if now := fmt.Sprint(sortedAddrs(addrs)); now != before || time.Since(last) > fullEvery {
			if tailnet, ok := d.follow(addrs); ok {
				before, last = now, time.Now()
				looked(tailnet)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func sortedAddrs(addrs map[int][]netip.Addr) []string {
	var out []string
	for i, list := range addrs {
		for _, a := range list {
			out = append(out, strconv.Itoa(i)+" "+a.String())
		}
	}
	sort.Strings(out)
	return out
}

// follow brings the listeners in line with the addresses; ok is false when it has to be tried again soon.
func (d *doors) follow(addrs map[int][]netip.Addr) (tailnet, ok bool) {
	links, err := facts.Links(d.sys)
	if err != nil {
		d.say(fmt.Sprintf("web: can't read the network interfaces: %v", err))
		return false, false
	}
	want, tailnet := d.places(links, addrs)
	d.mu.Lock()
	var gone []*door
	for p, o := range d.open {
		if !want[p] {
			gone, o.gone = append(gone, o), true
			delete(d.open, p)
			d.tell("web: no longer on", p)
		}
	}
	d.mu.Unlock()
	for _, o := range gone {
		o.Close()
		d.hangUp(o)
	}
	ok = true
	for p := range want {
		d.mu.Lock()
		_, have := d.open[p]
		d.mu.Unlock()
		if have {
			continue
		}
		l, err := listenOn(p, d.port)
		if err != nil {
			// An address that is just coming or going; or another program has the port.
			d.say(fmt.Sprintf("web: can't listen on %s (%s): %v", p.addr, p.dev, err))
			ok = false
			continue
		}
		o := &door{Listener: l, conns: map[*conn]bool{}}
		d.mu.Lock()
		d.open[p] = o
		d.tell("web: on", p)
		d.mu.Unlock()
		go d.accept(o)
	}
	return tailnet, ok
}

func (d *doors) tell(what string, p place) {
	if p.dev != "lo" {
		d.logf("%s https://%s (%s)", what, net.JoinHostPort(p.addr.WithZone("").String(), strconv.Itoa(d.port)), p.dev)
	}
}

// listenOn listens on one address, only for what comes in through its interface.
func listenOn(p place, port int) (net.Listener, error) {
	c := net.ListenConfig{Control: func(_, _ string, raw syscall.RawConn) error {
		var err error
		if cerr := raw.Control(func(fd uintptr) {
			err = syscall.SetsockoptString(int(fd), syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, p.dev)
		}); cerr != nil {
			return cerr
		}
		return err
	}}
	network := "tcp4"
	if p.addr.Is6() {
		network = "tcp6"
	}
	return c.Listen(context.Background(), network, netip.AddrPortFrom(p.addr, uint16(port)).String())
}

func (d *doors) accept(o *door) {
	for {
		c, err := o.Accept()
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil { // no more files, for example
			time.Sleep(200 * time.Millisecond)
			continue
		}
		in := d.admit(o, c)
		if in == nil {
			if t, ok := c.(*net.TCPConn); ok {
				_ = t.SetLinger(0)
			}
			c.Close()
			continue
		}
		select {
		case d.conns <- in:
		case <-d.closed:
			in.Close()
			return
		}
	}
}

// conn is a connection that is counted until it is closed.
type conn struct {
	net.Conn
	once  sync.Once
	leave func()
}

func (c *conn) Close() error {
	c.once.Do(c.leave)
	return c.Conn.Close()
}

// admit counts a connection; nil: there are too many, or its place is gone.
func (d *doors) admit(o *door, c net.Conn) *conn {
	var from netip.Addr
	if t, ok := c.RemoteAddr().(*net.TCPAddr); ok {
		from = t.AddrPort().Addr().Unmap()
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if o.gone || d.total >= maxConns || d.from[from] >= maxFrom {
		return nil
	}
	d.total++
	d.from[from]++
	in := &conn{Conn: c}
	o.conns[in] = true
	in.leave = func() {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.total--
		if d.from[from]--; d.from[from] <= 0 {
			delete(d.from, from)
		}
		delete(o.conns, in)
	}
	return in
}

// hangUp ends the connections of a place that is gone.
func (d *doors) hangUp(o *door) {
	d.mu.Lock()
	var all []*conn
	for c := range o.conns {
		all = append(all, c)
	}
	d.mu.Unlock()
	for _, c := range all {
		c.Close()
	}
}

func (d *doors) Accept() (net.Conn, error) {
	select {
	case c := <-d.conns:
		return c, nil
	case <-d.closed:
		return nil, net.ErrClosed
	}
}

// Close closes the listeners. The connections go on: http.Server ends them.
func (d *doors) Close() error {
	d.once.Do(func() {
		close(d.closed)
		d.mu.Lock()
		defer d.mu.Unlock()
		for p, o := range d.open {
			o.Close()
			delete(d.open, p)
		}
	})
	return nil
}

func (d *doors) Addr() net.Addr { return &net.TCPAddr{Port: d.port} }

// kernelAddrs are the interfaces' addresses, by index, without those the kernel still tries out.
func kernelAddrs() (map[int][]netip.Addr, error) {
	data, err := syscall.NetlinkRIB(syscall.RTM_GETADDR, syscall.AF_UNSPEC)
	if err != nil {
		return nil, err
	}
	msgs, err := syscall.ParseNetlinkMessage(data)
	if err != nil {
		return nil, err
	}
	out := map[int][]netip.Addr{}
	for i := range msgs {
		m := &msgs[i]
		if m.Header.Type != syscall.RTM_NEWADDR || len(m.Data) < syscall.SizeofIfAddrmsg {
			continue
		}
		const tentative, dadFailed = 0x40, 0x08
		if m.Data[2]&(tentative|dadFailed) != 0 { // ifa_flags
			continue
		}
		index := int(binary.NativeEndian.Uint32(m.Data[4:8]))
		attrs, err := syscall.ParseNetlinkRouteAttr(m)
		if err != nil {
			continue
		}
		var addr netip.Addr
		for _, a := range attrs { // IFA_LOCAL is the own end of a point-to-point link, IFA_ADDRESS then the other
			if v, ok := netip.AddrFromSlice(a.Value); ok && (a.Attr.Type == syscall.IFA_LOCAL || a.Attr.Type == syscall.IFA_ADDRESS && !addr.IsValid()) {
				addr = v
			}
		}
		if addr.IsValid() {
			out[index] = append(out[index], addr)
		}
	}
	return out, nil
}
