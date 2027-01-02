package usb

import (
	"fmt"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// A board behind a USB hub (GL-AR300M: every board, its port is one) that restarts sometimes never comes back: the
// hub's translator for full-speed devices hangs, the kernel gives up ("unable to enumerate USB device") and only a
// restart of the router helped. When a board stays away while its port says something is plugged in, SegAP resets the
// translator and the port: a hub request, the hub's other ports (the USB storage) keep working.

const (
	portResetAfter = 25 * time.Second // a restarting board is back on USB within a few seconds
	portResetEvery = 40 * time.Second
	portResetTries = 3
	portEmptyTries = 6 // the port also says empty for a moment while the kernel itself powers it off and on
)

// While a board is away the kernel asks it for its descriptor with a shorter timeout: with its own 5 s it holds the hub
// for 2 to 4 minutes before it gives up and the reset can go through, longer than a unit waits for a change's confirm.
// A device that works answers within milliseconds.
const (
	descTimeout     = "/sys/module/usbcore/parameters/initial_descriptor_timeout"
	descTimeoutMs   = "1000"
	descTimeoutOrig = "5000"
	descTimeoutFor  = 5 * time.Minute
)

// quickEnumeration shortens the kernel's timeout ([on]) or gives its own value back.
func (m *Manager) quickEnumeration(on bool) {
	if on == (m.descOrig != "") {
		return
	}
	if !on {
		_ = m.write(descTimeout, m.descOrig)
		m.descOrig = ""
		return
	}
	v := m.readSysctl(descTimeout)
	if v == "" {
		return // no such setting
	}
	if v == descTimeoutMs { // left by a segapd that was killed
		v = descTimeoutOrig
	}
	if m.write(descTimeout, descTimeoutMs) == nil {
		m.descOrig = v
	}
}

// lostBoard is a board seen on a hub's port, and since when it is away.
type lostBoard struct {
	dev   string // its sysfs device then (1-1.2: port 2 of the hub 1-1)
	since time.Time
	tried time.Time
	tries int  // resets, and asks not answered yet
	empty int  // times its port said nothing is plugged in
	busy  bool // a reset is on its way: the hub answers only once the kernel gave up, up to 2 min
}

// hubPort splits a sysfs device behind a hub: "1-1.2" is port 2 of the hub "1-1". A root port has no hub to ask.
func hubPort(dev string) (hub string, port int, ok bool) {
	i := strings.LastIndex(dev, ".")
	if i < 0 {
		return "", 0, false
	}
	port, err := strconv.Atoi(dev[i+1:])
	return dev[:i], port, err == nil && port > 0
}

// hubPorts follows the boards' ports and resets the one of a board that doesn't come back.
func (m *Manager) hubPorts(now time.Time) {
	if m.ResetPort == nil {
		return
	}
	for _, b := range m.scan.Boards {
		if _, _, ok := hubPort(b.Dev); ok && !b.Foreign {
			m.lost[b.Serial] = lostBoard{dev: b.Dev}
		} else {
			delete(m.lost, b.Serial)
		}
	}
	away := false
	defer func() { m.quickEnumeration(away) }()
	for serial, l := range m.lost {
		if m.scan.Board(serial) != nil {
			continue
		}
		if system.Exists(m.Sys, SysUSB+"/"+l.dev+"/idVendor") {
			delete(m.lost, serial) // something else is on its port
			continue
		}
		if l.since.IsZero() {
			l.since = now
		}
		away = away || now.Sub(l.since) < descTimeoutFor
		if !l.busy && now.Sub(l.since) >= portResetAfter && l.tries < portResetTries && (l.tried.IsZero() || now.Sub(l.tried) >= portResetEvery) {
			l.busy = true
			l.tries++
			l.tried = now
			hub, port, _ := hubPort(l.dev)
			node := usbNode(m.Sys, hub)
			m.Go(func() {
				reset, err := m.ResetPort(node, port)
				m.mu.Lock()
				if c, ok := m.lost[serial]; ok && c.dev == l.dev && c.since.Equal(l.since) {
					c.busy = false
					m.lost[serial] = c
				}
				m.mu.Unlock()
				switch {
				case err != nil:
					m.Logf("usb board %s: resetting its port (%s): %v", serial, l.dev, err)
				case reset:
					m.Logf("usb board %s did not come back: reset its port (%s)", serial, l.dev)
				default: // nothing is plugged in there: not a try, and unplugged when it keeps saying so
					m.mu.Lock()
					if c, ok := m.lost[serial]; ok && c.dev == l.dev && c.since.Equal(l.since) {
						c.tries--
						c.empty++
						if m.lost[serial] = c; c.empty >= portEmptyTries {
							delete(m.lost, serial)
						}
					}
					m.mu.Unlock()
				}
			})
		}
		m.lost[serial] = l
	}
}

// usbNode is the device node of a sysfs USB device (/dev/bus/usb/001/002), "" when it is gone.
func usbNode(s system.System, dev string) string {
	bus, err1 := strconv.Atoi(readTrim(s, SysUSB+"/"+dev+"/busnum"))
	num, err2 := strconv.Atoi(readTrim(s, SysUSB+"/"+dev+"/devnum"))
	if err1 != nil || err2 != nil {
		return ""
	}
	return fmt.Sprintf("/dev/bus/usb/%03d/%03d", bus, num)
}

// usbControl is struct usbdevfs_ctrltransfer.
type usbControl struct {
	typ, req             uint8
	value, index, length uint16
	timeout              uint32 // ms
	data                 unsafe.Pointer
}

// resetHubPort resets the translator and port [port] of the hub at [node], when something is plugged in there.
func resetHubPort(node string, port int) (bool, error) {
	if node == "" {
		return false, fmt.Errorf("its hub is gone")
	}
	f, err := os.OpenFile(node, os.O_RDWR, 0)
	if err != nil {
		return false, err
	}
	defer f.Close()
	call := func(typ, req uint8, value, index uint16, buf []byte) error {
		c := &usbControl{typ: typ, req: req, value: value, index: index, length: uint16(len(buf)), timeout: 2000}
		if len(buf) > 0 {
			c.data = unsafe.Pointer(&buf[0])
		}
		// USBDEVFS_CONTROL, _IOWR('U', 0, struct usbdevfs_ctrltransfer): the same on every architecture built for
		_, _, e := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), 0xC0005500|unsafe.Sizeof(*c)<<16, uintptr(unsafe.Pointer(c)))
		runtime.KeepAlive(c)
		if e != 0 {
			return e
		}
		return nil
	}
	const (
		get, clear, set      = 0, 1, 3 // GET_STATUS, CLEAR_FEATURE, SET_FEATURE
		resetTT              = 9
		portOut, portIn      = 0x23, 0xA3 // class requests to a port
		portPower            = 8
		connected       byte = 1
	)
	st := make([]byte, 4)
	if err := call(portIn, get, 0, uint16(port), st); err != nil {
		return false, err
	}
	if st[0]&connected == 0 {
		return false, nil
	}
	_ = call(portOut, resetTT, 0, 1, nil) // a hub with a translator per port refuses port 1's for the others: the port's power is what counts then
	if err := call(portOut, clear, portPower, uint16(port), nil); err != nil {
		return false, err
	}
	time.Sleep(800 * time.Millisecond)
	return true, call(portOut, set, portPower, uint16(port), nil)
}
