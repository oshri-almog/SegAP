package host

// Checks against the real programs and a real kernel. They change the network they run in, so they only run when
// SEGAP_HOST_REAL=1 says that this is a throw-away container (debian:trixie with NET_ADMIN, its own network, and the
// packages nftables iptables ufw iproute2 iputils-ping iw wireless-regdb openssh-server openssh-client).

import (
	"net"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/regdb"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func real(t *testing.T) system.System {
	if os.Getenv("SEGAP_HOST_REAL") != "1" {
		t.Skip("only in a throw-away container")
	}
	sleep = time.Sleep
	t.Cleanup(func() { sleep = func(time.Duration) {} })
	return system.Real{Private: []string{platform.RunDir + "/"}}
}

func sh(t *testing.T, script string) string {
	t.Helper()
	out, err := exec.Command("sh", "-c", script).CombinedOutput()
	if err != nil {
		t.Fatalf("%s: %v\n%s", script, err, out)
	}
	return string(out)
}

var (
	counters = regexp.MustCompile(`\[\d+:\d+\]|counter packets \d+ bytes \d+`)
	comments = regexp.MustCompile(`(?m)^#.*\n`)
)

// rules is everything the packet filters hold, without counters and times.
func rules(t *testing.T) string {
	out := sh(t, "iptables-nft-save 2>/dev/null; nft list ruleset 2>/dev/null; if grep -q . /proc/net/ip_tables_names; then echo LEGACY; iptables-legacy-save; fi")
	return comments.ReplaceAllString(counters.ReplaceAllString(out, "#"), "")
}

func reset(t *testing.T) {
	sh(t, `for v in nft legacy; do i=iptables-$v
		[ $v = legacy ] && ! grep -q filter /proc/net/ip_tables_names && continue
		$i -P INPUT ACCEPT; $i -P FORWARD ACCEPT; $i -P OUTPUT ACCEPT; $i -F; $i -X; done; nft flush ruleset`)
}

// marking is sgfw as far as it matters here: it marks and accepts what enters va or lo.
const marking = `table inet sgfw {
	chain ok { meta mark set meta mark | 0x01000000 accept; }
	chain input { type filter hook input priority filter - 4; policy accept; iifname { "lo", "va" } goto ok; }
	chain forward { type filter hook forward priority filter - 4; policy accept; iifname "va" goto ok; }
}
`

// wires: va is a network of SegAP's whose device sits at vb; vc leads out, its other end vd is counted.
func wires(t *testing.T) {
	sh(t, `ip link show va >/dev/null 2>&1 && exit 0
		ip link add va address 02:00:00:00:00:0a type veth peer name vb; ip link add vc type veth peer name vd
		ip addr add 10.99.1.1/24 dev va; ip addr add 10.99.2.1/24 dev vc
		for i in va vb vc vd; do ip link set $i up; done
		ip neigh replace 10.99.2.2 lladdr 02:00:00:00:00:0d dev vc
		ip neigh replace 10.99.1.2 lladdr 02:00:00:00:00:0b dev va; sleep 1`)
}

// passes sends UDP packets from 10.99.1.2 behind va and tells whether they get to dst: 10.99.2.2 is forwarded and read
// at vd, 10.99.1.1 is the device itself.
func passes(t *testing.T, dst string) bool {
	t.Helper()
	out, err := net.InterfaceByName("vb")
	if err != nil {
		t.Fatal(err)
	}
	htons := func(v uint16) uint16 { return v<<8 | v>>8 }
	in := -1
	var udp *net.UDPConn
	if dst == "10.99.2.2" {
		if in, err = syscall.Socket(syscall.AF_PACKET, syscall.SOCK_DGRAM, int(htons(0x0800))); err != nil {
			t.Fatal(err)
		}
		defer syscall.Close(in)
		vd, _ := net.InterfaceByName("vd")
		if err := syscall.Bind(in, &syscall.SockaddrLinklayer{Protocol: htons(0x0800), Ifindex: vd.Index}); err != nil {
			t.Fatal(err)
		}
		_ = syscall.SetsockoptTimeval(in, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &syscall.Timeval{Usec: 300000})
	} else {
		if udp, err = net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP(dst), Port: 9999}); err != nil {
			t.Fatal(err)
		}
		defer udp.Close()
		_ = udp.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
	}
	fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(fd)
	body := "segap"
	ip := []byte{0x45, 0, 0, byte(28 + len(body)), 0, 1, 0, 0, 64, 17, 0, 0, 10, 99, 1, 2}
	ip = append(ip, net.ParseIP(dst).To4()...)
	var sum uint32
	for i := 0; i < 20; i += 2 {
		sum += uint32(ip[i])<<8 | uint32(ip[i+1])
	}
	sum = sum>>16 + sum&0xffff
	sum += sum >> 16
	ip[10], ip[11] = byte(^sum>>8), byte(^sum)
	udpHead := []byte{0x27, 0x0e, 0x27, 0x0f, 0, byte(8 + len(body)), 0, 0} // 9998 -> 9999, no checksum
	frame := append([]byte{2, 0, 0, 0, 0, 0x0a, 2, 0, 0, 0, 0, 0x0b, 8, 0}, append(append(ip, udpHead...), body...)...)
	if err := syscall.Sendto(fd, frame, 0, &syscall.SockaddrLinklayer{Ifindex: out.Index}); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 2000)
	for end := time.Now().Add(300 * time.Millisecond); time.Now().Before(end); {
		n := 0
		if udp != nil {
			n, _ = udp.Read(buf)
		} else {
			n, _, _ = syscall.Recvfrom(in, buf, 0)
		}
		if n > 0 && strings.Contains(string(buf[:n]), body) {
			return true
		}
	}
	return false
}

