package apply

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

var guestPort = render.Port{Name: "segap-2g-v2", Bridge: "br-sg-g2", Isolated: true, DropLocal: true}

// nftEgress makes the fake's nft know egress chains (kernel 5.16 and later); without it `nft` fails as on 5.10.
func nftEgress(f *system.Fake) map[string]bool {
	chains := map[string]bool{}
	f.OnQuery = func(argv []string) (string, bool) {
		if l := strings.Join(argv, " "); strings.HasPrefix(l, "nft list chain netdev segap ") && chains[argv[len(argv)-1]] {
			dev := argv[len(argv)-1]
			return "table netdev segap {\n\tchain " + dev + " {\n\t\ttype filter hook egress device \"" + dev + "\" priority filter; policy accept;\n\t\tmeta protocol 0x0001 drop\n\t}\n}\n", true
		}
		return "", false
	}
	return chains
}

// egressSys is a fake whose `nft -f -` makes the chains.
type egressSys struct {
	*system.Fake
	chains map[string]bool
}

func (s egressSys) ExecInput(stdin string, argv ...string) error {
	err := s.Fake.ExecInput(stdin, argv...)
	if _, rest, ok := strings.Cut(stdin, "add chain netdev segap "); ok && err == nil {
		s.chains[strings.Fields(rest)[0]] = true
	}
	return err
}

func (s egressSys) Exec(argv ...string) error {
	err := s.Fake.Exec(argv...)
	if strings.HasPrefix(strings.Join(argv, " "), "nft delete chain netdev segap ") {
		delete(s.chains, argv[len(argv)-1])
	}
	return err
}

func TestAttachPortSetsTheFilterFirst(t *testing.T) {
	f := system.NewFake()
	filter, err := AttachPort(f, guestPort)
	if err != nil || filter != nil {
		t.Fatal(filter, err)
	}
	want := []string{
		"tc filter add dev segap-2g-v2 egress",
		"ip link set dev segap-2g-v2 master br-sg-g2",
		"echo 0 > /sys/class/net/segap-2g-v2/brport/hairpin_mode",
		"echo 1 > /sys/class/net/segap-2g-v2/brport/isolated",
		"echo 1 > /proc/sys/net/ipv6/conf/segap-2g-v2/disable_ipv6",
		"ip link set dev segap-2g-v2 up",
	}
	if calls(f) != strings.Join(want, "\n") {
		t.Fatalf("calls:\n%s", calls(f))
	}
}

func TestWithoutTcNftablesFiltersWhereItCan(t *testing.T) {
	f := system.NewFake()
	f.TcErr = system.ErrNoTc
	s := egressSys{f, nftEgress(f)}
	if filter, err := AttachPort(s, guestPort); filter != nil || err != nil {
		t.Fatal(filter, err)
	}
	if !strings.HasPrefix(calls(f), "nft -f - <<'EOF'\nadd table netdev segap\n") || !strings.Contains(calls(f), "add rule netdev segap segap-2g-v2 meta protocol 0x0001 drop") {
		t.Fatalf("calls:\n%s", calls(f))
	}
	f.Reset()
	on := guestPort
	on.Isolated, on.DropLocal = false, false
	if filter, err := AttachPort(s, on); filter != nil || err != nil {
		t.Fatal(filter, err)
	}
	if !strings.HasPrefix(calls(f), "nft delete chain netdev segap segap-2g-v2\n") {
		t.Fatalf("calls:\n%s", calls(f))
	}
}

// running is a router with SegAP on and the Guest network's port attached.
func running(t *testing.T) (*system.Fake, *Engine, *time.Time) {
	t.Helper()
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, two(""), si))
	clock := time.Unix(1000, 0)
	e.Now = func() time.Time { return clock }
	e.quietUntil = time.Time{}
	addDev(f, "segap-2g-v2")
	f.Files["/sys/class/net/segap-2g-v2/ifindex"] = []byte("53\n")
	return f, e, &clock
}

