package backend

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// box is a Debian container: the real ip, nft, conntrack, ss, ping, dnsmasq, hostapd and sysctls. It has no systemd, no
// NetworkManager and no radio: stand-ins here start the real programs, and wlan1 and the access point are dummy interfaces
// that hostapd runs on with its driver for wired ports.
type box struct {
	system.Real
	t     *testing.T
	units map[string]*exec.Cmd
	reg   string
}

const boxPhy = "/sys/class/ieee80211/phy1"

func (b *box) ListDir(path string) ([]string, error) {
	switch path {
	case "/sys/class/ieee80211":
		return []string{"phy1"}, nil
	case "/sys/class/rfkill":
		return nil, nil
	}
	return b.Real.ListDir(path)
}

func (b *box) ReadFile(path string) ([]byte, error) {
	switch {
	case path == boxPhy+"/macaddress":
		return []byte(macDual + "\n"), nil
	case path == "/sys/class/net/wlan1/uevent":
		return []byte("DEVTYPE=wlan\n"), nil
	case strings.HasSuffix(path, "/phy80211/name") || strings.HasSuffix(path, "/phy80211/macaddress"):
		if n := strings.Split(path, "/")[4]; n == "wlan1" || strings.HasPrefix(n, "segap-") {
			return []byte(map[string]string{"name": "phy1", "macaddress": macDual}[filepath.Base(path)] + "\n"), nil
		}
	}
	return b.Real.ReadFile(path)
}

func (b *box) Readlink(path string) (string, error) {
	switch path {
	case boxPhy:
		return "../../devices/platform/soc/usb1/1-1/1-1:1.0/ieee80211/phy1", nil
	case boxPhy + "/device/subsystem":
		return "../../bus/usb", nil
	case boxPhy + "/device/driver":
		return "../../bus/usb/drivers/rtw88_8822cu", nil
	}
	return b.Real.Readlink(path)
}

func (b *box) Query(argv ...string) (string, error) {
	line := strings.Join(argv, " ")
	p := &pi{t: b.t, reg: b.reg, radios: []*radio{{Radio: dual(), plugged: true}}, devs: map[string]*netdev{"wlan1": {kind: "managed", phy: "phy1", mac: macDual}}}
	switch {
	case line == "iw reg get":
		return p.regText(), nil
	case line == "iw phy":
		return p.iwPhy(), nil
	case line == "iw dev":
		return p.iwDev(), nil
	case argv[0] == "iw":
		return "", errors.New("command failed: Operation not supported (-95)")
	case argv[0] == "nmcli", strings.Contains(line, " nmcli "):
		return "", errors.New("exit status 8: Error: NetworkManager is not running.")
	case argv[0] == "journalctl":
		return "", nil
	case argv[0] == "systemctl" && argv[1] == "show":
		if c := b.units[argv[len(argv)-1]]; c != nil && c.ProcessState == nil {
			return fmt.Sprintf("ActiveState=active\nInvocationID=run%[1]d\nMainPID=%[1]d\n", c.Process.Pid), nil
		}
		return "ActiveState=inactive\nInvocationID=\nMainPID=0\n", nil
	case argv[0] == "systemctl" && argv[1] == "list-units":
		return "", nil
	case argv[0] == "systemctl":
		return strings.Repeat("inactive\n", len(argv)-2), errors.New("exit status 3")
	}
	return b.Real.Query(argv...)
}

func (b *box) Exec(argv ...string) error {
	line := strings.Join(argv, " ")
	switch {
	case strings.HasPrefix(line, "iw reg set "):
		b.reg = argv[3]
		return nil
	case strings.HasPrefix(line, "iw phy phy1 interface add "):
		if err := b.Real.Exec("ip", "link", "add", argv[5], "address", argv[9], "type", "dummy"); err != nil {
			return err
		}
		return b.Real.Exec("ip", "link", "set", argv[5], "up")
	case argv[0] == "iw" && argv[3] == "del":
		return b.Real.Exec("ip", "link", "del", argv[2])
	case argv[0] == "nmcli":
		return errors.New("exit status 8: Error: NetworkManager is not running.")
	case argv[0] == "systemctl":
		return b.systemctl(argv[1], argv[len(argv)-1])
	}
	return b.Real.Exec(argv...)
}

