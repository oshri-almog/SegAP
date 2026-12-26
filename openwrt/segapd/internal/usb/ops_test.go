package usb

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// The board's console answers (rc32-0f1e, fw 1.8.1).
func (r *rig) boardConsole() {
	r.con.answers["status"] = string(fixture(r.t, "console-status.txt"))
	r.con.answers["config"] = string(fixture(r.t, "console-config.txt"))
	r.con.answers["config set *"] = "ERR unknown command (try: help)\n12-22 12:41:00 config: saved\nOK saved, rebooting\n"
}

func TestDirectionSwitchTellsTheBoardFirst(t *testing.T) {
	r := newRig(t)
	r.boardConsole()
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	var saved []string
	r.m.OnLinkMode = func(id, mode string) error { saved = append(saved, id+" "+mode); return nil }

	target := c.UsbLink("u1").Clone()
	target.Mode = config.ModePhoneRouter
	if err := r.m.Direction(target); err != nil {
		t.Fatal(err)
	}
	if st := r.m.Status(c); st.Links[0].Op != "Switching the board to uplink mode... (about 15 s)" {
		t.Fatalf("%+v", st.Links[0])
	}
	// A second operation on the same board waits.
	if err := r.m.SetUp(target); err == nil || !strings.Contains(err.Error(), "wait until the board has finished: switching the board to uplink mode") {
		t.Fatalf("%v", err)
	}
	r.q.drain()
	// status, then config (it has wan_admin: the user's choice is kept), then the uplink mode with the link's
	// static address. The link is saved only after the board's OK.
	want := []string{"status", "config",
		`config set {"usb":{"mode":"wan"},"wan":{"ifs":{"usb":{"dhcp":false,"dns1":"1.1.1.1","dns2":"8.8.8.8","gw":"10.48.1.1","ip":"10.48.1.2","mask":"255.255.255.0"}}}}`}
	if strings.Join(r.con.lines, "\n") != strings.Join(want, "\n") || r.con.ttys[0] != "ttyACM0" {
		t.Fatalf("console:\n%s", strings.Join(r.con.lines, "\n"))
	}
	if strings.Join(saved, ",") != "u1 PHONE_ROUTER" {
		t.Fatalf("%v", saved)
	}
	// Shown as busy until the board is back: down (restarting), then up with an answer.
	if st := r.m.Status(c); st.Links[0].Op == "" {
		t.Fatal("op ended before the board was back")
	}
	r.unplug("1-1")
	r.pass(c)
	r.board("1-1", serialA, ProductNet, "usb0", 12)
	c = r.cfg(cfgWith(phoneLink("u1", serialA, ""), ""))
	r.f.OnQuery = func(argv []string) (string, bool) {
		return "10.48.1.2 REACHABLE", argv[0] == "ip" && argv[1] == "neigh"
	}
	r.pass(c)
	if st := r.m.Status(c); st.Links[0].Op != "" || st.Links[0].State != "up" || st.Links[0].Reason != "" {
		t.Fatalf("%+v", st.Links[0])
	}
}

