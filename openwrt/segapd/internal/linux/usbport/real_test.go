package usbport

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// TestReal runs the port with the real ip, nft, dnsmasq, udhcpc and ping, and a network namespace as the device on the
// cable. Only the USB device itself is made up: a pair of virtual cards stands for it. It changes the network it runs in,
// so only test/linux/usbport/container.sh starts it, in a container.
func TestReal(t *testing.T) {
	if os.Getenv("SEGAP_USBPORT_REAL") == "" {
		t.Skip("only in test/linux/usbport/container.sh")
	}
	r := &real{board: newBoard(t), sys: system.Real{}, procs: map[string]*exec.Cmd{}}
	defer r.stopAll()
	r.p = New(r, func(f string, a ...any) { t.Logf(f, a...) })
	r.p.Version = "1.2.3"
	r.w = &watcher{p: r.p}
	for _, d := range []string{"/etc/segap", "/run/segap"} {
		r.must(os.RemoveAll(d))
	}
	r.must(writeJSON(r.sys, IDFile, identity{"020000000001"}))
	r.sh("ip netns add host; ip netns add net")
	r.sh("ip link add up0 type veth peer name eth0 netns net; ip addr add 198.51.100.2/24 dev up0; ip link set up0 up")
	r.sh("ip -n net addr add 198.51.100.1/24 dev eth0; ip -n net link set eth0 up; ip -n net link set lo up")
	r.sh("ip route replace default via 198.51.100.1; echo 1 > /proc/sys/net/ipv4/ip_forward")
	for _, port := range []string{"22", "8443", "80"} {
		r.daemon("board"+port, "nc", "-lk", port)
	}
	r.daemon("net80", "ip", "netns", "exec", "net", "nc", "-lk", "80")
	tcp := func(want bool, addr, port string) {
		t.Helper()
		err := exec.Command("ip", "netns", "exec", "host", "nc", "-z", "-w", "2", addr, port).Run()
		if (err == nil) != want {
			t.Errorf("tcp %s %s open: %v, want %v", addr, port, err == nil, want)
		}
	}
	lease := func() string {
		t.Helper()
		out, _ := exec.Command("ip", "netns", "exec", "host", "udhcpc", "-n", "-q", "-f", "-t", "5", "-T", "1", "-O", "staticroutes", "-O", "43", "-V", "MSFT 5.0", "-i", "eth0", "-s", "/lease.sh").CombinedOutput()
		return string(out)
	}
	r.must(os.WriteFile("/lease.sh", []byte(`#!/bin/sh
[ "$1" = bound ] || exit 0
ip addr flush dev eth0; ip addr add "$ip/$mask" dev eth0
[ -z "$router" ] || ip route replace default via "$router"
echo "GOT ip=$ip router=$router dns=$dns lease=$lease ways=$staticroutes vendor=$opt43"
`), 0o755))

	// Off: an address and SSH, nothing else.
	r.must(r.p.Up())
	r.wait("the DHCP server", func() bool { return strings.Contains(lease(), "GOT ip=10.55.0.") })
	if out := lease(); !strings.Contains(out, "router= dns= ") {
		t.Errorf("off offers a way to the internet: %s", out)
	}
	tcp(true, "10.55.0.1", "22")
	tcp(false, "10.55.0.1", "8443")
	tcp(false, "10.55.0.1", "80")
	tcp(false, "198.51.100.2", "22")
	r.sh("ip netns exec host ping -c1 -W2 10.55.0.1")
	r.sh("ip -n host route replace default via 10.55.0.1")
	tcp(false, "198.51.100.1", "80")
	if l := r.p.Get().State; l.HostAddress == "" {
		t.Errorf("%+v", l)
	}

	// LAN from the host, kept because the link works. SegAP doesn't run: no gateway, nothing goes on.
	_, err := r.p.Set(with(Lan), ByHost)
	r.must(err)
	r.wait("lan", func() bool { r.w.step(); return r.p.Get().State.Role == Lan })
	r.wait("an address in lan", func() bool { return strings.Contains(lease(), "GOT ip=192.168.198.") })
	if out := lease(); !strings.Contains(out, "router= dns= ") {
		t.Errorf("a gateway without SegAP: %s", out)
	}
	r.wait("kept", func() bool { r.w.step(); return r.p.Get().Pending == nil })
	r.stored(Lan)
	tcp(true, "192.168.198.1", "22")
	tcp(true, "192.168.198.1", "8443")
	tcp(false, "192.168.198.1", "80")
	r.sh("ip -n host route replace default via 192.168.198.1")
	tcp(false, "198.51.100.1", "80")

	// The test switch in the place of SegAP, for some seconds: the kernel ends it by itself.
	r.sh("SECONDS_FOR_TEST=30 /test/internet.sh table 192.168.198.0/24 | nft -f -")
	r.wait("the way on", func() bool { r.w.nft = true; r.w.step(); return r.p.state().Onward })
	r.wait("the gateway", func() bool { return strings.Contains(lease(), "router=192.168.198.1 dns=192.168.198.1 ") })
	if out := lease(); !strings.Contains(out, "lease=300 ways= vendor=030400001388ff\n") {
		t.Errorf("Windows isn't told of the gateway's metric: %s", out)
	}
	tcp(true, "198.51.100.1", "80")
	tcp(false, "198.51.100.2", "22") // the board's other address: management only on the port's own
	r.sh("ip -n net route add 192.168.198.0/24 via 198.51.100.2")
	host := r.p.client().addr
	if exec.Command("ip", "netns", "exec", "net", "ping", "-c1", "-W1", host).Run() == nil {
		t.Error("the network behind the board reaches the computer on the cable")
	}
	time.Sleep(31 * time.Second)
	tcp(false, "198.51.100.1", "80")
	r.sh("nft delete table inet sgfw")

	// "Internet" off: routes to the networks behind the board, no gateway.
	st := *r.p.state()
	st.Config.Lan.Internet, st.Ways = false, []string{"10.1.0.0/16", "198.51.100.0/24"}
	r.must(r.p.startServer(&st))
	r.wait("the routes", func() bool {
		return strings.Contains(lease(), "router= dns= lease=300 ways=10.1.0.0/16 192.168.198.1 198.51.100.0/24 192.168.198.1 vendor=\n")
	})

	// Without the table the kernel itself passes nothing on, and the watcher loads it again.
	r.sh("nft flush ruleset")
	r.w.stopped = 1
	r.w.nft = true
	r.w.step()
	if !r.p.guardThere() || r.p.state().Onward {
		t.Errorf("%v %+v", r.p.guardThere(), r.p.state())
	}
	r.sh("nft flush ruleset")
	r.p.forwarding(r.p.state())
	tcp(false, "198.51.100.1", "80")
	r.must(r.p.loadGuard(r.p.state()))

	// WAN: the host is the router. First it shares nothing, and the old role comes back.
	r.sh("ip -n host addr flush dev eth0")
	_, err = r.p.Set(with(Wan), ByHost)
	r.must(err)
	r.wait("wan", func() bool { r.w.step(); return r.p.Get().State.Role == Wan })
	pd := loadPending(r)
	pd.Deadline = r.p.uptime() + 5 // not the whole 90 seconds
	r.must(r.p.savePending(pd))
	r.wait("the old role", func() bool { r.w.step(); return r.p.Get().State.Role == Lan })
	if n := r.p.Get().State.Notice; !strings.Contains(n, "didn't use the new link") {
		t.Error(n)
	}

	r.sh("ip route del default")
	r.hostServes = true
	_, err = r.p.Set(with(Wan), ByHost)
	r.must(err)
	r.wait("kept with a lease", func() bool { r.w.step(); return r.p.Get().Pending == nil })
	r.role(Wan, r.p.Get().State.Address)
	if l := r.p.Get().State; l.HostAddress != "192.168.137.1" || l.Internet != "on" {
		t.Errorf("%+v", l)
	}
	if out := r.sh("ip route show default"); !strings.Contains(out, "via 192.168.137.1 dev usbotg0") || !strings.Contains(out, "metric 2000") {
		t.Error(out)
	}
	if out := r.sh("cat /etc/resolv.conf"); !strings.Contains(out, "192.168.137.1") {
		t.Errorf("no DNS: %s", out)
	}
	tcp(true, r.p.Get().State.Address, "22")
	tcp(false, r.p.Get().State.Address, "80")
	r.sh("ip -n host route replace 198.51.100.0/24 via " + r.p.Get().State.Address)
	tcp(false, "198.51.100.1", "80")
	r.sh("ip netns exec host ip addr add 192.168.137.9/24 dev eth0")
	if exec.Command("ip", "netns", "exec", "host", "nc", "-z", "-w", "2", "-s", "192.168.137.9", r.p.Get().State.Address, "22").Run() == nil {
		t.Error("another device than the host itself reaches SSH")
	}

	// The host is gone, and the board can't feel it.
	r.sh("ip -n host addr flush dev eth0")
	r.wait("no route without a gateway", func() bool { r.w.step(); return !r.p.state().Up })
	if out := r.sh("ip route show default"); out != "" {
		t.Error(out)
	}
	r.must(r.p.Down())
	if out := r.sh("nft list tables"); out != "" {
		t.Error(out)
	}
}

