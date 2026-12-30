package system

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestTcPlace(t *testing.T) {
	own := tcFilter{1, etherLocal, TcDropHandle, "matchall", true}
	ip := tcFilter{1, 0x0800, 0x80000800, "u32", false}
	for _, c := range []struct {
		name    string
		list    []tcFilter
		pref    uint32
		own     bool
		blocked bool
	}{
		{"nothing there", nil, 1, false, false},
		{"SegAP's own", []tcFilter{{Pref: 1, Proto: etherLocal, Kind: "matchall"}, own}, 1, true, false},
		{"another program's for IP, same preference: the next one", []tcFilter{ip}, 2, false, false},
		{"an equal filter of another program isn't SegAP's", []tcFilter{{1, etherLocal, 1, "matchall", true}}, 2, false, true},
		{"one for every protocol comes first", []tcFilter{{1, etherAll, 1, "matchall", false}}, 2, false, true},
		{"one for every protocol after SegAP's", []tcFilter{own, {2, etherAll, 1, "matchall", false}}, 1, true, false},
		{"SegAP's mark on something that doesn't drop", []tcFilter{{1, etherLocal, TcDropHandle, "matchall", false}}, 2, false, true},
	} {
		if pref, isOwn, blocked := tcPlace(c.list); pref != c.pref || isOwn != c.own || blocked != c.blocked {
			t.Errorf("%s: %d %v %v", c.name, pref, isOwn, blocked)
		}
	}
}

func TestParseTcFilter(t *testing.T) {
	msg := tcMsg(7, TcDropHandle, egressParent, tcInfo(3), append(attr(tcaKind, cstr("matchall")), attr(tcaOptions, dropOptions())...))
	f, ok := parseTcFilter(msg)
	if !ok || !f.own() || f.Pref != 3 {
		t.Fatalf("%+v %v", f, ok)
	}
	if _, ok := parseTcFilter(append(msg, attr(tcaChain, ne.AppendUint32(nil, 5))...)); ok {
		t.Fatal("a filter in chain 5 is never reached by itself")
	}
	if _, ok := parseTcFilter(msg[:10]); ok {
		t.Fatal("a short message")
	}
}

func TestTcErrorNamesTheMissingModules(t *testing.T) {
	for _, e := range []error{syscall.ENOENT, syscall.EOPNOTSUPP} {
		if !errors.Is(tcError(e), ErrNoTc) {
			t.Fatal(e)
		}
	}
	if errors.Is(tcError(syscall.EPERM), ErrNoTc) || tcError(nil) != nil {
		t.Fatal("only what says that a part is missing")
	}
}

