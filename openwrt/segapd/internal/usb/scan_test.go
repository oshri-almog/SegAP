package usb

import (
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func TestFwFromBCD(t *testing.T) {
	for in, want := range map[string]string{"0181": "1.8.1", "0150": "1.5.0", "1234": "12.3.4", "0000": "0.0.0", "181": "", "01a1": ""} {
		if got := FwFromBCD(in); got != want {
			t.Errorf("%s: %q, want %q", in, got, want)
		}
	}
}

func TestScanFindsBoardsByVendorAndSerial(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	// A board without USB networking writes its serial with colons, in lower case.
	r.board("1-2", "2a:84:85:9d:0f:2f", ProductConsole, "", 0)
	r.phone("2-1", "usb1")
	// Another Espressif device (not HaLowRouter's product ids) is not a board; neither is a serial that isn't one.
	r.f.Files[SysUSB+"/3-1/idVendor"] = []byte("303a\n")
	r.f.Files[SysUSB+"/3-1/idProduct"] = []byte("1002\n")
	r.board("4-1", "nonsense", ProductNet, "eth9", 30)
	// USB interfaces are listed next to the devices: never taken as devices.
	r.f.Files[SysUSB+"/1-1:1.0/bInterfaceClass"] = []byte("02\n")

	s := ScanUSB(r.f)
	if len(s.Boards) != 2 {
		t.Fatalf("%+v", s.Boards)
	}
	a, b := s.Boards[0], s.Boards[1]
	if a.Serial != serialA || a.Product != ProductNet || a.Iface != "eth1" || a.Ifindex != 7 || a.Fw != "1.8.1" ||
		a.Tty != "ttyACM0" || a.MAC != "02:00:5e:10:20:30" || !a.Networking() {
		t.Fatalf("%+v", a)
	}
	if b.Serial != serialB || b.Product != ProductConsole || b.Iface != "" || b.Fw != "" || b.Tty != "ttyACM0" || b.Networking() {
		t.Fatalf("%+v", b)
	}
	if strings.Join(s.Others, ",") != "usb1" || strings.Join(s.Netdevs(), ",") != "eth1" || !s.IsBoardNetdev("eth1") || s.IsBoardNetdev("usb1") {
		t.Fatalf("others %v netdevs %v", s.Others, s.Netdevs())
	}
}

func TestScanFollowsReEnumeration(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	board := func() *Board { s := ScanUSB(r.f); return s.Board(serialA) }
	if b := board(); b == nil || b.Iface != "eth1" {
		t.Fatalf("%+v", b)
	}
	// Switched to uplink mode: the board comes back with a locally administered MAC as usb0 (P0, GL-MT1300).
	r.unplug("1-1")
	if b := board(); b != nil {
		t.Fatalf("still there: %+v", b)
	}
	r.board("1-1", serialA, ProductNet, "usb0", 12)
	if b := board(); b == nil || b.Iface != "usb0" || b.Ifindex != 12 {
		t.Fatalf("%+v", b)
	}
	// Mid-switch it can show up twice: the entry with the network interface counts.
	r.board("1-3", serialA, ProductConsole, "", 0)
	if b := board(); b == nil || b.Iface != "usb0" {
		t.Fatalf("%+v", b)
	}
}

func TestDecideTethering(t *testing.T) {
	cases := []struct {
		name string
		in   Tether
		want TetherAction
	}{
		{"no tethering section", Tether{}, TetherAction{}},
		{"no section, marker left", Tether{Marker: true}, TetherAction{Kind: "forget"}},
		{"on a board, nothing else", Tether{Exists: true, Ifname: "eth1", Boards: []string{"eth1"}}, TetherAction{Kind: "disable"}},
		{"on a board, a phone too", Tether{Exists: true, Ifname: "eth1", Boards: []string{"eth1"}, Others: []string{"usb1", "usb2"}},
			TetherAction{Kind: "switch", Ifname: "usb2"}},
		{"on the phone already", Tether{Exists: true, Ifname: "usb1", Boards: []string{"eth1"}, Others: []string{"usb1"}}, TetherAction{}},
		{"off by the user, names the board", Tether{Exists: true, Ifname: "eth1", Disabled: true, Boards: []string{"eth1"}}, TetherAction{Kind: "disable"}},
		{"off by the user", Tether{Exists: true, Ifname: "usb1", Disabled: true, Boards: []string{"eth1"}}, TetherAction{}},
		{"off by SegAP, names the board", Tether{Exists: true, Ifname: "eth1", Disabled: true, Marker: true, Boards: []string{"eth1"}}, TetherAction{Kind: "disable"}},
		{"off by SegAP, board there", Tether{Exists: true, Disabled: true, Marker: true, Boards: []string{"eth1"}}, TetherAction{}},
		{"off by SegAP, board re-enumerating", Tether{Exists: true, Ifname: "eth1", Disabled: true, Marker: true, NoBoardFor: 3 * time.Second}, TetherAction{}},
		{"off by SegAP, the board restarting", Tether{Exists: true, Ifname: "eth1", Disabled: true, Marker: true, NoBoardFor: time.Minute}, TetherAction{}},
		{"off by SegAP, no board, a phone to use", Tether{Exists: true, Ifname: "eth1", Disabled: true, Marker: true, Others: []string{"usb1"}, NoBoardFor: NoBoardGrace},
			TetherAction{Kind: "restore"}},
		{"off by SegAP, no board for a while", Tether{Exists: true, Ifname: "eth1", Disabled: true, Marker: true, NoBoardFor: RestartGrace},
			TetherAction{Kind: "restore"}},
		{"off by SegAP, GL moved it to a phone", Tether{Exists: true, Ifname: "usb1", Disabled: true, Marker: true, Boards: []string{"usb0"}, Others: []string{"usb1"}},
			TetherAction{Kind: "restore"}},
		{"turned on again by someone", Tether{Exists: true, Ifname: "usb1", Marker: true, Boards: []string{"eth1"}, Others: []string{"usb1"}},
			TetherAction{Kind: "forget"}},
		{"turned on again, on the board", Tether{Exists: true, Ifname: "usb0", Marker: true, Boards: []string{"usb0"}}, TetherAction{Kind: "disable"}},
	}
	for _, c := range cases {
		if got := DecideTethering(c.in); got != c.want {
			t.Errorf("%s: %+v, want %+v", c.name, got, c.want)
		}
	}
}

func TestTetheringTakenOffTheBoardAndGivenBack(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	want := []string{
		"cat > /etc/segap/state/tethering-off",
		"uci -t /tmp/segap/.uci batch <<'EOF'\nset network.tethering.disabled='1'\ndelete network.tethering.ifname\ncommit network\nEOF",
		"ifdown tethering",
		"ubus call network reload",
		"fw4 reload", // the interface leaves GL's wan zone
	}
	for _, w := range want {
		if !r.has(w) {
			t.Fatalf("missing %q in\n%s", w, r.calls())
		}
	}
	for _, never := range []string{"ifup", "/etc/init.d/network", tetherUpCall} {
		if r.has(never) {
			t.Fatalf("%q in\n%s", never, r.calls())
		}
	}
	if st := r.m.Status(c); st.Tethering == nil || !st.Tethering.Disabled || !st.Tethering.BySegap {
		t.Fatalf("%+v", st.Tethering)
	}
	// Next pass: nothing more to do.
	r.f.Reset()
	r.pass(c)
	if r.has("uci") || r.has("ifdown") {
		t.Fatalf("again:\n%s", r.calls())
	}
	// Mode switch: the board is gone for a few seconds (no restore), then back as usb0 and GL's hotplug points
	// tethering at it (disabled stays: GL's reload keeps it down).
	r.unplug("1-1")
	r.clk.advance(2 * time.Second)
	r.pass(c)
	r.clk.advance(4 * time.Second)
	r.pass(c)
	if r.broughtUp() {
		t.Fatalf("restored during a re-enumeration:\n%s", r.calls())
	}
	// Unplugged for good: given back after the grace time, once. Its interface is gone and no other USB one is
	// there, so tethering is only switched back on (no ifup: GL's hotplug sets it up when a USB interface comes).
	r.clk.advance(RestartGrace)
	r.f.Reset()
	r.pass(c)
	if !r.has("uci -t /tmp/segap/.uci batch <<'EOF'\ndelete network.tethering.disabled\ncommit network\nEOF") || r.broughtUp() ||
		!r.has("rm -f /etc/segap/state/tethering-off") {
		t.Fatalf("not restored:\n%s", r.calls())
	}
	r.f.Reset()
	r.clk.advance(2 * time.Second)
	r.pass(c)
	if r.has("uci") || r.broughtUp() {
		t.Fatalf("restored twice:\n%s", r.calls())
	}
	// A phone plugged in meanwhile: the restore points tethering at it and brings it up (GL's choice).
	r2 := newRig(t)
	r2.board("1-1", serialA, ProductNet, "eth1", 7)
	r2.pass(c)
	r2.unplug("1-1")
	r2.pass(c)
	r2.phone("2-1", "usb1")
	r2.clk.advance(RestartGrace)
	r2.f.Reset()
	r2.pass(c)
	if !r2.has("uci -t /tmp/segap/.uci batch <<'EOF'\nset network.tethering.ifname='usb1'") || !r2.has("ip link set dev usb1 up") || !r2.has(tetherUpCall) {
		t.Fatalf("%s", r2.calls())
	}
}

func TestTetheringMovesToAPhone(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	r.phone("2-1", "usb1")
	r.pass(r.cfg(cfgWith(rc32Link("u1", serialA, ""), "")))
	if !r.has("uci -t /tmp/segap/.uci batch <<'EOF'\nset network.tethering.ifname='usb1'\ncommit network\nEOF") || !r.has("ifup tethering") ||
		r.has("ifdown") || r.has("cat > /etc/segap/state/tethering-off") {
		t.Fatalf("%s", r.calls())
	}
}

func TestStopGivesTetheringBack(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	r.pass(r.cfg(cfgWith(rc32Link("u1", serialA, ""), "")))
	r.f.Reset()
	if err := r.m.Stop(); err != nil {
		t.Fatal(err)
	}
	if !r.has(tetherUpCall) || r.f.Files["/etc/segap/state/tethering-off"] != nil {
		t.Fatalf("%s", r.calls())
	}
	// Its interface still exists: tethering gets it back.
	if uciValue(r.f, "network", "tethering", "disabled") != "" || uciValue(r.f, "network", "tethering", "ifname") != "eth1" {
		t.Fatalf("%s", r.calls())
	}
	// Without SegAP having turned it off, stop leaves tethering alone.
	r2 := newRig(t)
	if err := Cleanup(r2.f, DefaultPaths(), true, t.Logf); err != nil || r2.broughtUp() || r2.has("uci") {
		t.Fatalf("%v\n%s", err, r2.calls())
	}
}

func uciValue(f *system.Fake, cfg, sec, opt string) string {
	for _, s := range f.UCI.Sections(cfg) {
		if s.Name == sec {
			return s.Get(opt)
		}
	}
	return ""
}

// GL's 31-tethering, on a remove while SegAP has tethering off: the interface is gone, so it deletes the ifname
// (and its add branch sets it again only while tethering is on).
func (r *rig) glRemovesIfname() {
	if uciValue(r.f, "network", "tethering", "ifname") == "" {
		return
	}
	if err := r.f.UCI.Batch("delete network.tethering.ifname\n"); err != nil {
		r.t.Fatal(err)
	}
}

func TestTetheringRestoreSetsTheIfnameGLDeleted(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	if m := string(r.f.Files["/etc/segap/state/tethering-off"]); !strings.Contains(m, `"ifname":"eth1"`) {
		t.Fatalf("marker %s", m)
	}
	// The board re-enumerated (a mode switch and back) while tethering was off.
	r.unplug("1-1")
	r.pass(c)
	r.glRemovesIfname()
	r.board("1-1", serialA, ProductNet, "eth1", 9)
	r.pass(c)
	// A second correction keeps the original interface in the marker.
	if m := string(r.f.Files["/etc/segap/state/tethering-off"]); !strings.Contains(m, `"ifname":"eth1"`) {
		t.Fatalf("marker %s", m)
	}
	r.f.Reset()
	if err := r.m.Stop(); err != nil {
		t.Fatal(err)
	}
	for _, w := range []string{"uci -t /tmp/segap/.uci batch <<'EOF'\nset network.tethering.ifname='eth1'\ndelete network.tethering.disabled\ncommit network\nEOF",
		"ip link set dev eth1 up", tetherUpCall, "rm -f /etc/segap/state/tethering-off"} {
		if !r.has(w) {
			t.Fatalf("missing %q in\n%s", w, r.calls())
		}
	}
	if strings.Index(r.calls(), "ip link set dev eth1 up") > strings.Index(r.calls(), tetherUpCall) {
		t.Fatal("ifup before the link is up")
	}
	if uciValue(r.f, "network", "tethering", "ifname") != "eth1" || uciValue(r.f, "network", "tethering", "disabled") != "" {
		t.Fatalf("%s", r.f.UCI.Show("network"))
	}

	// The marker's interface is gone (the board is usb0 now): GL's choice, the last USB interface that isn't a
	// *wwan* one (and never the router's own wan).
	r2 := newRig(t)
	r2.board("1-1", serialA, ProductNet, "eth1", 7)
	r2.pass(c)
	r2.unplug("1-1")
	r2.pass(c)
	r2.glRemovesIfname()
	r2.board("1-1", serialA, ProductNet, "usb0", 12)
	r2.f.Files["/sys/class/net/wwan0/ifindex"] = []byte("30\n")
	r2.f.Links["/sys/class/net/wwan0"] = "../../devices/platform/1e1c0000.xhci/usb1/1-2/1-2:1.4/net/wwan0"
	r2.pass(c)
	r2.f.Reset()
	if err := r2.m.Stop(); err != nil {
		t.Fatal(err)
	}
	if !r2.has("uci -t /tmp/segap/.uci batch <<'EOF'\nset network.tethering.ifname='usb0'\n") || !r2.has("ip link set dev usb0 up") || !r2.has(tetherUpCall) {
		t.Fatalf("%s", r2.calls())
	}
}

func TestTetheringRestoreWithoutAUsbInterface(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	// Unplugged for good while tethering was off; GL deleted the ifname.
	r.unplug("1-1")
	r.pass(c)
	r.glRemovesIfname()
	r.clk.advance(RestartGrace)
	r.f.Reset()
	r.pass(c)
	// Switched back on for GL (its hotplug sets the interface when a USB one comes), but no ifname and no ifup.
	if !r.has("uci -t /tmp/segap/.uci batch <<'EOF'\ndelete network.tethering.disabled\ncommit network\nEOF") ||
		r.broughtUp() || r.has("set network.tethering.ifname") || r.f.Files["/etc/segap/state/tethering-off"] != nil {
		t.Fatalf("%s", r.calls())
	}
	if uciValue(r.f, "network", "tethering", "ifname") != "" || uciValue(r.f, "network", "tethering", "disabled") != "" {
		t.Fatalf("%s", r.f.UCI.Show("network"))
	}
}

// tetherUpCall is how a hand-back brings GL's tethering up (after "ubus call network reload"): no ifup.
const tetherUpCall = "ubus call network.interface up '{\"interface\":\"tethering\"}'"

// broughtUp: GL's tethering was brought up (ifup, or the hand-back's netifd reload and up).
func (r *rig) broughtUp() bool { return r.has("ifup") || r.has("ubus call network") }

// The user had tethering off, on what is now a board: the name goes (the board would be in GL's wan zone), and stop
// puts it back without turning tethering on.
func TestTetheringTheUserTurnedOffStaysOff(t *testing.T) {
	r := newRig(t)
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	if err := r.f.UCI.Batch("set network.tethering.disabled='1'\n"); err != nil {
		t.Fatal(err)
	}
	c := r.cfg(cfgWith(phoneLink("p1", serialA, ""), ""))
	r.pass(c)
	if uciValue(r.f, "network", "tethering", "ifname") != "" || !r.has("fw4 reload") || r.has("ifdown") {
		t.Fatalf("%s", r.calls())
	}
	r.f.Reset()
	r.pass(c)
	if r.has("uci") || r.has("fw4") {
		t.Fatalf("again:\n%s", r.calls())
	}
	if err := r.m.Stop(); err != nil {
		t.Fatal(err)
	}
	if uciValue(r.f, "network", "tethering", "ifname") != "eth1" || uciValue(r.f, "network", "tethering", "disabled") != "1" || r.broughtUp() {
		t.Fatalf("%s", r.calls())
	}
}