func TestDirectionFailures(t *testing.T) {
	r := newRig(t)
	r.boardConsole()
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	saved := false
	r.m.OnLinkMode = func(id, mode string) error { saved = true; return nil }
	target := c.UsbLink("u1").Clone()
	target.Mode = config.ModePhoneRouter

	// Firmware without the USB uplink mode.
	r.con.answers["status"] = strings.Replace(string(fixture(t, "console-status.txt")), `"usb_modes":["off","lan","wan"]`, `"usb_modes":["off","lan"]`, 1)
	_ = r.m.Direction(target)
	r.q.drain()
	if st := r.m.Status(c); st.Links[0].OpError != "this board's firmware has no USB uplink mode - update it first" || saved {
		t.Fatalf("%+v", st.Links[0])
	}
	// The board refuses the change.
	r.boardConsole()
	r.con.answers["config set *"] = "ERR unknown command (try: help)\nERR wan.ifs.usb.ip: not in the subnet\n"
	_ = r.m.Direction(target)
	r.q.drain()
	if st := r.m.Status(c); st.Links[0].OpError != "the board refused: wan.ifs.usb.ip: not in the subnet" || saved {
		t.Fatalf("%+v", st.Links[0])
	}
	// No answer on the console.
	r.con.answers["config set *"] = "ERR unknown command (try: help)\n"
	_ = r.m.Direction(target)
	r.q.drain()
	if st := r.m.Status(c); !strings.Contains(st.Links[0].OpError, "didn't confirm") || saved {
		t.Fatalf("%+v", st.Links[0])
	}
	// Flashing/safe mode; a board that isn't HaLowRouter; the console can't be opened.
	r.con.answers["status"] = strings.Replace(string(fixture(t, "console-status.txt")), `"wan_admin":true`, `"wan_admin":true,"paused":"maintenance"`, 1)
	_ = r.m.Direction(target)
	r.q.drain()
	if st := r.m.Status(c); !strings.Contains(st.Links[0].OpError, "flashing/safe mode") {
		t.Fatalf("%+v", st.Links[0])
	}
	r.con.answers["status"] = "ESP-ROM:esp32s3\n"
	_ = r.m.Direction(target)
	r.q.drain()
	if st := r.m.Status(c); st.Links[0].OpError != "the board on USB didn't answer like a HaLowRouter board" {
		t.Fatalf("%+v", st.Links[0])
	}
	r.con.err = errors.New("/dev/ttyACM0: input/output error")
	_ = r.m.Direction(target)
	r.q.drain()
	if st := r.m.Status(c); !strings.Contains(st.Links[0].OpError, "input/output error") {
		t.Fatalf("%+v", st.Links[0])
	}
	// The board is said to be in LAN mode (no admin question).
	r.con.err = nil
	r.boardConsole()
	r.con.lines = nil
	_ = r.m.SetUp(c.UsbLink("u1"))
	r.q.drain()
	if strings.Join(r.con.lines, "|") != `status|config set {"usb":{"mode":"lan"}}` {
		t.Fatalf("%v", r.con.lines)
	}
	// Uplink mode on a board without a wan_admin setting yet: it is turned on.
	r.con.answers["config"] = strings.Replace(string(fixture(t, "console-config.txt")), `,"wan_admin":true`, "", 1)
	r.con.lines = nil
	r.m.ops = map[string]*op{}
	_ = r.m.Direction(target)
	r.q.drain()
	if !strings.Contains(r.con.lines[2], `"usb":{"mode":"wan","wan_admin":true}`) {
		t.Fatalf("%v", r.con.lines)
	}
}

func TestEnableNetworkingAddsTheLinkWhenTheBoardIsBack(t *testing.T) {
	r := newRig(t)
	r.boardConsole()
	r.board("1-1", serialA, ProductConsole, "", 0)
	c := r.cfg(cfgWith("", ""))
	r.pass(c)
	// The new board without USB networking was probed over its console once.
	st := r.m.Status(c)
	if len(st.Boards) != 1 || st.Boards[0].Probe == nil || st.Boards[0].Probe.Summary == nil || st.Boards[0].Probe.Summary.Hostname != "rc32-0f1e" {
		t.Fatalf("%+v", st.Boards)
	}
	r.con.lines = nil
	r.pass(c)
	if len(r.con.lines) != 0 {
		t.Fatalf("probed again: %v", r.con.lines)
	}
	if err := r.m.EnableNetworking(serialA, nil, c.SuggestUsbLink(serialA, "", config.ModeRC32Router, nil)); err != nil {
		t.Fatal(err)
	}
	r.q.drain()
	if strings.Join(r.con.lines, "|") != `status|config set {"usb":{"mode":"lan"}}` {
		t.Fatalf("%v", r.con.lines)
	}
	// Back with USB networking: the link comes, named after the board.
	r.unplug("1-1")
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	res := r.pass(c)
	if len(res.AddLinks) != 1 || res.AddLinks[0].Serial != serialA || res.AddLinks[0].Name != "rc32-0f1e" || res.AddLinks[0].ID != "u1" ||
		res.AddLinks[0].Mode != config.ModeRC32Router {
		t.Fatalf("%+v", res.AddLinks)
	}
	if res := r.pass(c); len(res.AddLinks) != 0 {
		t.Fatal("added twice")
	}
	// A promise is kept for 2 minutes only.
	_ = r.m.EnableNetworking(serialB, nil, c.SuggestUsbLink(serialB, "", config.ModeRC32Router, nil))
	r.board("1-2", serialB, ProductConsole, "", 0)
	r.pass(c)
	r.q.drain()
	r.clk.advance(PendingGrace + time.Second)
	r.pass(c)
	r.unplug("1-2")
	r.board("1-2", serialB, ProductNet, "eth2", 8)
	if res := r.pass(c); len(res.AddLinks) != 0 {
		t.Fatalf("%+v", res.AddLinks)
	}
}