func TestWithoutAnyFilterTheNetworkRunsAndSaysSo(t *testing.T) {
	f, e, clock := running(t)
	f.TcErr = system.ErrNoTc
	e.EnsurePorts()
	if !f.HasCall("ip link set dev segap-2g-v2 master br-sg-g2") || !f.HasCall("ip link set dev segap-2g-v2 up") {
		t.Fatalf("the network must stay on:\n%s", calls(f))
	}
	if why := e.OpenBridges(); len(why) != 1 || !strings.Contains(why["br-sg-g2"], "kmod-sched-core") {
		t.Fatalf("%v", why)
	}
	// Tried again, but not at every pass.
	f.Reset()
	e.EnsurePorts()
	if len(f.Calls) != 0 {
		t.Fatalf("calls:\n%s", calls(f))
	}
	// The user installs the package.
	f.TcErr = nil
	*clock = clock.Add(portRecheck)
	e.EnsurePorts()
	if !f.TcDrops["segap-2g-v2"] || len(e.OpenBridges()) != 0 {
		t.Fatalf("%v\n%s", e.OpenBridges(), calls(f))
	}
}

func TestForeignFilterIsReported(t *testing.T) {
	f, e, _ := running(t)
	f.TcErr = system.ErrForeignFilter
	e.EnsurePorts()
	if why := e.OpenBridges()["br-sg-g2"]; !strings.Contains(why, "another program's") || strings.Contains(why, "opkg") {
		t.Fatal(why)
	}
	// Nothing is said of a port that isn't there.
	f.Dirs["/sys/class/net"] = nil
	for path := range f.Files {
		if strings.Contains(path, "/segap-2g-v2/") {
			delete(f.Files, path)
		}
	}
	if len(e.OpenBridges()) != 0 {
		t.Fatal(e.OpenBridges())
	}
}

// foreignSys is a fake where another program's filter comes before SegAP's while theirs is true.
type foreignSys struct {
	egressSys
	theirs *bool
}

func (s foreignSys) TcDrop(dev string) (bool, error) {
	if *s.theirs && s.TcDrops[dev] {
		return false, system.ErrForeignFilter
	}
	return s.egressSys.TcDrop(dev)
}

func (s foreignSys) SetTcDrop(dev string, on bool) error {
	if on && *s.theirs {
		return system.ErrForeignFilter
	}
	return s.egressSys.SetTcDrop(dev, on)
}

func TestForeignFilterThatComesAndGoes(t *testing.T) {
	for _, egress := range []bool{false, true} {
		f, e, clock := running(t)
		theirs := false
		s := foreignSys{egressSys{f, nftEgress(f)}, &theirs}
		if !egress {
			f.Fail["nft -f -"] = system.ErrNoTc // "Not supported"
		}
		e.Sys = s
		e.EnsurePorts()
		theirs = true
		e.EnsurePorts()
		if open := len(e.OpenBridges()) != 0; open == egress || s.chains["segap-2g-v2"] != egress {
			t.Fatalf("nft egress %v: %v, chains %v", egress, e.OpenBridges(), s.chains)
		}
		// No work at every pass while it stays so.
		f.Reset()
		for i := 0; i < 20; i++ {
			*clock = clock.Add(5 * time.Second)
			e.EnsurePorts()
		}
		if f.HasCall("ip link set dev segap-2g-v2 master br-sg-g2") || (egress && len(f.Calls) != 0) {
			t.Fatalf("nft egress %v:\n%s", egress, calls(f))
		}
		// The other program takes its filter away: SegAP's own counts again, and the warning goes.
		theirs = false
		*clock = clock.Add(portRecheck)
		e.EnsurePorts()
		if len(e.OpenBridges()) != 0 {
			t.Fatalf("the warning stays: %v", e.OpenBridges())
		}
	}
}

