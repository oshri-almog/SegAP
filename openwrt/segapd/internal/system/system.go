// Package system is the real side of segapd: commands (uci, ubus, ip, nft, wifi, fw4, dnsmasq) and files. Everything
// goes through the System interface so the engine can be tested with a fake.
package system

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// System is how segapd touches the router.
type System interface {
	// Query runs a read-only command and returns its stdout.
	Query(argv ...string) (string, error)
	// Exec runs a command that changes something; the error carries its output.
	Exec(argv ...string) error
	// ExecInput is Exec with stdin.
	ExecInput(stdin string, argv ...string) error
	ReadFile(path string) ([]byte, error)
	// WriteFile replaces a file (atomically for regular files; /proc and /sys are written in place).
	WriteFile(path string, data []byte) error
	// Remove deletes a file; a missing file is not an error.
	Remove(path string) error
	// ListDir lists the names in a directory; a missing directory is an empty list.
	ListDir(path string) ([]string, error)
	// MkdirAll creates a directory and its parents.
	MkdirAll(path string) error
	// Spawn starts a command in the background (its own session, no stdio) and returns its pid without waiting
	// for it: a DHCP client, a ping.
	Spawn(argv ...string) (int, error)
	// SpawnLow is Spawn at a lower CPU priority: Tailscale, whose sign-in keeps a small router busy for a minute.
	SpawnLow(argv ...string) (int, error)
	// Readlink is a symlink's target (/sys/class/net/<dev> -> its device path).
	Readlink(path string) (string, error)
	// TcDrop reports whether SegAP's filter against forwarding between devices is on the interface dev (tcdrop.go).
	TcDrop(dev string) (bool, error)
	// SetTcDrop puts that filter on dev, or takes it off. ErrNoTc: the kernel can't.
	SetTcDrop(dev string, on bool) error
}

// Real runs on the router.
type Real struct {
	Timeout time.Duration
	// Private are more path prefixes ("/run/segap/") whose files only root may read.
	Private []string
	// SyncDir: a settings file's folder is synced after the file is replaced, so that a power cut can't bring the old
	// one back (needed on ext4; the routers' flash filesystems keep the order).
	SyncDir bool
}

func (r Real) timeout() time.Duration {
	if r.Timeout > 0 {
		return r.Timeout
	}
	return 60 * time.Second
}

// run executes argv. Children that keep stdout open (a daemon started by a script) are waited for at most 5 s.
func (r Real) run(stdin string, argv []string, combined bool) ([]byte, []byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), r.timeout())
	defer cancel()
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.WaitDelay = 5 * time.Second
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	cmd.Stdout = &out
	if combined {
		cmd.Stderr = &out
	} else {
		cmd.Stderr = &errb
	}
	err := cmd.Run()
	return out.Bytes(), errb.Bytes(), err
}

func (r Real) Query(argv ...string) (string, error) {
	out, stderr, err := r.run("", argv, false)
	if err != nil {
		return string(out), fmt.Errorf("%s: %v: %s", strings.Join(argv, " "), err, strings.TrimSpace(string(stderr)))
	}
	return string(out), nil
}

func (r Real) Exec(argv ...string) error { return r.ExecInput("", argv...) }