func TestRealCoexist(t *testing.T) {
	s := real(t)
	wires(t)
	if strings.TrimSpace(sh(t, "cat /proc/sys/net/ipv4/ip_forward")) != "1" {
		t.Fatal("the container doesn't forward")
	}
	const ufwLike = `for i in $T; do iptables-$i -N ufw-before-input; iptables-$i -N ufw-before-forward
		iptables-$i -A INPUT -j ufw-before-input; iptables-$i -A FORWARD -j ufw-before-forward
		iptables-$i -A ufw-before-input -i eth0 -j ACCEPT
		iptables-$i -P INPUT DROP; iptables-$i -P FORWARD DROP; done`
	for _, tc := range []struct {
		name, setup string
		drops       bool // without SegAP's chains the packets don't get through
	}{
		{"no firewall", "true", false},
		{"nft, ufw's rules", "T=nft; " + ufwLike, true},
		{"legacy, ufw's rules", "T=legacy; " + ufwLike, true},
		{"both", "T='nft legacy'; " + ufwLike, true},
		{"nft, a last drop", "iptables-nft -A INPUT -j DROP; iptables-nft -A FORWARD -j REJECT", true},
		{"legacy, a last drop", "iptables-legacy -A INPUT -j REJECT --reject-with icmp-host-prohibited; iptables-legacy -A FORWARD -j DROP", true},
		{"nft, Docker's", "iptables-nft -N DOCKER-USER; iptables-nft -A FORWARD -j DOCKER-USER; iptables-nft -P FORWARD DROP; iptables-nft -A INPUT -j DROP", true},
		{"nft, a chain that logs and drops", "iptables-nft -N LOGGING; iptables-nft -A LOGGING -m limit --limit 2/min -j LOG; iptables-nft -A LOGGING -j DROP; " +
			"iptables-nft -A INPUT -j LOGGING; iptables-nft -A FORWARD -g LOGGING", true},
		{"legacy, with a remark", `iptables-legacy -A INPUT -m comment --comment "say \"no\" -j ACCEPT" -j DROP; iptables-legacy -A FORWARD -m comment --comment last -j REJECT`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reset(t)
			sh(t, tc.setup)
			sh(t, "nft -f - <<'E'\n"+marking+"E")
			before := rules(t)
			if in, fwd := passes(t, "10.99.1.1"), passes(t, "10.99.2.2"); in == tc.drops || fwd == tc.drops {
				t.Fatalf("before: input %v, forward %v", in, fwd)
			}
			devs := []string{"va", "lo"}
			if w, err := Coexist(s, devs); err != nil || len(w) != 0 {
				t.Fatal(w, err)
			}
			if !passes(t, "10.99.1.1") || !passes(t, "10.99.2.2") {
				t.Errorf("SegAP's packets don't get through\n%s", rules(t))
			}
			// A second look finds what the first one made: the texts are the programs' own.
			first := rules(t)
			calls := 0
			if _, err := Coexist(counting{s, &calls}, devs); err != nil || calls != 0 || rules(t) != first {
				t.Errorf("the second look changed something (%d calls, %v)", calls, err)
			}
			// Without sgfw nothing is marked, and the chains let nothing in.
			sh(t, "nft delete table inet sgfw")
			if tc.drops && (passes(t, "10.99.1.1") || passes(t, "10.99.2.2")) {
				t.Error("packets without the mark get through")
			}
			sh(t, "nft -f - <<'E'\n"+marking+"E")
			// Another network, then none.
			if _, err := Coexist(s, []string{"va", "lo", "br-sg-g2"}); err != nil {
				t.Fatal(err)
			}
			if !passes(t, "10.99.1.1") || !passes(t, "10.99.2.2") {
				t.Error("after another network SegAP's packets don't get through")
			}
			for i := 0; i < 2; i++ {
				if err := CoexistOff(s); err != nil {
					t.Fatal(err)
				}
				if got := sorted(rules(t)); got != sorted(before) {
					t.Errorf("not as before:\n%s\nbefore:\n%s", rules(t), before)
				}
			}
		})
	}
	reset(t)
}

