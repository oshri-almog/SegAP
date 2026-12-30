package wifi

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// TestRealEgress sets the chains of egress.go with the real nft on veth interfaces that are named like hostapd's ports,
// and sends frames through them. It empties the ruleset, so it needs a network namespace of its own: a debian:trixie
// container with NET_ADMIN, nftables and iproute2.
//
//	SEGAP_NFT=1 ./wifi.test -test.run RealEgress -test.v
func TestRealEgress(t *testing.T) {
	if os.Getenv("SEGAP_NFT") != "1" {
		t.Skip("SEGAP_NFT isn't set")
	}
	const port = "segap-5g-v2"
	s := system.Real{}
	run := func(line string) {
		t.Helper()
		if err := s.Exec(strings.Fields(line)...); err != nil {
			t.Fatal(err)
		}
	}
	plug := func() {
		t.Helper()
		run("ip link add " + port + " type veth peer name peer0")
		run("ip link set " + port + " up")
		run("ip link set peer0 up")
	}
	// passes sends a frame out of the port as mac80211 does (protocol 0x0001), or as the bridge does.
	passes := func(proto uint16) bool {
		t.Helper()
		i, err := net.InterfaceByName(port)
		if err != nil {
			t.Fatal(err)
		}
		fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer syscall.Close(fd)
		frame := append([]byte{2, 0, 0, 0, 0, 2, 2, 0, 0, 0, 0, 1, 8, 0}, make([]byte, 60)...)
		to := &syscall.SockaddrLinklayer{Protocol: binary.NativeEndian.Uint16(binary.BigEndian.AppendUint16(nil, proto)), Ifindex: i.Index}
		err = syscall.Sendto(fd, frame, 0, to)
		if err != nil && !errors.Is(err, syscall.ENOBUFS) { // the rule's drop comes back as this
			t.Fatal(err)
		}
		return err == nil
	}
	check := func(when string, apart bool) {
		t.Helper()
		if passes(1) == apart || !passes(0x0800) {
			t.Errorf("%s: device to device %v, from the bridge %v", when, passes(1), passes(0x0800))
		}
	}

	m := New(s, t.Logf)
	m.PortsFile = t.TempDir() + "/ports.json"
	ports := []render.Port{{Name: "segap-5g-v1", Bridge: "b1"}, {Name: port, Bridge: "b2", Isolated: true, DropLocal: true}}
	data, _ := json.Marshal(ports)
	if err := os.WriteFile(m.PortsFile, data, 0o600); err != nil {
		t.Fatal(err)
	}
	a := &ap{ifname: "segap-5g", ports: ports}
	keep := func(when string) {
		t.Helper()
		if err := m.keepEgress(a); err != nil {
			t.Fatalf("%s: %v", when, err)
		}
	}
	run("nft flush ruleset")
	run("nft add table netdev other")
	if err := m.dropEgress("segap-5g"); err != nil {
		t.Error("nothing to remove: ", err)
	}
	early := m.keepEgress(a)
	t.Logf("before there is a port: %v", early)
	if early != nil && !noPortYet(early) {
		t.Error("this error isn't known")
	}
	plug()
	if early == nil {
		check("a port that came after its chain", true)
	}
	keep("with a port")
	check("with the chain", true)
	run("ip link del " + port)
	have, _, err := m.egressChains()
	t.Logf("after the port is gone: %v %v", have, err)
	plug()
	have, _, err = m.egressChains()
	t.Logf("after it came again: %v %v; kept apart: %v", have, err, !passes(1))
	if have[port] == passes(1) {
		t.Error("what is read back isn't what happens")
	}
	keep("a new port")
	check("a new port", true)

	run("nft flush ruleset")
	check("without the rules (the control)", false)
	keep("after a flush")
	check("after a flush", true)
	run("nft insert rule netdev sgap " + port + " accept")
	check("with somebody's accept before it (the control)", false)
	keep("a changed chain")
	check("a changed chain", true)

	// Somebody else starts hostapd again: the kernel announces the new port, and nobody looks at it for seconds.
	m.aps[a.ifname] = a
	ctx, cancel := context.WithCancel(context.Background())
	go func() { _ = system.WatchLinks(ctx, m.PortAppeared) }()
	time.Sleep(200 * time.Millisecond)
	var worst time.Duration
	for range 20 {
		run("ip link del " + port)
		run("nft flush ruleset") // also on a kernel that would have kept the chain
		run("ip link add " + port + " type veth peer name peer0")
		made := time.Now()
		run("ip link set " + port + " up")
		run("ip link set peer0 up")
		for passes(1) {
			if time.Since(made) > 5*time.Second {
				t.Fatal("an announced port stays without its chain")
			}
			time.Sleep(200 * time.Microsecond)
		}
		worst = max(worst, time.Since(made))
	}
	t.Logf("an announced port has its chain after %s at most (20 tries)", worst)
	if !passes(0x0800) {
		t.Error("nothing passes")
	}
	cancel()
	time.Sleep(200 * time.Millisecond)

	run("nft add table netdev other")
	run("nft add chain netdev sgap segap-2g-v1")
	if err := m.dropEgress("segap-5g"); err != nil {
		t.Error(err)
	}
	out, _ := s.Query("nft", "list", "ruleset")
	if strings.Contains(out, port) || !strings.Contains(out, "segap-2g-v1") {
		t.Errorf("left:\n%s", out)
	}
	if err := m.dropEgress("segap-2g"); err != nil {
		t.Error(err)
	}
	if out, _ := s.Query("nft", "list", "tables"); strings.TrimSpace(out) != "table netdev other" {
		t.Errorf("left:\n%s", out)
	}
	check("removed", false)
}