func (b *box) systemctl(what, name string) error {
	if what == "reset-failed" {
		return nil
	}
	if c := b.units[name]; c != nil {
		_ = c.Process.Signal(syscall.SIGTERM)
		_ = c.Wait()
		delete(b.units, name)
	}
	if what == "stop" || what == "kill" {
		return nil
	}
	which := name[strings.Index(name, "@")+1 : strings.Index(name, ".")]
	argv := []string{"dnsmasq", "-k", "-C", "/run/segap/dnsmasq-" + which + ".conf"}
	if strings.HasPrefix(name, "segap-hostapd@") {
		argv = []string{"hostapd", b.wired(which)}
	}
	c := exec.Command(argv[0], argv[1:]...)
	c.Stdout, c.Stderr = os.Stderr, os.Stderr
	if err := c.Start(); err != nil {
		return err
	}
	b.units[name] = c
	return nil
}

// wired is hostapd's config for a port without a radio, and the ports a radio's driver would make.
func (b *box) wired(band string) string {
	data, err := os.ReadFile("/run/segap/wifi/hostapd-" + band + ".conf")
	if err != nil {
		b.t.Error(err)
	}
	keep := []string{"interface", "ctrl_interface", "logger_syslog", "logger_stdout", "logger_stdout_level", "wpa_psk_file"}
	out := "driver=wired\nieee8021x=0\n"
	for _, l := range strings.Split(string(data), "\n") {
		k, v, _ := strings.Cut(l, "=")
		if slices.Contains(keep, k) {
			out += l + "\n"
		}
		if k != "vlan_file" {
			continue
		}
		vlans, _ := os.ReadFile(v)
		for _, x := range strings.Split(strings.TrimSpace(string(vlans)), "\n") {
			f := strings.Fields(x)
			for _, argv := range [][]string{{"link", "add", f[1], "type", "dummy"}, {"link", "set", f[1], "master", f[2]}, {"link", "set", f[1], "up"}} {
				if err := b.Real.Exec(append([]string{"ip"}, argv...)...); err != nil {
					b.t.Error(err)
				}
			}
		}
	}
	file := "/run/segap/wired-" + band + ".conf"
	if err := os.WriteFile(file, []byte(out), 0o600); err != nil {
		b.t.Error(err)
	}
	return file
}

// sh is a command's output.
func sh(t *testing.T, line string) string {
	t.Helper()
	out, err := exec.Command("sh", "-c", line).CombinedOutput()
	if err != nil {
		t.Errorf("%s: %v\n%s", line, err, out)
	}
	return string(out)
}

// all is what must be the same after a stop.
func all(t *testing.T) map[string]string {
	out := map[string]string{}
	for _, c := range []string{"ip -j addr", "ip -j link", "ip -j rule", "ip -j -6 rule", "ip -j route show table all", "ip -j neigh show nud permanent", "nft list ruleset"} {
		out[c] = sh(t, c)
	}
	// Lifetimes and the like don't matter.
	for _, l := range strings.Split(sh(t, "cd /proc/sys/net/ipv4 && grep -r . ip_forward conf 2>/dev/null; cd ../ipv6 && grep -r . conf/*/disable_ipv6 conf/*/forwarding"), "\n") {
		if k, v, ok := strings.Cut(l, ":"); ok {
			out["sysctl "+k] = v
		}
	}
	return out
}

// frame sends one out of a port, with the protocol number of what mac80211 forwards by itself (1) or another, and says
// whether it got through.
func frame(t *testing.T, port string, proto uint16) bool {
	t.Helper()
	i, err := net.InterfaceByName(port)
	if err != nil {
		t.Error(err)
		return false
	}
	fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(fd)
	to := &syscall.SockaddrLinklayer{Protocol: binary.NativeEndian.Uint16(binary.BigEndian.AppendUint16(nil, proto)), Ifindex: i.Index}
	err = syscall.Sendto(fd, append([]byte{2, 0, 0, 0, 0, 2, 2, 0, 0, 0, 0, 1, 8, 0}, make([]byte, 60)...), 0, to)
	if err != nil && !errors.Is(err, syscall.ENOBUFS) { // a drop comes back as this
		t.Error(err)
	}
	return err == nil
}