// sorted: deleting and loading sgfw again moves it to the end of the list.
func sorted(s string) string {
	list := strings.Split(s, "\n}\n")
	return strings.Join(with(list, "", false), "\n}\n")
}

// counting counts what would change something.
type counting struct {
	system.System
	n *int
}

func (c counting) Exec(argv ...string) error { *c.n++; return c.System.Exec(argv...) }
func (c counting) ExecInput(in string, argv ...string) error {
	*c.n++
	return c.System.ExecInput(in, argv...)
}
func (c counting) WriteFile(p string, d []byte) error { *c.n++; return c.System.WriteFile(p, d) }

func TestRealUfw(t *testing.T) {
	s := real(t)
	wires(t)
	reset(t)
	sh(t, "ufw --force enable; nft -f - <<'E'\n"+marking+"E")
	defer reset(t)
	before := rules(t)
	if passes(t, "10.99.1.1") || passes(t, "10.99.2.2") {
		t.Fatal("ufw doesn't drop")
	}
	look := func(what string) {
		t.Helper()
		if _, err := Coexist(s, []string{"va"}); err != nil {
			t.Fatal(what, err)
		}
		if !passes(t, "10.99.1.1") || !passes(t, "10.99.2.2") {
			t.Errorf("%s: SegAP's packets don't get through\n%s", what, rules(t))
		}
	}
	look("ufw on")
	if err := CoexistOff(s); err != nil {
		t.Fatal(err)
	}
	if got := rules(t); got != before {
		t.Errorf("not as before:\n%s", diff(before, got)+"\nmissing:\n"+diff(got, before))
	}
	look("ufw on, again")
	sh(t, "ufw reload")
	look("ufw reload")
	sh(t, "ufw allow 8080/tcp; ufw --force disable; ufw --force enable")
	look("ufw off and on")
	sh(t, "ufw delete allow 8080/tcp")
	if err := CoexistOff(s); err != nil {
		t.Fatal(err)
	}
	// ufw itself has set its chains anew in between, so they may stand in another order.
	if got := rules(t); strings.Contains(got, "SEGAP") || diff(got, before) != "" || diff(before, got) != "" {
		t.Errorf("new:\n%s\nmissing:\n%s", diff(before, got), diff(got, before))
	}
}

func TestRealConflict(t *testing.T) {
	s := real(t)
	reset(t)
	defer reset(t)
	for _, tc := range []struct{ rules, want string }{
		{"table inet filter { chain input { type filter hook input priority 0; policy drop; iifname \"eth0\" accept; }; }", "table inet filter"},
		{"table inet filter { chain passing { type filter hook forward priority 0; ct state established accept; counter drop; }; }", "chain passing"},
		{"table inet filter { chain input { type filter hook input priority 0; tcp dport 23 drop; }; }", ""},
		{"table inet mine { chain rest { counter drop; }; chain input { type filter hook input priority 0; iifname eth0 accept; jump rest; }; }", "chain input"},
		{"table inet mine { chain input { type filter hook input priority 0; jump { ip saddr 192.0.2.1 drop; }; }; }", ""},
		{"table ip filter { chain INPUT { type filter hook input priority 0; policy drop; ip saddr { 192.0.2.1, 192.0.2.2 } accept; }; }", "?"},
	} {
		reset(t)
		sh(t, "nft -f - <<'E'\n"+tc.rules+"\nE")
		before := rules(t)
		w, err := Coexist(s, []string{"va"})
		t.Logf("%s\n  -> %v, %v", tc.rules, w, err)
		switch tc.want {
		case "?":
			// iptables may understand somebody's own table with its names; then its chains go there.
		case "":
			if err != nil {
				t.Error(err)
			}
		default:
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Errorf("%v, want %s", err, tc.want)
			}
		}
		if err := CoexistOff(s); err != nil {
			t.Error(err)
		}
		if got := rules(t); got != before {
			t.Errorf("not as before:\n%s\nbefore:\n%s", got, before)
		}
	}
}

