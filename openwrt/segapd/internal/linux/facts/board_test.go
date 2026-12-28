package facts

import (
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func TestForeignBoard(t *testing.T) {
	bind := func(f *system.Fake) {
		f.Queries[qShow+wiredUUID] = strings.Replace(f.Queries[qShow+wiredUUID], "connection.interface-name:", "connection.interface-name:eth1", 1)
	}
	noConnection := func(f *system.Fake) {
		edit(t, f, qStatus, "eth1:connected:"+wiredUUID, "eth1:disconnected:")
	}
	noBoardRoute := func(f *system.Fake) { drop(f, qRoute, `"gateway":"192.168.60.1"`) }
	onlyBoardRoute := func(f *system.Fake) { drop(f, qRoute, `"gateway":"192.168.50.1"`, `"gateway":"192.168.70.1"`) }
	noCable := func(f *system.Fake) {
		edit(t, f, qAddr, `"ifname":"eth0","flags":["BROADCAST","MULTICAST","UP","LOWER_UP"]`, `"ifname":"eth0","flags":["NO-CARRIER","BROADCAST","MULTICAST","UP"]`)
	}
	noAdapter := func(f *system.Fake) {
		drop(f, qAddr, `"ifname":"eth0"`)
		drop(f, qRoute, `"gateway":"192.168.50.1"`)
	}
	for _, c := range []struct {
		name  string
		edits []func(*system.Fake)
		want  bool
	}{
		{"measured: only the unbound profile, and a cable adapter exists", nil, false},
		{"the same, and the cable got no route at all", []func(*system.Fake){func(f *system.Fake) { drop(f, qRoute, `"gateway":"192.168.50.1"`) }}, false},
		{"the same with nothing else connected, but a cable is in", []func(*system.Fake){onlyBoardRoute}, false},
		{"the board is the only way out: no cable in the adapter", []func(*system.Fake){onlyBoardRoute, noCable}, true},
		{"no cable in the adapter, but Wi-Fi is the way out", []func(*system.Fake){noCable, func(f *system.Fake) { drop(f, qRoute, `"gateway":"192.168.50.1"`) }}, false},
		{"the unbound profile, and no other wired adapter", []func(*system.Fake){noAdapter}, true},
		{"a profile bound to the board", []func(*system.Fake){bind}, true},
		{"a profile bound to the board, without a default route", []func(*system.Fake){bind, noBoardRoute}, true},
		{"a default route that no profile made", []func(*system.Fake){noConnection}, true},
		{"nothing", []func(*system.Fake){noConnection, noBoardRoute}, false},
		{"set up by others, only watched", []func(*system.Fake){noBoardRoute, bind, func(f *system.Fake) { edit(t, f, qStatus, "eth1:connected:", "eth1:connected (externally):") }}, false},
		{"SegAP's own default route", []func(*system.Fake){noConnection, func(f *system.Fake) {
			edit(t, f, qRoute, `"gateway":"192.168.60.1","dev":"eth1","protocol":"dhcp"`, `"gateway":"192.168.60.1","dev":"eth1","protocol":"83"`)
		}}, false},
		{"a profile that can't be read", []func(*system.Fake){func(f *system.Fake) { delete(f.Queries, qShow+wiredUUID) }}, true},
	} {
		f := zero2w(t)
		for _, e := range c.edits {
			e(f)
		}
		if got := ForeignBoard(f, "eth1"); got != c.want {
			t.Errorf("%s: %v", c.name, got)
		}
		if len(f.Calls) != 0 {
			t.Fatalf("changed something: %v", f.Calls)
		}
	}
	if ForeignBoard(zero2w(t), "eth7") {
		t.Error("a board that is gone")
	}
}

func TestForeignBoardWithoutTools(t *testing.T) {
	routes := "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" +
		"eth1\t00000000\t0101A8C0\t0003\t0\t0\t101\t00000000\t0\t0\t0\neth0\t0001A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n"
	f := system.NewFake() // no ip
	f.Files["/proc/net/route"] = []byte(routes)
	if !ForeignBoard(f, "eth1") || ForeignBoard(f, "eth0") || ForeignBoard(f, "eth") {
		t.Fatal("by /proc")
	}
	for _, bad := range broken(routes) {
		f.Files["/proc/net/route"] = []byte(bad)
		_ = ForeignBoard(f, "eth1")
	}
	s := &failing{Fake: zero2w(t), errs: map[string]string{nmcliRun: notInstalled}}
	if !ForeignBoard(s, "eth1") { // without NetworkManager someone set that default route
		t.Fatal("no NetworkManager")
	}
}

// A NetworkManager that doesn't answer: a board with addresses of its own may well hold a connection, also one that is
// not a way to the internet.
func TestForeignBoardWhileNetworkManagerHangs(t *testing.T) {
	s := &failing{Fake: zero2w(t), errs: map[string]string{nmcliRun: hangs}}
	drop(s.Fake, qRoute, `"gateway":"192.168.60.1"`)
	if !ForeignBoard(s, "eth1") {
		t.Fatal("cut off")
	}
	s.Files[platform.UsbState] = []byte(`{"applied":{"addrs":[{"dev":"eth1","addr":"192.168.60.100/24"}]}}`)
	if ForeignBoard(s, "eth1") {
		t.Fatal("the address is SegAP's own")
	}
	s = &failing{Fake: zero2w(t), errs: map[string]string{"ip ": hangs}}
	if !ForeignBoard(s, "eth1") || ForeignBoard(s, "eth7") {
		t.Fatal("without ip")
	}
}

// slow is a system on which every question takes 40 s.
type slow struct {
	*failing
	now time.Time
}

func (s *slow) Query(argv ...string) (string, error) {
	s.now = s.now.Add(40 * time.Second)
	return s.failing.Query(argv...)
}

func TestForeignBoardsKeepsAnAnswerThatTookLong(t *testing.T) {
	s := &slow{failing: &failing{Fake: zero2w(t), errs: map[string]string{nmcliRun: hangs}}, now: time.Unix(1000, 0)}
	foreign := ForeignBoards(s, func() time.Time { return s.now })
	foreign("eth1")
	s.runs = nil
	if foreign("eth1"); len(s.runs) != 0 {
		t.Fatalf("the USB loop would do nothing but wait: %v", s.runs)
	}
}

func TestNmcliIsNotWaitedForLong(t *testing.T) {
	s := &failing{Fake: zero2w(t)}
	_, _ = Radios(s)
	_ = ForeignBoard(s, "eth1")
	n := 0
	for _, r := range s.runs {
		if strings.Contains(r, "nmcli") {
			n++
			if !strings.HasPrefix(r, "timeout 10 ") {
				t.Errorf("no end: %s", r)
			}
		}
	}
	if n == 0 {
		t.Fatal("nmcli was not asked")
	}
}

func TestForeignBoardsRunsNoProgramWhileNothingChanges(t *testing.T) {
	s := &failing{Fake: zero2w(t)}
	now := time.Unix(1000, 0)
	s.Files["/sys/class/net/eth1/ifindex"] = []byte("18\n")
	s.Files["/run/NetworkManager/devices/18"] = []byte("[device]\nmanaged=true\nconnection-uuid=" + wiredUUID + "\n")
	s.Files["/proc/net/route"] = []byte("eth1\t00000000\t0101A8C0\t0003\t0\t0\t101\t00000000\t0\t0\t0\n")
	foreign := ForeignBoards(s, func() time.Time { return now })
	asked := func() bool {
		s.runs = nil
		if foreign("eth1") {
			t.Fatal("foreign")
		}
		return len(s.runs) > 0
	}
	if !asked() || asked() {
		t.Fatal("the first answer is not kept")
	}
	for what, file := range map[string]string{"/proc/net/route": "", "/sys/class/net/eth1/ifindex": "19\n", "/run/NetworkManager/devices/19": "connection-uuid=x\n"} {
		s.Files[what] = []byte(file)
		if what == "/run/NetworkManager/devices/19" {
			s.Files["/sys/class/net/eth1/ifindex"] = []byte("19\n")
		}
		if !asked() || asked() {
			t.Fatalf("%s changed", what)
		}
	}
	now = now.Add(foreignFor)
	if !asked() {
		t.Fatal("kept too long")
	}
}

func TestStrayBoards(t *testing.T) {
	f := zero2w(t)
	b, err := StrayBoards(f)
	if err != nil || len(b) != 1 || b[0].Netdev != "eth1" || b[0].Profile != "netplan-eth0" {
		t.Fatalf("%+v %v", b, err)
	}
	edit(t, f, qStatus, "eth1:connected:"+wiredUUID, "eth1:unmanaged:")
	if b, _ = StrayBoards(f); len(b) != 0 {
		t.Fatalf("%+v", b)
	}
}