// On a router that lacks the modules for good, the retries leave the log and the port alone.
func TestRetriesAreQuiet(t *testing.T) {
	f, e, clock := running(t)
	f.TcErr = system.ErrNoTc
	f.Fail["nft -f -"] = system.ErrNoTc
	lines := 0
	e.Logf = func(string, ...any) { lines++ }
	e.Sys = system.Logged{System: f, Logf: e.Logf}
	e.EnsurePorts()
	if len(e.OpenBridges()) != 1 || lines == 0 {
		t.Fatal(e.OpenBridges(), lines)
	}
	lines = 0
	f.Reset()
	for i := 0; i < 12; i++ { // a minute
		*clock = clock.Add(5 * time.Second)
		e.EnsurePorts()
	}
	if lines != 0 || len(f.Calls) > 2 || f.HasCall("ip link set dev segap-2g-v2 up") {
		t.Fatalf("%d log lines, calls:\n%s", lines, calls(f))
	}
	f.TcErr = nil
	*clock = clock.Add(portRecheck)
	e.EnsurePorts()
	if len(e.OpenBridges()) != 0 || lines != 1 {
		t.Fatalf("%v, %d log lines", e.OpenBridges(), lines)
	}
}

// Some kernels keep an egress chain whose interface is gone, bound to nothing.
func TestAChainWithoutItsInterfaceDoesNotCount(t *testing.T) {
	f := system.NewFake()
	f.Queries["nft list chain netdev segap segap-2g-v2"] = "table netdev segap {\n\tchain segap-2g-v2 {\n\t\ttype filter hook egress priority filter; policy accept;\n\t\tmeta protocol 0x0001 drop\n\t}\n}\n"
	if hasPortFilter(f, "segap-2g-v2") {
		t.Fatal("it filters nothing")
	}
}

func TestEnsurePortsPutsBackWhatIsLost(t *testing.T) {
	f, e, _ := running(t)
	e.EnsurePorts()
	brport := "/sys/class/net/segap-2g-v2/brport/"
	for _, c := range []struct {
		name string
		lose func()
	}{
		{"filter", func() { f.TcDrops["segap-2g-v2"] = false }},
		{"isolated", func() { f.Files[brport+"isolated"] = []byte("0\n") }},
		{"hairpin", func() { f.Files[brport+"hairpin_mode"] = []byte("1\n") }},
		{"new port after a restart of hostapd", func() {
			delete(f.TcDrops, "segap-2g-v2")
			delete(f.Files, brport+"isolated")
			delete(f.Files, brport+"hairpin_mode")
			delete(f.Dirs, "/sys/class/net/br-sg-g2/brif")
			f.Files["/sys/class/net/segap-2g-v2/ifindex"] = []byte("55\n")
		}},
	} {
		c.lose()
		e.EnsurePorts()
		if !f.TcDrops["segap-2g-v2"] || strings.TrimSpace(string(f.Files[brport+"isolated"])) != "1" ||
			strings.TrimSpace(string(f.Files[brport+"hairpin_mode"])) != "0" {
			t.Errorf("%s: not put right:\n%s", c.name, calls(f))
		}
		f.Reset()
		e.EnsurePorts()
		if len(f.Calls) != 0 {
			t.Errorf("%s: put right twice:\n%s", c.name, calls(f))
		}
	}
	// The switch is on, and a filter is left (the hotplug script's, at boot).
	f.Dirs["/sys/class/net"] = append(f.Dirs["/sys/class/net"], "segap-2g-v1")
	e.EnsurePorts()
	f.TcDrops["segap-2g-v1"] = true
	e.EnsurePorts()
	if f.TcDrops["segap-2g-v1"] {
		t.Error("devices that may see each other stay apart")
	}
}

func TestNftFilterIsLookedAtNowAndThen(t *testing.T) {
	f, e, clock := running(t)
	f.TcErr = system.ErrNoTc
	s := egressSys{f, nftEgress(f)}
	e.Sys = s
	e.EnsurePorts()
	if !s.chains["segap-2g-v2"] || len(e.OpenBridges()) != 0 {
		t.Fatalf("calls:\n%s", calls(f))
	}
	delete(s.chains, "segap-2g-v2") // nft flush ruleset
	*clock = clock.Add(portRecheck)
	e.EnsurePorts()
	if !s.chains["segap-2g-v2"] {
		t.Fatalf("calls:\n%s", calls(f))
	}
	f.Queries["nft list tables"] = "table inet segap\ntable netdev segap\n"
	if err := e.Stop(); err != nil || !f.HasCall("nft delete table netdev segap") {
		t.Fatalf("%v\n%s", err, calls(f))
	}
}