func (r Real) ExecInput(stdin string, argv ...string) error {
	out, _, err := r.run(stdin, argv, true)
	if err != nil {
		return fmt.Errorf("%s: %v: %s", strings.Join(argv, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (Real) ReadFile(path string) ([]byte, error) { return os.ReadFile(path) }

func writeSync(path string, data []byte, mode os.FileMode, flush bool) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil && flush {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
}

func (r Real) WriteFile(path string, data []byte) error {
	if strings.HasPrefix(path, "/proc/") || strings.HasPrefix(path, "/sys/") {
		return os.WriteFile(path, data, 0o644)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	// /etc/segap holds the Wi-Fi passwords and the Tailscale logins, /var/run/segap the Tailscale nodes' run files
	// (a one-off auth key among them): root only. The rest (the dnsmasq drop-in, the nft file, state) must stay
	// readable by the daemons that use it.
	mode := os.FileMode(0o644)
	if strings.HasPrefix(path, "/etc/segap/") || strings.HasPrefix(path, "/var/run/segap/") {
		mode = 0o600
	}
	for _, p := range r.Private {
		if strings.HasPrefix(path, p) {
			mode = 0o600
		}
	}
	// hostapd's password and VLAN lists: hostapd runs as the user network (as root on an older OpenWrt).
	gid := -1
	if strings.HasPrefix(path, "/etc/segap-wifi/") {
		mode = 0o600
		if gid = groupID("network"); gid >= 0 {
			mode = 0o640
		}
	}
	tmp := path + ".tmp"
	// The settings are on the flash before they replace the old ones: a power cut would leave an empty file otherwise.
	settings := strings.HasPrefix(path, "/etc/segap/")
	if err := writeSync(tmp, data, mode, settings); err != nil {
		return err
	}
	if gid >= 0 {
		if err := os.Chown(tmp, 0, gid); err != nil {
			return err
		}
	}
	if err := os.Chmod(tmp, mode); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	if settings && r.SyncDir {
		return syncDir(filepath.Dir(path))
	}
	return nil
}

func syncDir(path string) error {
	d, err := os.Open(path)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// groupID is a group's number from /etc/group, -1 when there is none.
func groupID(name string) int {
	data, err := os.ReadFile("/etc/group")
	if err != nil {
		return -1
	}
	for _, l := range strings.Split(string(data), "\n") {
		if f := strings.Split(l, ":"); len(f) >= 3 && f[0] == name {
			if id, err := strconv.Atoi(f[2]); err == nil {
				return id
			}
		}
	}
	return -1
}

func (Real) Remove(path string) error {
	err := os.Remove(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

func (Real) ListDir(path string) ([]string, error) {
	entries, err := os.ReadDir(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	return names, nil
}

func (Real) MkdirAll(path string) error { return os.MkdirAll(path, 0o755) }

func (Real) Readlink(path string) (string, error) { return os.Readlink(path) }

func (Real) Spawn(argv ...string) (int, error) {
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return 0, fmt.Errorf("%s: %v", strings.Join(argv, " "), err)
	}
	go func() { _ = cmd.Wait() }() // reaped here; a daemonizing child (udhcpc -b) goes on by itself
	return cmd.Process.Pid, nil
}

// Exists reports whether path exists (through ListDir of its parent, so fakes work too).
func Exists(s System, path string) bool {
	names, _ := s.ListDir(filepath.Dir(path))
	base := filepath.Base(path)
	for _, n := range names {
		if n == base {
			return true
		}
	}
	return false
}

// IsNotExist reports whether err means a missing file.
func IsNotExist(err error) bool { return errors.Is(err, fs.ErrNotExist) }

// Logged logs every change (commands and file writes) before passing it on; reads are not logged.
type Logged struct {
	System
	Logf func(format string, a ...any)
}

func (l Logged) Exec(argv ...string) error {
	l.Logf("run: %s", ShellLine(argv))
	return l.System.Exec(argv...)
}

func (l Logged) ExecInput(stdin string, argv ...string) error {
	l.Logf("run: %s (%d input lines)", ShellLine(argv), strings.Count(stdin, "\n"))
	return l.System.ExecInput(stdin, argv...)
}

// Beating calls Beat when a command begins and ends, and every BeatEvery while it runs. Work that gets on, however
// slowly, is told apart from a hang that way: every command ends after Real.Timeout.
type Beating struct {
	System
	Beat func()
}

// BeatEvery is how often Beating calls Beat during a command.
var BeatEvery = 5 * time.Second

// during calls Beat until the function it returns is called.
func (b Beating) during() func() {
	b.Beat()
	done := make(chan struct{})
	t := time.NewTicker(BeatEvery)
	go func() {
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				b.Beat()
			}
		}
	}()
	return func() {
		close(done)
		b.Beat()
	}
}

func (b Beating) Query(argv ...string) (string, error) {
	defer b.during()()
	return b.System.Query(argv...)
}

func (b Beating) Exec(argv ...string) error {
	defer b.during()()
	return b.System.Exec(argv...)
}

func (b Beating) ExecInput(stdin string, argv ...string) error {
	defer b.during()()
	return b.System.ExecInput(stdin, argv...)
}

// SpawnLow forks from a thread at the lower priority, which the child and all its threads inherit.
func (r Real) SpawnLow(argv ...string) (int, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if syscall.Setpriority(syscall.PRIO_PROCESS, 0, lowNice) == nil {
		defer func() { _ = syscall.Setpriority(syscall.PRIO_PROCESS, 0, 0) }()
	}
	return r.Spawn(argv...)
}

// lowNice is the nice value of SpawnLow's commands.
const lowNice = 10

func (l Logged) SpawnLow(argv ...string) (int, error) {
	l.Logf("run: %s &", ShellLine(argv))
	return l.System.SpawnLow(argv...)
}

func (l Logged) Spawn(argv ...string) (int, error) {
	l.Logf("run: %s &", ShellLine(argv))
	return l.System.Spawn(argv...)
}

func (l Logged) SetTcDrop(dev string, on bool) error {
	l.Logf("filter against forwarding between devices on %s: %v", dev, on)
	return l.System.SetTcDrop(dev, on)
}

func (l Logged) WriteFile(path string, data []byte) error {
	if strings.HasPrefix(path, "/proc/") || strings.HasPrefix(path, "/sys/") {
		l.Logf("write: %s = %s", path, strings.TrimSpace(string(data)))
	} else {
		l.Logf("write: %s (%d bytes)", path, len(data))
	}
	return l.System.WriteFile(path, data)
}

// Base is what is under the wrappers of this package.
func Base(s System) System {
	for {
		switch x := s.(type) {
		case Logged:
			s = x.System
		case Beating:
			s = x.System
		default:
			return s
		}
	}
}