func TestRealRoutesAndGuard(t *testing.T) {
	s := real(t)
	sh(t, `mkdir -p /run/sshd /root/.ssh; chmod 700 /root/.ssh; [ -f /root/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f /root/.ssh/id_ed25519
		cp /root/.ssh/id_ed25519.pub /root/.ssh/authorized_keys; ssh-keygen -A >/dev/null; /usr/sbin/sshd -p 2222`)
	addr := strings.TrimSpace(sh(t, "ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1"))
	for _, a := range []string{addr, "fe80::1%dummy"} {
		if strings.HasPrefix(a, "fe80") {
			a = strings.TrimSpace(sh(t, "ip -6 -o addr show dev eth0 scope link | awk '{print $4}' | cut -d/ -f1")) + "%eth0"
			if a == "%eth0" {
				continue
			}
		}
		c := exec.Command("ssh", "-p", "2222", "-o", "StrictHostKeyChecking=no", "-o", "BatchMode=yes", "root@"+a, "sleep 60")
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = c.Process.Kill(); _ = c.Wait() }()
	}
	time.Sleep(3 * time.Second)
	t.Logf("ss:\n%s", sh(t, "ss -H -tanp"))
	r, err := ReadRoutes(s)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%+v", r)
	ssh := 0
	for _, l := range r.Locals {
		if l.Dev == "eth0" && l.What == "SSH" {
			ssh++
		}
	}
	if ssh == 0 || len(r.Defaults) == 0 || !r.Defaults[0].Works || r.Defaults[0].Kind != "cable" {
		t.Fatalf("not read: %+v", r)
	}
	// A gateway that never answers, in a network of its own.
	dead := Default{Link: Link{Dev: "va"}, Gateway: "10.99.1.77"}
	wires(t)
	if works, _ := waitGateway(s, dead); works {
		t.Error("nobody is there")
	}

	g := &Guard{Sys: s}
	g.Open(r, GuardWindow)
	look := func(d time.Duration) string {
		for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(500 * time.Millisecond) {
			if ok, reason := g.Check(); !ok {
				return reason
			}
		}
		return ""
	}
	if reason := look(7 * time.Second); reason != "" {
		t.Error(reason)
	}
	route := strings.TrimSpace(sh(t, "ip -4 route show default"))
	sh(t, "ip route add "+route+" metric 700 && ip route del "+route) // another metric
	if reason := look(5 * time.Second); reason != "" {
		t.Error("another metric:", reason)
	}
	sh(t, "ip route del default")
	reason := look(8 * time.Second)
	if !strings.Contains(reason, r.Defaults[0].Gateway) {
		t.Errorf("the route is gone: %q", reason)
	}
	t.Log(reason)
	sh(t, "ip route add "+route)
	g.Open(r, GuardWindow)
	// The gateway goes silent: its neighbour entry points nowhere.
	sh(t, "ip neigh replace "+r.Defaults[0].Gateway+" lladdr 02:00:00:00:00:99 nud stale dev eth0; nft -f - <<'E'\n"+
		"table arp quiet { chain in { type filter hook input priority 0; drop; }; }\ntable inet quiet { chain in { type filter hook input priority 0; iifname \"eth0\" drop; }; }\nE")
	start := time.Now()
	reason = look(40 * time.Second)
	took := time.Since(start)
	sh(t, "nft delete table arp quiet; nft delete table inet quiet; ip neigh del "+r.Defaults[0].Gateway+" dev eth0 || true")
	t.Log(reason, took)
	if !strings.Contains(reason, "has not answered") || took < silence {
		t.Errorf("the gateway is silent: %q after %v", reason, took)
	}
	// A bridge of SegAP's with the addresses of the device's own network takes the packets to the gateway.
	for _, on := range []string{addr[:strings.LastIndex(addr, ".")] + ".253/24", r.Defaults[0].Gateway + "/32"} {
		g.Open(r, GuardWindow)
		sh(t, "ip link add br-sg-g9 type bridge; ip addr add "+on+" dev br-sg-g9; ip link set br-sg-g9 up; ip route replace "+r.Defaults[0].Gateway+"/32 dev br-sg-g9 2>/dev/null || true")
		reason := look(8 * time.Second)
		t.Log(on, sh(t, "ip route get "+r.Defaults[0].Gateway), reason)
		if !strings.Contains(reason, "same addresses") {
			t.Errorf("not noticed: %q", reason)
		}
		sh(t, "ip link del br-sg-g9")
	}
	g.Close()
}

