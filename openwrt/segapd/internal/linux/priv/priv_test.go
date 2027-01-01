package priv

import (
	"encoding/json"
	"errors"
	"io/fs"
	"slices"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/roothelper"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// helper notes what it is asked.
type helper struct {
	asked  []string
	answer string
	err    error
	down   int // so many tries find no socket
}

func (h *helper) Do(action string, params json.RawMessage) (json.RawMessage, error) {
	if h.down > 0 {
		h.down--
		return nil, roothelper.ErrNoSocket
	}
	q := action
	if len(params) > 0 {
		q += " " + string(params)
	}
	h.asked = append(h.asked, q)
	return json.RawMessage(h.answer), h.err
}

// shut is a device whose files can't be read.
type shut struct {
	*system.Fake
	files map[string]bool
}

func (s shut) ReadFile(path string) ([]byte, error) {
	if s.files[path] {
		return nil, &fs.PathError{Op: "open", Path: path, Err: fs.ErrPermission}
	}
	return s.Fake.ReadFile(path)
}

func rig() (*System, *helper, shut) {
	f, h := shut{system.NewFake(), map[string]bool{}}, &helper{answer: "{}"}
	now := time.Unix(1800000000, 0)
	p := &System{System: f, root: h, soon: h}
	p.now = func() time.Time { return now }
	p.sleep = func(d time.Duration) { now = now.Add(d) }
	return p, h, f
}

func TestWhatGoesToTheHelper(t *testing.T) {
	p, h, f := rig()
	for _, x := range []struct {
		do    func() error
		asked string
		call  string
	}{
		{func() error { return p.Exec("systemctl", "restart", "segap-dnsmasq@dns.service") }, `unit {"unit":"dns","do":"restart"}`, ""},
		{func() error { return p.Exec("systemctl", "stop", "--no-block", "segap-hostapd@2g.service") }, `unit {"unit":"ap-2g","do":"stop"}`, ""},
		{func() error { return p.Exec("systemctl", "kill", "-s", "KILL", "segap-hostapd@5g.service") }, `unit {"unit":"ap-5g","do":"kill"}`, ""},
		{func() error { return p.Exec("systemctl", "reset-failed", "segap-hostapd@5g.service") }, `unit {"unit":"ap-5g","do":"reset"}`, ""},
		{func() error { return p.Exec("nmcli", "device", "set", "segap-2g", "managed", "no") }, `unmanage {"ifname":"segap-2g"}`, ""},
		{func() error { return p.WriteFile("/sys/bus/usb/drivers/rtl8192cu/unbind", []byte("1-1.3:1.0")) },
			`adapter {"interface":"1-1.3:1.0","driver":"rtl8192cu","do":"unbind"}`, ""},
		{func() error { return host.HoldRadio(p, "02:00:00:00:00:0A", true) }, `radio {"mac":"02:00:00:00:00:0a","hold":true}`, ""},
		{func() error { return host.HoldBoards(p, nil) }, `boards {"serials":[]}`, ""},
		{func() error { return host.ReleaseHeld(system.Logged{System: p, Logf: t.Logf}) }, "release", ""},
		{func() error { return host.SystemdOn(system.Beating{System: p, Beat: func() {}}) }, "networkd_on", ""},
		{func() error { return host.SystemdOff(p) }, "networkd_off", ""},
		// With its own rights.
		{func() error { return p.Exec("systemctl", "stop", "ssh.service") }, "", "systemctl stop ssh.service"},
		{func() error { return p.Exec("ip", "link", "set", "dev", "eth0", "up") }, "", "ip link set dev eth0 up"},
		{func() error { return p.WriteFile("/sys/class/net/segap-2g-v1/brport/hairpin_mode", []byte("1")) }, "",
			"ip link set dev segap-2g-v1 type bridge_slave hairpin on"},
		{func() error { return p.WriteFile("/sys/class/net/segap-2g-v1/brport/isolated", []byte("0\n")) }, "",
			"ip link set dev segap-2g-v1 type bridge_slave isolated off"},
		{func() error { return p.WriteFile("/proc/sys/net/ipv4/ip_forward", []byte("1")) }, "", "echo 1 > /proc/sys/net/ipv4/ip_forward"},
	} {
		h.asked, f.Calls = nil, nil
		if err := x.do(); err != nil {
			t.Error(err)
		}
		var asked, calls []string
		if x.asked != "" {
			asked = []string{x.asked}
		}
		if x.call != "" {
			calls = []string{x.call}
		}
		if !slices.Equal(h.asked, asked) || !slices.Equal(f.Calls, calls) {
			t.Errorf("want %q %q: %q %q", x.asked, x.call, h.asked, f.Calls)
		}
	}
	if err := p.WriteFile("/sys/class/net/x/brport/isolated", []byte("2")); err == nil {
		t.Error("a value that isn't one")
	}
	if !platform.Unprivileged(system.Beating{System: system.Logged{System: p}}) || platform.Unprivileged(system.Real{}) || platform.Unprivileged(f) {
		t.Error("who asks the helper")
	}
}

func TestTheHelpersErrors(t *testing.T) {
	p, h, _ := rig()
	h.err = &roothelper.Error{Code: roothelper.CodeBeside, Message: "x", Program: "systemd-networkd", Fix: "switch it off"}
	var c *host.ConflictError
	if err := host.SystemdOn(p); !errors.As(err, &c) || c.Program != "systemd-networkd" || c.Fix != "switch it off" {
		t.Errorf("%v", err)
	}
	h.err = nil
	h.down = 5
	if err := host.SystemdOn(p); err != nil {
		t.Errorf("a helper that is just starting: %v", err)
	}
	h.down = 1000
	if err := host.SystemdOn(p); !errors.Is(err, roothelper.ErrNotRunning) || h.down < 900 {
		t.Errorf("one that doesn't start: %v, %d", err, h.down)
	}
}

// What keeps an access point in hand doesn't wait as long as a change in NetworkManager does.
func TestAHelperThatHangs(t *testing.T) {
	p, slow, _ := rig()
	quick := &helper{answer: "{}", err: roothelper.ErrNotRunning}
	p.soon = quick
	if err := p.Exec("systemctl", "stop", "--no-block", "segap-hostapd@2g.service"); !errors.Is(err, roothelper.ErrNotRunning) {
		t.Error(err)
	}
	for _, path := range []string{"/etc/ssh/sshd_config", "/etc/sysctl.conf", "/etc/ufw/sysctl.conf"} {
		if _, ok := p.closedFile(path); ok {
			t.Error(path)
		}
	}
	_, _ = p.Query("ss", "-H", "-tanp")
	_, _ = p.Query("journalctl", "-o", "cat", "--no-pager", "-n", "20", "_SYSTEMD_INVOCATION_ID=x")
	if want := []string{`unit {"unit":"ap-2g","do":"stop"}`, "closed", `sockets {"which":"tcp"}`, `messages {"run":"x","lines":20}`}; !slices.Equal(quick.asked, want) || len(slow.asked) > 0 {
		t.Errorf("%q %q", quick.asked, slow.asked)
	}
	real := New(system.NewFake())
	if s, l := real.soon.(roothelper.Client), real.root.(roothelper.Client); s.Timeout > 30*time.Second || l.Timeout < time.Minute {
		t.Errorf("%v %v", s.Timeout, l.Timeout)
	}
}

func TestMessages(t *testing.T) {
	p, h, f := rig()
	h.answer = `"dnsmasq: failed to bind\n"`
	if out, err := p.Query("journalctl", "-o", "cat", "--no-pager", "-n", "80", "_SYSTEMD_INVOCATION_ID=0123"); err != nil || out != "dnsmasq: failed to bind\n" {
		t.Errorf("%q %v", out, err)
	}
	if want := []string{`messages {"run":"0123","lines":80}`}; !slices.Equal(h.asked, want) || len(f.Calls) > 0 {
		t.Errorf("%q %q", h.asked, f.Calls)
	}
}

func TestClosedFilesAndSockets(t *testing.T) {
	p, h, f := rig()
	f.files["/etc/ssh/sshd_config"], f.files["/etc/shadow"] = true, true
	h.answer = `{"/etc/ssh/sshd_config":"Port 2222\n"}`
	for range 3 {
		if data, err := p.ReadFile("/etc/ssh/sshd_config"); err != nil || string(data) != "Port 2222\n" {
			t.Errorf("%q %v", data, err)
		}
	}
	if _, err := p.ReadFile("/etc/shadow"); !errors.Is(err, fs.ErrPermission) {
		t.Error(err)
	}
	if _, err := p.ReadFile("/none"); !system.IsNotExist(err) {
		t.Error(err)
	}
	if len(h.asked) != 1 {
		t.Errorf("asked %d times", len(h.asked))
	}
	h.answer = `"LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:((\"sshd\",pid=1,fd=3))\n"`
	if out, err := p.Query("ss", "-H", "-tanp"); err != nil || out[:6] != "LISTEN" {
		t.Errorf("%q %v", out, err)
	}
	h.err = errors.New("no")
	f.Queries["ss -H -tanp"] = "without names"
	if out, _ := p.Query("ss", "-H", "-tanp"); out != "without names" {
		t.Errorf("%q", out)
	}
}
