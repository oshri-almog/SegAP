package wifi

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"syscall"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// portTap is a tap on real interfaces: a packet socket for each port.
type portTap struct {
	ports []tapPort
	plan  []render.Port
}

type tapPort struct {
	name    string
	fd, idx int
}

const etherAll = 3

// tapFilter lets ARP and DHCP through; the kernel drops the rest before it is copied.
var tapFilter = func() []syscall.SockFilter {
	const (
		loadHalf, loadByte = syscall.BPF_LD | syscall.BPF_H | syscall.BPF_ABS, syscall.BPF_LD | syscall.BPF_B | syscall.BPF_ABS
		equal, anyBit      = syscall.BPF_JMP | syscall.BPF_JEQ | syscall.BPF_K, syscall.BPF_JMP | syscall.BPF_JSET | syscall.BPF_K
	)
	return []syscall.SockFilter{
		{Code: loadHalf, K: 12},
		{Code: equal, Jt: 10, K: 0x0806}, // ARP: to the end
		{Code: equal, Jf: 8, K: 0x0800},
		{Code: loadByte, K: 23},
		{Code: equal, Jf: 6, K: 17}, // UDP
		{Code: loadHalf, K: 20},
		{Code: anyBit, Jt: 4, K: 0x1fff}, // a later fragment has no ports
		{Code: syscall.BPF_LDX | syscall.BPF_B | syscall.BPF_MSH, K: 14},
		{Code: syscall.BPF_LD | syscall.BPF_H | syscall.BPF_IND, K: 14}, // the sender's port
		{Code: equal, Jt: 2, K: 67},
		{Code: equal, Jt: 1, K: 68},
		{Code: syscall.BPF_RET | syscall.BPF_K, K: 0},
		{Code: syscall.BPF_RET | syscall.BPF_K, K: 2048},
	}
}()

func openTap(ports []render.Port) (tap, map[string]side, error) {
	t := &portTap{plan: ports}
	sides, err := t.sides()
	if err != nil {
		return nil, nil, err
	}
	for _, p := range ports {
		fd, idx, err := openPort(p.Name)
		if err != nil {
			t.close()
			return nil, nil, fmt.Errorf("%s: %w", p.Name, err)
		}
		t.ports = append(t.ports, tapPort{p.Name, fd, idx})
	}
	return t, sides, nil
}

func (t *portTap) sides() (map[string]side, error) {
	out := map[string]side{}
	for _, p := range t.plan {
		s, err := sideOf(p.Bridge)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", p.Name, err)
		}
		out[p.Name] = s
	}
	return out, nil
}

func sideOf(name string) (s side, err error) {
	bridge, err := net.InterfaceByName(name)
	if err != nil {
		return s, err
	}
	copy(s.mac[:], bridge.HardwareAddr)
	addrs, err := bridge.Addrs()
	if err != nil {
		return s, err
	}
	for _, a := range addrs {
		if n, err := netip.ParsePrefix(a.String()); err == nil && n.Addr().Is4() {
			s.net = n
			break
		}
	}
	if !s.net.IsValid() {
		return s, errors.New(name + " has no address")
	}
	return s, nil
}

func openPort(name string) (fd, idx int, err error) {
	port, err := net.InterfaceByName(name)
	if err != nil {
		return 0, 0, err
	}
	// With protocol 0 nothing arrives until the filter is there and the socket is bound to the port.
	fd, err = syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC|syscall.SOCK_NONBLOCK, 0)
	if err != nil {
		return 0, 0, err
	}
	if err = syscall.AttachLsf(fd, tapFilter); err == nil {
		err = syscall.Bind(fd, &syscall.SockaddrLinklayer{Protocol: network16(etherAll), Ifindex: port.Index})
	}
	if err != nil {
		_ = syscall.Close(fd)
	}
	return fd, port.Index, err
}

func network16(v uint16) uint16 {
	return binary.NativeEndian.Uint16(binary.BigEndian.AppendUint16(nil, v))
}

func (t *portTap) next() (tapFrame, bool) {
	buf := make([]byte, 2048)
	for _, p := range t.ports {
		n, from, err := syscall.Recvfrom(p.fd, buf, 0)
		if err != nil || n <= 0 {
			continue // nothing there, or the port is gone
		}
		a, _ := from.(*syscall.SockaddrLinklayer)
		return tapFrame{port: p.name, out: a != nil && a.Pkttype == syscall.PACKET_OUTGOING, data: buf[:n]}, true
	}
	return tapFrame{}, false
}

func (t *portTap) send(port string, frame []byte) error {
	for _, p := range t.ports {
		if p.name == port {
			return syscall.Sendto(p.fd, frame, 0, &syscall.SockaddrLinklayer{Protocol: network16(etherARP), Ifindex: p.idx, Halen: 6})
		}
	}
	return errors.New("no such port")
}

func (t *portTap) close() {
	for _, p := range t.ports {
		_ = syscall.Close(p.fd)
	}
	t.ports = nil
}