func TestRealSysctls(t *testing.T) {
	s := real(t)
	if err := os.WriteFile(confDir+"/lo/rp_filter", []byte(strings.TrimSpace(sh(t, "cat "+confDir+"/lo/rp_filter"))), 0o644); err != nil {
		t.Skip("sysctls are read-only here: ", err)
	}
	all := func() string { return sh(t, "cd /proc/sys/net/ipv4; grep -r . ip_forward conf 2>/dev/null | sort") }
	wires(t)
	sh(t, "echo 0 > "+forwardPath+"; echo 1 > "+confDir+"/vc/forwarding; echo 1 > "+confDir+"/eth0/rp_filter")
	before := all()
	h, err := Snapshot(s)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.WriteFile(forwardPath, []byte("1")); err != nil {
		t.Fatal(err)
	}
	if err := LooseUplinks(s, []string{"eth0"}); err != nil {
		t.Fatal(err)
	}
	t.Logf("SegAP's changes:\n%s", diff(before, all()))
	if err := h.Restore(s); err != nil {
		t.Fatal(err)
	}
	if d := diff(before, all()); d != "" {
		t.Errorf("not as before:\n%s", d)
	}
	sh(t, "echo 1 > "+forwardPath)
}

func diff(a, b string) string {
	was := map[string]bool{}
	for _, l := range strings.Split(a, "\n") {
		was[l] = true
	}
	out := ""
	for _, l := range strings.Split(b, "\n") {
		if !was[l] {
			out += l + "\n"
		}
	}
	return out
}

func TestRealRegdb(t *testing.T) {
	s := real(t)
	for _, tc := range []struct {
		cc            string
		center, width uint32
		want          bool
	}{{"DE", 2472, 20, true}, {"US", 2472, 20, false}, {"DE", 2484, 20, false}, {"JP", 5210, 80, true}, {"DE", 5530, 80, true}, {"DE", 5250, 160, true},
		{"US", 5775, 80, true}, {"XX", 2412, 20, false}} {
		b, err := regdb.Country(s, tc.cc)
		if (err != nil) != (tc.cc == "XX") {
			t.Fatal(tc.cc, err)
		}
		if got := b.Connection(tc.center, tc.width); got != tc.want {
			t.Errorf("%s %d MHz (%d wide): %v; %+v", tc.cc, tc.center, tc.width, got, b)
		}
	}
	if cc, err := Country(s); err != nil || len(cc) != 2 {
		t.Error(cc, err)
	}
}

func TestRealUdevRules(t *testing.T) {
	real(t)
	h := held{ids: []string{"02000000000A", "02000000000B"}, forced: []string{"02000000000B"}}
	if err := os.WriteFile(BoardFile, []byte(h.boardText()), 0o644); err != nil {
		t.Skip(err)
	}
	defer os.Remove(BoardFile) // no udevd runs here that could read it
	t.Log(sh(t, "udevadm verify "+BoardFile+"; udevadm trigger --help | grep -i settle; udevadm trigger --dry-run --verbose --action=change --settle /sys/class/net/lo"))
}

// wifiVeth makes the veth va look like a Wi-Fi radio with va's MAC: there is no radio in a container.
type wifiVeth struct{ system.System }

func (w wifiVeth) ReadFile(p string) ([]byte, error) {
	if p == sysNet+"/va/phy80211/macaddress" {
		p = sysNet + "/va/address"
	}
	return w.System.ReadFile(p)
}