func TestSwitchChangedWhileRunning(t *testing.T) {
	si := mt1300(t)
	f, e, _ := running(t)
	e.EnsurePorts()
	mustApply(t, e, planFor(t, strings.Replace(two(""), `"devicesSeeEachOther":false`, `"devicesSeeEachOther":true`, 1), si))
	if f.TcDrops["segap-2g-v2"] {
		t.Fatal("the filter stays although the devices may see each other")
	}
	rep := mustApply(t, e, planFor(t, two(""), si))
	if !f.TcDrops["segap-2g-v2"] || len(rep.ReloadedRadios) != 0 {
		t.Fatalf("no filter after switching off: %+v", rep)
	}
}

func TestPortThatGoesDuringAnApply(t *testing.T) {
	si := mt1300(t)
	f, e, _ := running(t)
	e.EnsurePorts()
	on := planFor(t, strings.Replace(two(""), `"devicesSeeEachOther":false`, `"devicesSeeEachOther":true`, 1), si)
	const cmd = "ip link set dev segap-2g-v2 master br-sg-g2"
	f.OnExec = func(argv []string) error {
		if strings.Join(argv, " ") == cmd {
			f.Files["/sys/class/net/segap-2g-v2/ifindex"] = []byte("55\n") // hostapd's next one
			return errors.New("Cannot find device")
		}
		return nil
	}
	if _, err := e.Apply(on); err != nil {
		t.Fatalf("a port that is gone fails the apply: %v", err)
	}
	f.OnExec = nil
	f.Fail[cmd] = errors.New("no")
	if _, err := e.Apply(planFor(t, two(""), si)); err == nil {
		t.Fatal("a port that is there and can't be attached is an error")
	}
}

func TestFilterNewPort(t *testing.T) {
	ports := DefaultPaths().PortsFile
	f := system.NewFake()
	// At boot there is no port map yet: closed until segapd knows better.
	if err := FilterNewPort(f, ports, "segap-2g-v1"); err != nil || !f.TcDrops["segap-2g-v1"] {
		t.Fatal(err)
	}
	f = system.NewFake()
	f.Files[ports] = []byte(`[{"name":"segap-2g-v1","bridge":"br-sg-g1","dropLocal":false},{"name":"segap-2g-v2","bridge":"br-sg-g2","isolated":true,"dropLocal":true}]`)
	for _, dev := range []string{"segap-2g-v1", "segap-2g-v2", "segap-2g", "wlan0"} {
		if err := FilterNewPort(f, ports, dev); err != nil {
			t.Fatal(err)
		}
	}
	if len(f.TcDrops) != 1 || !f.TcDrops["segap-2g-v2"] {
		t.Fatalf("%v", f.TcDrops)
	}
}

func TestSetPortFilterOffWithoutTc(t *testing.T) {
	f := system.NewFake()
	f.TcErr = system.ErrNoTc
	if err := setPortFilter(f, "segap-2g-v1", false); err != nil || len(f.Calls) != 0 {
		t.Fatal(err, f.Calls)
	}
}

// nftables' way on the real kernel (a container with NET_ADMIN and nft): SEGAP_TC_TEST=1.
func TestNftDropInTheKernel(t *testing.T) {
	if os.Getenv("SEGAP_TC_TEST") == "" {
		t.Skip("SEGAP_TC_TEST is not set")
	}
	const dev = "segap-5g-v3"
	if out, err := exec.Command("ip", "link", "add", dev, "type", "dummy").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	defer func() { _ = exec.Command("ip", "link", "del", dev).Run() }()
	s := system.Real{}
	for i := 0; i < 2; i++ {
		if err := nftSetDrop(s, dev); err != nil {
			t.Fatal(err)
		}
	}
	out, _ := s.Query("nft", "list", "chain", "netdev", "segap", dev)
	if strings.Count(out, "drop") != 1 || !hasPortFilter(s, dev) {
		t.Fatal(out)
	}
	if err := setPortFilter(s, dev, false); err != nil || hasPortFilter(s, dev) {
		t.Fatal(err)
	}
}
