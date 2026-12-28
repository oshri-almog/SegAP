package usbport

import (
	"errors"
	"fmt"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func umask(m int) { syscall.Umask(m) }

// execute becomes argv.
func execute(argv []string) error { return syscall.Exec(argv[0], argv, os.Environ()) }

// fileLock is the one lock of all processes that change the port.
func fileLock(wait time.Duration) (func(), error) {
	if err := os.MkdirAll(RunDir, 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(lockFile, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	for end := time.Now().Add(wait); ; time.Sleep(100 * time.Millisecond) {
		err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() { f.Close() }, nil
		}
		if time.Now().After(end) {
			f.Close()
			return nil, errors.New("the USB port is being changed right now: try again")
		}
	}
}

func poke(ip string) {
	c, err := net.DialTimeout("udp4", net.JoinHostPort(ip, "9"), time.Second)
	if err != nil {
		return
	}
	defer c.Close()
	_ = bindTo(c.(*net.UDPConn), Dev)
	_, _ = c.Write([]byte{0})
}

func bindTo(c *net.UDPConn, dev string) error {
	raw, err := c.SyscallConn()
	if err != nil {
		return err
	}
	var e error
	err = raw.Control(func(fd uintptr) {
		e = syscall.SetsockoptString(int(fd), syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, dev)
	})
	return errors.Join(err, e)
}

// freeTTY ends the programs that have path open, a shell somebody left logged in among them, and says who stays.
func freeTTY(path string) string {
	for i := 0; ; i++ {
		var who []string
		dirs, _ := filepath.Glob("/proc/[0-9]*/fd")
		for _, d := range dirs {
			fds, _ := os.ReadDir(d)
			for _, fd := range fds {
				if to, err := os.Readlink(d + "/" + fd.Name()); err == nil && to == path {
					pid, _ := strconv.Atoi(strings.Split(d, "/")[2])
					if pid != os.Getpid() {
						name, _ := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/comm")
						who = append(who, strings.TrimSpace(string(name)))
						_ = syscall.Kill(pid, map[bool]syscall.Signal{true: syscall.SIGHUP, false: syscall.SIGKILL}[i == 0])
					}
					break
				}
			}
		}
		if len(who) == 0 {
			return ""
		}
		if i == 10 {
			return strings.Join(who, ", ")
		}
		time.Sleep(300 * time.Millisecond)
	}
}

// ---------------------------------------------------------------- the watcher's loop

// watch runs the watcher until systemd stops it.
func (p *Port) watch() error {
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	nft := listen(syscall.NETLINK_NETFILTER, 1<<(7-1)) // NFNLGRP_NFTABLES
	net := listen(syscall.NETLINK_ROUTE, 0x10|0x40)    // RTMGRP_IPV4_IFADDR, RTMGRP_IPV4_ROUTE
	// Ready before the first lock: `set` holds that while it makes sure that this runs.
	notify("READY=1")
	// The sign of life also comes while a command runs: a change takes some seconds.
	p.Sys = system.Beating{System: p.Sys, Beat: func() { notify("WATCHDOG=1") }}
	w := &watcher{p: p}
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		notify("WATCHDOG=1")
		w.step()
		select {
		case <-stop:
			return nil
		case <-nft:
			w.nft = true
		case <-net:
			w.net = true
		case <-t.C:
		}
	}
}

// notify tells systemd.
func notify(text string) {
	name := os.Getenv("NOTIFY_SOCKET")
	if name == "" {
		return
	}
	if c, err := net.DialUnix("unixgram", nil, &net.UnixAddr{Name: name, Net: "unixgram"}); err == nil {
		_, _ = c.Write([]byte(text))
		c.Close()
	}
}

// listen says when the kernel reports a change of groups; what changed is looked up anew anyway. Without it (nil) the
// watcher still looks every half minute.
func listen(proto int, groups uint32) <-chan struct{} {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, proto)
	if err != nil {
		return nil
	}
	if err := syscall.Bind(fd, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK, Groups: groups}); err != nil {
		syscall.Close(fd)
		return nil
	}
	ch := make(chan struct{}, 1)
	go func() {
		buf := make([]byte, 16384)
		for {
			// A full buffer (ENOBUFS) is a change as well.
			if _, _, err := syscall.Recvfrom(fd, buf, 0); err != nil && err != syscall.ENOBUFS && err != syscall.EINTR {
				return
			}
			select {
			case ch <- struct{}{}:
			default:
			}
			time.Sleep(200 * time.Millisecond) // a table comes as many messages
		}
	}()
	return ch
}

// ---------------------------------------------------------------- the console's terminal

type stdio struct{}

func (stdio) Read(b []byte) (int, error)  { return syscall.Read(0, b) }
func (stdio) Write(b []byte) (int, error) { return os.Stdout.Write(b) }

// runConsole answers on standard input, which its unit makes the USB terminal.
func (p *Port) runConsole() error {
	var old syscall.Termios
	if err := termios(syscall.TCGETS, &old); err != nil {
		return fmt.Errorf("the console needs a terminal: %w", err)
	}
	raw := old
	raw.Iflag &^= syscall.IGNBRK | syscall.BRKINT | syscall.PARMRK | syscall.ISTRIP | syscall.INLCR | syscall.IGNCR | syscall.ICRNL |
		syscall.IXON | syscall.IXOFF
	raw.Oflag &^= syscall.OPOST
	raw.Lflag &^= syscall.ECHO | syscall.ECHONL | syscall.ICANON | syscall.ISIG | syscall.IEXTEN
	raw.Cflag &^= syscall.CSIZE | syscall.PARENB
	raw.Cflag |= syscall.CS8 | syscall.CREAD | syscall.CLOCAL
	raw.Cc[syscall.VMIN], raw.Cc[syscall.VTIME] = 1, 0
	if err := termios(syscall.TCSETS, &raw); err != nil {
		return err
	}
	err := p.console(stdio{})
	if !errors.Is(err, errLogin) {
		p.Logf("usb console: the cable or the program at the other end is gone")
		return nil // systemd starts it again
	}
	_ = termios(syscall.TCSETS, &old)
	agetty := p.which([]string{"/sbin/agetty", "/usr/sbin/agetty"})
	if agetty == "" {
		return errors.New("the program agetty is missing")
	}
	_ = os.Setenv("TERM", "vt220")
	// Who leaves the prompt alone for a minute gives the console back.
	return execute([]string{agetty, "--noclear", "--keep-baud", "--timeout", "60", "115200", "-", "vt220"})
}

func termios(req uintptr, t *syscall.Termios) error {
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, 0, req, uintptr(unsafe.Pointer(t))); e != 0 {
		return e
	}
	return nil
}