// The real kernel, where the test may change its network (a container with NET_ADMIN and NET_RAW): SEGAP_TC_TEST=1.
func TestTcDropInTheKernel(t *testing.T) {
	if os.Getenv("SEGAP_TC_TEST") == "" {
		t.Skip("SEGAP_TC_TEST is not set")
	}
	run := func(argv ...string) string {
		t.Helper()
		out, err := exec.Command(argv[0], argv[1:]...).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %v: %s", argv, err, out)
		}
		return string(out)
	}
	const dev, peer = "segap-2g-v1", "segap-peer"
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	seen, watched := make(chan string, 64), make(chan error, 1)
	go func() { watched <- WatchLinks(ctx, func(name string) { seen <- name }) }()
	time.Sleep(100 * time.Millisecond)
	run("ip", "link", "add", dev, "type", "veth", "peer", "name", peer)
	defer func() { _ = exec.Command("ip", "link", "del", dev).Run() }()
	start := time.Now()
	for name := ""; name != dev; {
		select {
		case name = <-seen:
		case <-time.After(2 * time.Second):
			t.Fatal("the new interface wasn't announced")
		}
	}
	t.Logf("announced after %v", time.Since(start))
	run("ip", "link", "set", dev, "up")
	run("ip", "link", "set", peer, "up")

	// passes reports how many of 20 frames of a protocol sent out of dev reach the peer.
	passes := func(proto uint16) int {
		t.Helper()
		in, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, int(htons(etherAll)))
		if err != nil {
			t.Fatal(err)
		}
		defer syscall.Close(in)
		idx, _ := ifIndex(peer)
		if err := syscall.Bind(in, &syscall.SockaddrLinklayer{Protocol: htons(etherAll), Ifindex: int(idx)}); err != nil {
			t.Fatal(err)
		}
		tv := syscall.NsecToTimeval(int64(200 * time.Millisecond))
		_ = syscall.SetsockoptTimeval(in, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv)
		out, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer syscall.Close(out)
		// An ordinary IPv4 frame; as mac80211 does, only the kernel's note of its protocol says 802_3.
		frame := append([]byte{2, 0, 0, 0, 0, 2, 2, 0, 0, 0, 0, 1, 8, 0}, []byte("SegAP test frame, padded to the smallest size of a frame")...)
		idx, _ = ifIndex(dev)
		for i := 0; i < 20; i++ {
			// A filter's drop comes back as ENOBUFS.
			_ = syscall.Sendto(out, frame, 0, &syscall.SockaddrLinklayer{Protocol: htons(proto), Ifindex: int(idx), Halen: 6})
		}
		n, buf := 0, make([]byte, 2048)
		for {
			k, _, err := syscall.Recvfrom(in, buf, 0)
			if err != nil {
				return n
			}
			if strings.Contains(string(buf[:k]), "SegAP test frame") {
				n++
			}
		}
	}
	r := Real{}
	if on, err := r.TcDrop(dev); on || err != nil {
		t.Fatal(on, err)
	}
	if n := passes(etherLocal); n != 20 {
		t.Fatalf("without the filter %d of 20 forwarded frames pass", n)
	}
	for i := 0; i < 2; i++ { // the second time: it is there already
		if err := r.SetTcDrop(dev, true); err != nil {
			t.Fatal(err)
		}
	}
	if on, err := r.TcDrop(dev); !on || err != nil {
		t.Fatal(on, err)
	}
	if a, b := passes(etherLocal), passes(0x0800); a != 0 || b != 20 {
		t.Fatalf("with the filter: %d of 20 forwarded frames and %d of 20 others pass", a, b)
	}
	if out := run("tc", "filter", "show", "dev", dev, "egress"); strings.Count(out, "handle 0x5e6a") != 1 || !strings.Contains(out, "protocol 802_3 pref 1 matchall") {
		t.Fatalf("tc shows:\n%s", out)
	}
	for i := 0; i < 2; i++ {
		if err := r.SetTcDrop(dev, false); err != nil {
			t.Fatal(err)
		}
	}
	if n := passes(etherLocal); n != 20 {
		t.Fatalf("after taking it off %d of 20 pass", n)
	}
	if !strings.Contains(run("tc", "qdisc", "show", "dev", dev), "clsact") {
		t.Fatal("the clsact qdisc went with the filter")
	}

	// Another program's filter with preference 1 stays, and SegAP's goes next to it.
	run("tc", "filter", "add", "dev", dev, "egress", "protocol", "ip", "pref", "1", "matchall", "action", "pass")
	if err := r.SetTcDrop(dev, true); err != nil {
		t.Fatal(err)
	}
	if out := run("tc", "filter", "show", "dev", dev, "egress"); !strings.Contains(out, "protocol ip pref 1 matchall") || !strings.Contains(out, "protocol 802_3 pref 2 matchall") {
		t.Fatalf("tc shows:\n%s", out)
	}
	if n := passes(etherLocal); n != 0 {
		t.Fatalf("%d of 20 pass", n)
	}
	if err := r.SetTcDrop(dev, false); err != nil {
		t.Fatal(err)
	}
	if out := run("tc", "filter", "show", "dev", dev, "egress"); !strings.Contains(out, "protocol ip pref 1 matchall") || strings.Contains(out, "802_3") {
		t.Fatalf("tc shows:\n%s", out)
	}
	// One that lets everything pass first: no claim.
	run("tc", "filter", "del", "dev", dev, "egress")
	run("tc", "filter", "add", "dev", dev, "egress", "protocol", "all", "pref", "1", "matchall", "action", "pass")
	if err := r.SetTcDrop(dev, true); !errors.Is(err, ErrForeignFilter) {
		t.Fatal(err)
	}
	// An ingress qdisc of another program in clsact's place stays.
	run("tc", "qdisc", "del", "dev", dev, "clsact")
	run("tc", "qdisc", "add", "dev", dev, "ingress")
	if err := r.SetTcDrop(dev, true); err == nil {
		t.Fatal("no filter is possible next to an ingress qdisc")
	}
	if !strings.Contains(run("tc", "qdisc", "show", "dev", dev), "ingress") {
		t.Fatal("the ingress qdisc is gone")
	}
	if err := r.SetTcDrop("no-such-dev", true); !IsNotExist(err) {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-watched:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("WatchLinks didn't end")
	}
}
