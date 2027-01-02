package usbport

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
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
	if _, err := os.Stat(RunDir); err != nil { // the package makes it at boot
		if err := os.MkdirAll(RunDir, 0o755); err != nil {
			return nil, err
		}
		if err := os.Chmod(RunDir, 0o755); err != nil { // not cut by the umask: segapd reads here
			return nil, err
		}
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

// apart runs this command again in a session of its own, when it was typed on a terminal: `down` ends every program on the
// console, which can be the shell it was typed in, a sudo around it (which takes its command along) and the command itself.
// again is false when this is the process to do the work.
func apart(tty string) (again bool, err error) {
	on := ttyOf("self") != 0
	for fd := 0; fd < 3; fd++ {
		to, _ := os.Readlink("/proc/self/fd/" + strconv.Itoa(fd))
		on = on || to == tty
	}
	if !on {
		// Whoever reads the output may be gone before the work is done.
		signal.Ignore(syscall.SIGPIPE, syscall.SIGHUP)
		return false, nil
	}
	// The output comes through a pipe: the new process must not have the terminal open.
	out := struct{ io.Writer }{os.Stderr}
	c := &exec.Cmd{Path: "/proc/self/exe", Args: os.Args, Stdout: out, Stderr: out, SysProcAttr: &syscall.SysProcAttr{Setsid: true}}
	if err := c.Run(); err != nil {
		if exit := (*exec.ExitError)(nil); errors.As(err, &exit) {
			return true, errTold
		}
		return true, err
	}
	return true, nil
}

// ttyOf is the number of a process's controlling terminal, 0 for none.
func ttyOf(pid string) uint64 {
	data, _ := os.ReadFile("/proc/" + pid + "/stat")
	// "<pid> (<name, with anything in it>) <state> <parent> <group> <session> <tty> ..."
	f := strings.Fields(string(data[strings.LastIndexByte(string(data), ')')+1:]))
	if len(f) < 5 {
		return 0
	}
	n, _ := strconv.ParseInt(f[4], 10, 64)
	return uint64(uint32(n))
}

// freeTTY ends the programs that have path open, a shell somebody left logged in among them, and says who stays.
func freeTTY(path string) string {
	var tty syscall.Stat_t
	_ = syscall.Stat(path, &tty)
	holds := func(pid, to string) bool {
		return to == path || to == "/dev/tty" && tty.Rdev != 0 && ttyOf(pid) == uint64(tty.Rdev)
	}
	for i := 0; ; i++ {
		var who []string
		dirs, _ := filepath.Glob("/proc/[0-9]*/fd")
		for _, d := range dirs {
			fds, _ := os.ReadDir(d)
			for _, fd := range fds {
				to, err := os.Readlink(d + "/" + fd.Name())
				if num := strings.Split(d, "/")[2]; err == nil && holds(num, to) {
					pid, _ := strconv.Atoi(num)
					name, _ := os.ReadFile("/proc/" + num + "/comm")
					who = append(who, strings.TrimSpace(string(name)))
					if pid != os.Getpid() { // it can't free itself, but must not say that it is free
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
	var alive time.Time
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		if now := time.Now(); now.Sub(alive) >= 5*time.Second {
			notify("WATCHDOG=1")
			alive = now
		}
		w.tick()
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
// watcher still looks every minute.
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
	// The unit leaves the terminal as the last program had it, which may have been killed.
	old.Cflag = old.Cflag&^(syscall.CSIZE|syscall.PARENB) | syscall.CS8 | syscall.CREAD | syscall.CLOCAL
	raw := old
	raw.Iflag, raw.Oflag, raw.Lflag = 0, 0, 0
	old.Iflag = syscall.ICRNL | syscall.IXON
	old.Oflag = syscall.OPOST | syscall.ONLCR
	old.Lflag = syscall.ISIG | syscall.ICANON | syscall.IEXTEN | syscall.ECHO | syscall.ECHOE | syscall.ECHOK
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