// TestRealWatcher: the watcher tells systemd that it runs, goes on doing so, and ends when it is told.
func TestRealWatcher(t *testing.T) {
	if os.Getenv("SEGAP_USBPORT_REAL") == "" {
		t.Skip("only in test/linux/usbport/container.sh")
	}
	_ = os.RemoveAll("/run/segap")
	sock := t.TempDir() + "/notify"
	l, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: sock, Net: "unixgram"})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	c := exec.Command("/usr/sbin/segapd", "usbport", "watch")
	c.Env = append(os.Environ(), "NOTIFY_SOCKET="+sock)
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"READY=1", "WATCHDOG=1", "WATCHDOG=1", "WATCHDOG=1"} {
		b := make([]byte, 64)
		_ = l.SetReadDeadline(time.Now().Add(20 * time.Second))
		if n, err := l.Read(b); err != nil || string(b[:n]) != want {
			t.Errorf("%q %v, want %s", b[:n], err, want)
		}
	}
	_ = c.Process.Signal(syscall.SIGTERM)
	if err := c.Wait(); err != nil {
		t.Error(err)
	}
}

// real is a board whose files and commands are real, except for the USB device and systemd.
type real struct {
	*board
	sys        system.Real
	procs      map[string]*exec.Cmd
	hostServes bool
}