// TestReal needs root in a container of its own:
//
//	docker run --cap-add NET_ADMIN --cap-add SYS_ADMIN --security-opt systempaths=unconfined debian:trixie, with hostapd,
//	dnsmasq-base, nftables, iproute2, conntrack, iputils-ping, procps and wireless-regdb; SEGAP_REAL=1 backend.test -test.run Real
func TestReal(t *testing.T) {
	if os.Getenv("SEGAP_REAL") != "1" {
		t.Skip("needs a container (see the comment)")
	}
	b := &box{t: t, units: map[string]*exec.Cmd{}, reg: "00"}
	sh(t, "mount -o remount,rw /sys; ip link add wlan1 address "+macDual+" type dummy; mkdir -p /run/segap/hostapd /etc/segap; nft list tables; sysctl -w net.ipv4.ip_forward=0")
	before := all(t)
	again := 0 // routes that were set again
	logf := func(f string, a ...any) {
		if strings.Contains(f, "the route of table") {
			again++
		}
		t.Logf(f, a...)
	}
	var l *Linux
	var c *apply.Controller
	var now atomic.Pointer[apply.Controller]
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { // as daemon.Run does
		_ = system.WatchLinks(ctx, func(dev string) {
			if c := now.Load(); c != nil {
				c.PortAppeared(dev)
			}
		})
	}()
	daemon := func() {
		o := Options(b, 0, logf)
		l = o.Backend.(*Linux)
		c = apply.NewControllerWith(b, Paths(), o, logf)
		now.Store(c)
		c.Init()
	}
	daemon()
	run := func(seconds int) {
		for range seconds {
			time.Sleep(time.Second)
			c.Tick()
		}
	}
	in := func(cf json.RawMessage) *apply.ApplyResult {
		res, err := c.Apply(apply.ApplyParams{Config: cf, Platform: json.RawMessage(us)})
		if err != nil || !res.OK {
			t.Fatalf("%v %+v", err, res)
		}
		return res
	}
	has := func(what, out string, want ...string) {
		t.Helper()
		for _, w := range want {
			if !strings.Contains(out, w) {
				t.Errorf("%s has no %q:\n%s", what, w, out)
			}
		}
	}
	// g1's devices see each other, g2's don't: by one rule, package wifi's.
	apart := func(when string) {
		t.Helper()
		if !frame(t, "segap-5g-v1", 1) || frame(t, "segap-5g-v2", 1) || !frame(t, "segap-5g-v2", 0x0800) {
			t.Errorf("%s: the wrong frames pass:\n%s", when, sh(t, "nft list ruleset"))
		}
		if out := sh(t, "tc qdisc show; tc filter show dev segap-5g-v2 egress; nft list tables"); strings.Contains(out, "clsact") || strings.Contains(out, "matchall") ||
			strings.Contains(out, "netdev segap") {
			t.Errorf("%s: the engine set a filter as well:\n%s", when, out)
		}
	}
	fixed := `"staticLeases":[{"mac":"02:00:00:00:0a:01","groupId":"g1","ip":"192.168.10.20","label":""}],`
	res := in(cfg(fixed+only5, g1, g2))
	has("the ruleset", sh(t, "nft list ruleset"), "table inet sgfw", "table inet segap", "table netdev sgap", "192.168.10.20")
	has("ss", sh(t, "ss -H -uln"), "192.168.10.1:10053", "0.0.0.0:67")
	has("ip", sh(t, "ip addr; ip rule; ip neigh show nud permanent; bridge link"), "192.168.20.1/24", "iif br-sg-g2 lookup main",
		"192.168.10.20 dev br-sg-g1 lladdr 02:00:00:00:0a:01 PERMANENT", "segap-5g-v1", "master br-sg-g1")
	if !l.APs.State("segap-5g").Up {
		t.Error("hostapd doesn't run")
	}
	if got := sh(t, "cat /sys/class/net/segap-5g-v2/brport/isolated /sys/class/net/segap-5g-v1/brport/isolated"); got != "1\n0\n" {
		t.Errorf("isolated ports: %q", got)
	}
	if err := c.Confirm(res.Token); err != nil {
		t.Fatal(err)
	}

	apart("after the start")

	// Somebody empties the ruleset: nft monitor tells it, and everything is back in the next tick or two.
	run(6)
	if l.watch.nftPid == 0 {
		t.Error("nft monitor doesn't run")
	}
	sh(t, "nft flush ruleset")
	run(2)
	has("the ruleset after a flush", sh(t, "nft list ruleset"), "table inet sgfw", "table inet segap", "table netdev sgap", "192.168.10.20")
	apart("after a flush")

	// segapd is killed; the next one takes over.
	pid := b.units["segap-hostapd@5g.service"].Process.Pid
	daemon()
	run(6)
	if u := b.units["segap-hostapd@5g.service"]; u == nil || u.Process.Pid != pid || !l.APs.State("segap-5g").Up || !c.Running() {
		t.Error("not taken over")
	}
	apart("after a new segapd")
	// hostapd is killed, and makes its ports anew.
	_ = syscall.Kill(pid, syscall.SIGKILL)
	_ = b.units["segap-hostapd@5g.service"].Wait()
	run(12)
	if u := b.units["segap-hostapd@5g.service"]; u == nil || u.Process.Pid == pid || !l.APs.State("segap-5g").Up {
		t.Error("hostapd wasn't started again")
	}
	apart("after a new hostapd")
	run(60)
	if id, _, _ := c.Pending(); id != "" {
		run(100)
	}
	// Another change, which nobody confirms, and dnsmasq is killed.
	open := g1
	open.more = `,"canReach":["g2"]`
	strict := g3
	strict.more = `,"uplink":"eth9","uplinkStrict":true`
	in(cfg(fixed+only5, open, g2, strict))
	has("the ruleset", sh(t, "nft list table inet sgfw"), `"br-sg-g3"`)
	if p, err := strconv.Atoi(strings.TrimSpace(sh(t, "cat /run/segap/dnsmasq-dns.pid"))); err == nil {
		_ = syscall.Kill(p, syscall.SIGKILL)
		_ = b.units["segap-dnsmasq@dns.service"].Wait()
	}
	run(6)
	has("ss", sh(t, "ss -H -uln"), "192.168.30.1:10053")
	// The route of a network that may only use its own uplink: found as it is, and set again when it is gone.
	table := strings.TrimSpace(sh(t, "ip rule | sed -n 's/.*iif br-sg-g3 lookup \\([0-9]*\\).*/\\1/p'"))
	run(12)
	if again != 0 {
		t.Error("a route that is there is set again")
	}
	sh(t, "ip route flush table "+table)
	run(11)
	has("the table", sh(t, "ip route show table "+table), "unreachable default")
	if again != 1 {
		t.Errorf("set again %d times", again)
	}
	if err := c.Rollback(); err != nil {
		t.Fatal(err)
	}
	if out := sh(t, "ip addr; nft list ruleset"); strings.Contains(out, "br-sg-g3") {
		t.Error("the undone network is left")
	}

	if err := c.Stop(true); err != nil {
		t.Fatal(err)
	}
	after := all(t)
	for _, k := range slices.Sorted(maps.Keys(before)) {
		if after[k] != before[k] {
			t.Errorf("%s:\nbefore %s\nafter  %s", k, before[k], after[k])
		}
	}
	for k := range after {
		if _, ok := before[k]; !ok {
			t.Errorf("%s is new: %s", k, after[k])
		}
	}
	if out := sh(t, "ps ax -o comm,args | grep -v grep | grep -E '^(nft|dnsmasq|hostapd) |nft-changed' || true"); out != "" {
		t.Errorf("still running:\n%s", out)
	}
	if out := sh(t, "ls "+platform.RunDir); strings.Contains(out, "dirty") || strings.Contains(out, "host.json") {
		t.Error(out)
	}
	if err := c.Stop(true); err != nil {
		t.Error(err)
	}
}