func TestPasswordResetAndMoveSubnet(t *testing.T) {
	r := newRig(t)
	r.boardConsole()
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	if err := r.m.ResetPassword(serialA, "u1", "abc"); err == nil {
		t.Fatal("too short")
	}
	if err := r.m.ResetPassword(serialA, "u1", "s3cret-pass"); err != nil {
		t.Fatal(err)
	}
	r.q.drain()
	if r.con.lines[0] != `config set {"sys":{"admin_pass":"s3cret-pass"}}` || r.m.Logins.Get(serialA).Pass != "s3cret-pass" {
		t.Fatalf("%v %+v", r.con.lines, r.m.Logins.Get(serialA))
	}
	// A free 192.168.K.0/24: not 170-177 (networks behind the board), never 178, not 179 (the link's own now).
	c = r.cfg(cfgWith(rc32Link("u1", serialA, `,"remoteSubnets":["192.168.170.0/23","192.168.172.0/22","192.168.176.0/23"]`), ""))
	r.udhcpcRuns("u1", "eth1", "1000")
	r.pass(c)
	r.m.Dhcp(bound("eth1", "192.168.179.100", "192.168.179.1"))
	r.pass(c)
	k, err := r.m.FreeOctet("u1")
	if err != nil || k != 180 {
		t.Fatalf("%d %v", k, err)
	}
	r.con.lines = nil
	r.m.ops = map[string]*op{}
	if err := r.m.MoveSubnet(c.UsbLink("u1"), k); err != nil {
		t.Fatal(err)
	}
	r.q.drain()
	if !strings.Contains(r.con.lines[0], `"ip":"192.168.180.1"`) {
		t.Fatalf("%v", r.con.lines)
	}
}

func TestPollingTheBoard(t *testing.T) {
	b := newFakeBoard(t)
	r := newRig(t)
	r.m.HTTP = b.http()
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	// The board is at 127.0.0.1 here (the fake board's server).
	c := r.cfg(cfgWith(rc32Link("u1", serialA, `,"remoteSubnets":[]`), ""))
	r.f.Queries["ip -4 -o addr show"] = ""
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.m.Dhcp(DhcpEvent{Event: "bound", Interface: "eth1", IP: "127.0.0.2", Mask: "24", Router: "127.0.0.1"})
	r.pass(c)
	l := r.link("u1")
	if l.Board == nil || l.Board.Summary == nil || l.Board.Summary.Hostname != "rc32-0f1e" || len(l.Board.Units) != 3 || l.Board.Devices != 4 ||
		l.Board.Error != "" || l.Board.StatusAt == 0 {
		t.Fatalf("%+v", l.Board)
	}
	st := r.m.Status(c)
	// via HaLow: each device once, without the router's own end of the USB link.
	if len(st.Devices) != 3 || st.Devices[0].LinkID != "u1" {
		t.Fatalf("%+v", st.Devices)
	}
	// Devices every 5 s, status every 15 s; ?watch=1 only while watched (then status every 5 s too).
	b.requests = nil
	r.clk.advance(5 * time.Second)
	r.pass(c)
	if strings.Join(b.requests, ",") != "GET /api/clients" {
		t.Fatalf("%v", b.requests)
	}
	r.m.Watch(true, 30)
	b.requests = nil
	r.pass(c)
	if strings.Join(b.requests, ",") != "GET /api/status,GET /api/clients?watch=1" || !r.m.Status(c).Watching {
		t.Fatalf("%v", b.requests)
	}
	r.m.Watch(false, 0)
	// A wrong password shows as such (the UIs offer the console reset).
	b.pass = "other"
	r.clk.advance(15 * time.Second)
	r.pass(c)
	if l := r.link("u1"); l.Board.Error != "Wrong board password" || !l.Board.WrongPassword || l.Board.Summary == nil {
		t.Fatalf("%+v", l.Board)
	}
	b.pass = "admin"

	// Manage board: get, set (only the settings it may change), reboot, firmware.
	got, err := r.m.BoardGet("u1", "config")
	if err != nil || !strings.Contains(string(got.Data), `"ssid":"HaLowRouter"`) || got.User != "admin" {
		t.Fatalf("%v %+v", err, got)
	}
	if _, err := r.m.BoardSet("u1", json.RawMessage(`{"usb":{"mode":"wan"}}`)); err == nil || !strings.Contains(err.Error(), "can't change usb.mode") {
		t.Fatalf("%v", err)
	}
	if _, err := r.m.BoardSet("u1", json.RawMessage(`{"halow":{"pass":"short"}}`)); err == nil {
		t.Fatal("short HaLow password accepted")
	}
	out, err := r.m.BoardSet("u1", json.RawMessage(`{"sys":{"hostname":"field-1","admin_pass":"n3w-pass"},"halow":{"mode":"ap","region":"EU"},"wifi":{"ap_ssid":"Field AP","ap_pass":"wifi-pass-1"}}`))
	if err != nil || !strings.Contains(string(out), `"reboot":true`) {
		t.Fatalf("%v %s", err, out)
	}
	if p := b.posted[len(b.posted)-1]; p != `{"halow":{"mode":"ap","region":"EU"},"sys":{"admin_pass":"n3w-pass","hostname":"field-1"},"wifi":{"ap_pass":"wifi-pass-1","ap_ssid":"Field AP"}}` {
		t.Fatal(p)
	}
	if l := r.m.Logins.Get(serialA); l.PendingPass != "n3w-pass" {
		t.Fatalf("%+v", l)
	}
	if _, err := r.m.BoardReboot("u1"); err != nil {
		t.Fatal(err)
	}
	if out, err := r.m.BoardFw("u1", "status", ""); err != nil || !strings.Contains(string(out), `"latest":"1.8.2"`) {
		t.Fatalf("%v %s", err, out)
	}
	if _, err := r.m.BoardFw("u1", "install", "1.8.2; reboot"); err == nil {
		t.Fatal("bad version accepted")
	}
	if out, err := r.m.BoardFw("u1", "install", "1.8.2"); err != nil || !strings.Contains(string(out), `"installing":"1.8.2"`) {
		t.Fatalf("%v %s", err, out)
	}
	// Test login: a wrong password changes nothing; the right one is kept.
	b.restart()
	if err := r.m.BoardLogin("u1", serialA, "admin", "wrong", true); err == nil || r.m.Logins.Get(serialA).PendingPass == "" {
		t.Fatalf("%v", err)
	}
	if err := r.m.BoardLogin("u1", serialA, "admin", "n3w-pass", true); err != nil || r.m.Logins.Get(serialA).Pass != "n3w-pass" {
		t.Fatalf("%v %+v", err, r.m.Logins.Get(serialA))
	}
	// Only an up link's board can be asked.
	if _, err := r.m.BoardGet("u9", "status"); err == nil {
		t.Fatal("unknown link")
	}
	r.unplug("1-1")
	r.pass(c)
	if _, err := r.m.BoardGet("u1", "status"); err == nil || !strings.Contains(err.Error(), "its link is absent") {
		t.Fatalf("%v", err)
	}
}