// NetworkManager itself (packages network-manager, dbus) with an active connection on va and one on vc.
func TestRealNetworkManager(t *testing.T) {
	s := wifiVeth{real(t)}
	if _, err := exec.LookPath("NetworkManager"); err != nil {
		t.Skip("NetworkManager isn't installed")
	}
	wires(t)
	sh(t, `mkdir -p /run/dbus; dbus-daemon --system --fork; mkdir -p /etc/NetworkManager/conf.d
		printf '[main]\nplugins=keyfile\n[keyfile]\nunmanaged-devices=interface-name:eth0\n' > /etc/NetworkManager/conf.d/10-test.conf
		NetworkManager; sleep 3
		for i in va vc; do nmcli device set $i managed yes; nmcli connection add type ethernet con-name c-$i ifname $i ipv4.method manual ipv4.addresses 10.98.$(printf %d "'${i#v}").1/24 ipv6.method disabled; nmcli connection up c-$i; done >/dev/null`)
	mac := strings.TrimSpace(sh(t, "cat "+sysNet+"/va/address"))
	state := func(dev string) string { return strings.TrimSpace(sh(t, "nmcli -g GENERAL.STATE device show "+dev)) }
	files := func() string { return sh(t, "ls /etc/NetworkManager/conf.d; cat /etc/NetworkManager/conf.d/*") }
	before := files()
	t.Logf("before: va %s, vc %s", state("va"), state("vc"))
	if !strings.HasPrefix(state("va"), "100") || !strings.HasPrefix(state("vc"), "100") {
		t.Skip("NetworkManager doesn't run the connections in this container")
	}
	for i := 0; i < 2; i++ {
		if err := HoldRadio(s, mac, true); err != nil {
			t.Fatal(err)
		}
		t.Logf("held: va %s, vc %s\n%s", state("va"), state("vc"), sh(t, "cat "+RadioFile))
		if !strings.HasPrefix(state("va"), "10 ") || !strings.HasPrefix(state("vc"), "100") {
			t.Error("not only va was taken")
		}
	}
	t.Logf("%s", sh(t, "NetworkManager --print-config | grep -A4 segap"))
	// It starts anew: only the file is left.
	sh(t, "kill $(pidof NetworkManager); sleep 2; NetworkManager; sleep 3")
	t.Logf("after its restart: va %s, vc %s", state("va"), state("vc"))
	if !strings.HasPrefix(state("va"), "10 ") {
		t.Error("the file alone doesn't hold va")
	}
	if err := ReleaseHeld(s); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Second)
	t.Logf("given back: va %s, vc %s", state("va"), state("vc"))
	if strings.HasPrefix(state("va"), "10 ") || files() != before {
		t.Errorf("not as before: %s", files())
	}
	// Nobody has told it by command who runs va: then reading the configuration again is enough, also for an interface
	// it is using.
	sh(t, "kill $(pidof NetworkManager); sleep 2; ip addr flush dev va; ls /run/NetworkManager/devices; rm -rf /run/NetworkManager/devices; NetworkManager; sleep 3; nmcli connection up c-va")
	t.Logf("a new start: va %s", state("va"))
	if err := HoldRadio(s, mac, true); err != nil {
		t.Fatal(err)
	}
	t.Logf("held: va %s", state("va"))
	if text := sh(t, "cat "+RadioFile); strings.Contains(text, forcedNote) {
		t.Logf("reading the configuration again wasn't enough:\n%s", text)
	}
	if err := HoldRadio(s, mac, false); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Second)
	t.Logf("given back: va %s", state("va"))
	if strings.HasPrefix(state("va"), "10 ") || files() != before {
		t.Errorf("not as before: %s", files())
	}
}

// Holding and giving back while NetworkManager doesn't run: the file counts when it starts.
func TestRealNoNetworkManager(t *testing.T) {
	s := wifiVeth{real(t)}
	if _, err := exec.LookPath("nmcli"); err != nil {
		t.Skip("nmcli isn't installed")
	}
	wires(t)
	sh(t, "pkill -x NetworkManager; sleep 1; true")
	mac := strings.TrimSpace(sh(t, "cat "+sysNet+"/va/address"))
	for _, bus := range []string{"pkill -x dbus-daemon; sleep 1; rm -f /run/dbus/*; true", "mkdir -p /run/dbus; dbus-daemon --system --fork"} {
		sh(t, bus)
		if err := HoldRadio(s, mac, true); err != nil {
			t.Errorf("%s: %v", bus, err)
		}
		if err := HoldRadio(s, mac, false); err != nil {
			t.Errorf("%s: %v", bus, err)
		}
		if _, err := os.Stat(RadioFile); err == nil {
			t.Errorf("%s: the file stays", bus)
		}
	}
}