func (r *real) fake(p string) bool {
	return p == gadgetRoot || inConfigfs(p) || p == udcDir || strings.HasPrefix(p, "/proc/device-tree")
}

func (r *real) stored(want string) {
	r.t.Helper()
	if c, err := Load(r); err != nil || c.Role != want {
		r.t.Fatalf("stored: %s %v, want %s", c.Role, err, want)
	}
}

func (r *real) sh(line string) string {
	r.t.Helper()
	out, err := exec.Command("sh", "-ec", line).CombinedOutput()
	if err != nil {
		r.t.Fatalf("%s: %v %s", line, err, out)
	}
	return string(out)
}

func (r *real) wait(what string, ok func() bool) {
	r.t.Helper()
	for i := 0; i < 60; i++ {
		if ok() {
			return
		}
		time.Sleep(time.Second)
	}
	r.t.Fatalf("%s didn't come: %+v", what, r.p.Get())
}

func (r *real) daemon(name string, argv ...string) {
	r.kill(name)
	c := exec.Command(argv[0], argv[1:]...)
	c.Stderr = os.Stderr
	c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	r.must(c.Start())
	r.procs[name] = c
}

func (r *real) kill(name string) {
	if c := r.procs[name]; c != nil {
		_ = syscall.Kill(-c.Process.Pid, syscall.SIGKILL)
		_ = c.Wait()
		delete(r.procs, name)
	}
}

func (r *real) stopAll() {
	for n := range r.procs {
		r.kill(n)
	}
}

func (r *real) Query(argv ...string) (string, error) { return r.sys.Query(argv...) }

func (r *real) ExecInput(in string, argv ...string) error { return r.sys.ExecInput(in, argv...) }

func (r *real) Exec(argv ...string) error {
	switch argv[0] {
	case "ln", "modprobe", "mount":
		return r.board.Exec(argv...)
	case "systemctl":
		return r.systemctl(argv[1], argv[2:])
	case "nft":
		r.guard = "loaded"
	}
	return r.sys.Exec(argv...)
}

func (r *real) systemctl(verb string, units []string) error {
	for _, u := range units {
		switch {
		case verb == "stop":
			r.kill(u)
		case u == unitDHCP:
			r.daemon(u, "/usr/sbin/dnsmasq", "-k", "--conf-file="+dnsmasqConf)
		case u == unitClient:
			r.daemon(u, "/usr/sbin/segapd", "usbport", "client")
		}
	}
	return nil
}

func (r *real) ReadFile(p string) ([]byte, error) {
	if r.fake(p) {
		return r.board.ReadFile(p)
	}
	return r.sys.ReadFile(p)
}

func (r *real) WriteFile(p string, data []byte) error {
	if !r.fake(p) {
		return r.sys.WriteFile(p, data)
	}
	if p == gadget+"/UDC" && strings.TrimSpace(string(data)) != "" {
		// The interface comes with the device.
		r.sh("ip link add usbotg0 type veth peer name eth0 netns host; ip -n host link set eth0 up; ip -n host link set lo up")
		if r.hostServes {
			r.sh("ip -n host addr add 192.168.137.1/24 dev eth0")
			r.daemon("ics", "ip", "netns", "exec", "host", "dnsmasq", "-k", "--conf-file=/dev/null", "--interface=eth0", "--bind-dynamic",
				"--dhcp-range=192.168.137.100,192.168.137.150,2m", "--pid-file=/tmp/ics.pid", "--dhcp-leasefile=/tmp/ics.leases")
		}
	}
	return r.board.WriteFile(p, data)
}

func (r *real) Remove(p string) error {
	if !r.fake(p) {
		return r.sys.Remove(p)
	}
	if p == ncmFunc && system.Exists(r.sys, sysNet+"/"+Dev) {
		r.kill("ics")
		r.sh("ip link del usbotg0")
	}
	return r.board.Remove(p)
}

func (r *real) ListDir(p string) ([]string, error) {
	if r.fake(p) || p == filepath.Dir(gadgetRoot) {
		return r.board.ListDir(p)
	}
	return r.sys.ListDir(p)
}

func (r *real) MkdirAll(p string) error {
	if r.fake(p) {
		return r.board.MkdirAll(p)
	}
	return r.sys.MkdirAll(p)
}

func (r *real) TcDrop(dev string) (bool, error)     { return r.sys.TcDrop(dev) }
func (r *real) SetTcDrop(dev string, on bool) error { return r.sys.SetTcDrop(dev, on) }

func (r *real) Readlink(p string) (string, error) {
	if r.fake(p) {
		return r.board.Readlink(p)
	}
	return r.sys.Readlink(p)
}