func TestConsoleLineForSupport(t *testing.T) {
	r := newRig(t)
	r.boardConsole()
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	res, err := r.m.ConsoleLine("2a:84:85:9d:0f:1e", "config")
	if err != nil || res.Result != "ERR unknown command (try: help)" || !hasWanAdmin(res.JSON) || !strings.Contains(res.Raw, "halow: GOT_IP") {
		t.Fatalf("%v %+v", err, res)
	}
	res, err = r.m.ConsoleLine(serialA, `config set {"sys":{"hostname":"rc32-0f1e"}}`)
	if err != nil || res.Result != "OK saved, rebooting" || r.con.ttys[len(r.con.ttys)-1] != "ttyACM0" {
		t.Fatalf("%v %+v", err, res)
	}
	for _, bad := range []string{"", "status\nreboot"} {
		if _, err := r.m.ConsoleLine(serialA, bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	if _, err := r.m.ConsoleLine(serialB, "status"); err == nil || !strings.Contains(err.Error(), "can't find the board's USB console") {
		t.Fatalf("%v", err)
	}
}

// A board with another login (the management server's): it is still seen, through its console, and isn't asked again
// and again with the wrong one (it blocks the router's address after 5).
func TestBoardThatRefusesTheLogin(t *testing.T) {
	b := newFakeBoard(t)
	b.pass = "the-server's"
	r := newRig(t)
	r.m.HTTP = b.http()
	r.con.answers["status"] = string(fixture(t, "console-status.txt"))
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, `,"remoteSubnets":[]`), ""))
	r.f.Queries["ip -4 -o addr show"] = ""
	r.f.OnQuery = func(argv []string) (string, bool) { return "", argv[0] == "ping" }
	r.pass(c)
	r.udhcpcRuns("u1", "eth1", "1000")
	r.m.Dhcp(DhcpEvent{Event: "bound", Interface: "eth1", IP: "127.0.0.2", Mask: "24", Router: "127.0.0.1"})
	r.pass(c)
	l := r.link("u1").Board
	if l == nil || !l.WrongPassword || l.Error == "" || len(l.Status) == 0 || l.Summary == nil || l.Summary.Hostname == "" {
		t.Fatalf("%+v", l)
	}
	was := l.StatusAt
	for i := 0; i < 11; i++ {
		r.clk.advance(20 * time.Second)
		r.pass(c)
	}
	if l = r.link("u1").Board; len(b.requests) != 1 || !l.WrongPassword || l.StatusAt <= was {
		t.Fatalf("%v %+v", b.requests, l)
	}
	if err := r.m.Logins.Set(serialA, "admin", "the-server's"); err != nil { // rc32.login.set
		t.Fatal(err)
	}
	r.clk.advance(20 * time.Second)
	r.pass(c)
	if l = r.link("u1").Board; l.WrongPassword || l.Error != "" || l.Devices == 0 {
		t.Fatalf("%+v", l)
	}
}
