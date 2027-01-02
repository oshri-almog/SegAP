package wifi

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const (
	permMAC = "02:00:00:00:00:01"
	devA    = "02:00:00:00:0a:01"
	devB    = "02:00:00:00:0b:01"
	devC    = "02:00:00:00:0c:01"
	pwA     = "password-one"
	pwB     = "password-two"
	usbIf   = "1-1.3:1.0"
	usbDrvN = "rtw88_8822cu"
	unit5   = "segap-hostapd@5g.service"
	pskFile = platform.WifiDir + "/segap-5g.psk"
	denyFil = platform.WifiDir + "/segap-5g.deny"
	confF   = platform.WifiDir + "/hostapd-5g.conf"
)

var radio5 = render.OsRadio{Band: "5g", Netdev: "wlan1", Ifname: "segap-5g", Mode: "vlan", Channel: 36}

// world is a pretended Raspberry Pi: system.Fake behind a lock, with systemd, NetworkManager, iw, one USB adapter and
// a hostapd that really listens on a unix socket.
type world struct {
	t   *testing.T
	mu  sync.Mutex
	f   *system.Fake
	dir string
	m   *Manager

	offset time.Duration
	base   time.Time
	logs   []string

	nm        func(asked int) string // NetworkManager's state of segap-5g ("" and nil: it has none)
	nmAsks    int
	reg       string
	hapd      *fakeHostapd
	active    string // the unit's ActiveState
	pid       string // and its MainPID
	power     string // iw dev segap-5g info's line of the transmit power
	runs      int    // starts of the unit
	startFail string // hostapd ends at once and leaves this in the journal
	tuning    func(*fakeHostapd)
	ignoreEnd bool // hostapd doesn't obey a stop
	deaf      bool // the adapter hears nothing until its driver is loaded again
	binds     int
	bindFails int
	slowDrv   chan struct{}     // unbind and bind wait for it
	nextName  string            // the netdev's name after the next bind or plug
	chains    map[string]string // of nft's table netdev sgap: what is in them (nil: there is no table)
	bareAt    []string          // the ports that had no chain when hostapd started, or when it said ENABLED
	oldKernel bool              // it refuses a chain for a port that isn't there, and loses it with the port
	badNft    string            // what every nft command ends with
	loud      bool              // the driver ignores a limit of the transmit power for one interface
	early     bool              // but takes it as long as the access point doesn't run
	full      string            // the line of the power without a limit for the whole radio
	present   bool
	drv       string // the adapter's driver ("": usbDrvN)
}

func (w *world) driver() string { return cmp.Or(w.drv, usbDrvN) }

func newWorld(t *testing.T) *world {
	t.Helper()
	dir, err := os.MkdirTemp("", "w") // short: a unix socket's path has at most 107 characters
	if err != nil {
		t.Fatal(err)
	}
	w := &world{t: t, f: system.NewFake(), dir: dir, base: time.Date(2027, 1, 2, 3, 0, 0, 0, time.UTC), active: "inactive",
		nm: func(int) string { return "unmanaged" }, reg: "global\ncountry US: DFS-FCC\n"}
	w.f.OnExec, w.f.OnQuery = w.exec, w.query
	w.f.Dirs["/sys/class/net"] = []string{"lo", "wlan0", "br-sg-g1", "br-sg-g2"}
	w.plug("phy1", "wlan1")
	w.f.Files[confF] = []byte("interface=segap-5g\nctrl_interface=" + dir + "\nctrl_interface_group=0\nwpa_psk_file=" + pskFile +
		"\ndeny_mac_file=" + denyFil + "\nvlan_file=" + platform.WifiDir + "/segap-5g.vlan\nchannel=36\ncountry_code=US\n")
	w.f.Files[platform.WifiDir+"/segap-5g.vlan"] = []byte("1 segap-5g-v1 br-sg-g1\n2 segap-5g-v2 br-sg-g2\n")
	w.psk(pwA, pwB)
	w.f.Files[denyFil] = nil
	w.ports(render.Port{Name: "segap-5g-v1", Bridge: "br-sg-g1"},
		render.Port{Name: "segap-5g-v2", Bridge: "br-sg-g2", Isolated: true, DropLocal: true})
	w.m = New(w, func(f string, a ...any) {
		w.mu.Lock()
		defer w.mu.Unlock()
		w.logs = append(w.logs, fmt.Sprintf(f, a...))
	})
	w.m.RunDir, w.m.Now, w.m.Sleep = dir, w.now, func(d time.Duration) { w.pass(d); time.Sleep(time.Millisecond) }
	t.Cleanup(func() {
		w.m.Close()
		w.mu.Lock()
		h := w.hapd
		logs := strings.Join(w.logs, "\n")
		w.mu.Unlock()
		if h != nil {
			h.kill()
		}
		_ = os.RemoveAll(dir)
		if t.Failed() {
			t.Log("log:\n" + logs)
		}
		if strings.Contains(logs, pwA) || strings.Contains(logs, pwB) {
			t.Error("a password is in the log")
		}
	})
	return w
}

func (w *world) now() time.Time {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.nowLocked()
}
func (w *world) nowLocked() time.Time { return w.base.Add(w.offset) }

func (w *world) pass(d time.Duration) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.offset += d
}

// run lets seconds pass, with a tick in each.
func (w *world) run(seconds int) {
	for i := 0; i < seconds; i++ {
		w.pass(time.Second)
		// A second here takes microseconds: let what runs beside the ticks finish, as it would in a real one.
		for a := w.m.get("segap-5g", true); a.portsBusy.Load(); {
			time.Sleep(20 * time.Microsecond)
		}
		w.m.Tick()
		if strings.Contains(w.m.State("segap-5g").Reason, "driver of") {
			time.Sleep(300 * time.Microsecond) // the writes to /sys run beside the ticks
		}
	}
}

func (w *world) psk(a, b string) {
	text := ""
	if a != "" {
		text += "vlanid=1 00:00:00:00:00:00 " + a + "\n"
	}
	if b != "" {
		text += "vlanid=2 00:00:00:00:00:00 " + b + "\n"
	}
	w.file(pskFile, text)
}

func (w *world) file(name, text string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.f.Files[name] = []byte(text)
}

func (w *world) ports(p ...render.Port) {
	data, _ := json.Marshal(p)
	w.file(platform.RunDir+"/ports.json", string(data))
}

func (w *world) called(prefix string) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	n := 0
	for _, c := range w.f.Calls {
		if strings.HasPrefix(c, prefix) {
			n++
		}
	}
	return n
}

func (w *world) get(name string) string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return strings.TrimSpace(string(w.f.Files[name]))
}

func (w *world) has(dev string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return slices.Contains(w.f.Dirs["/sys/class/net"], dev)
}

func (w *world) starts() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.runs
}

func (w *world) hostapd() *fakeHostapd {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.hapd
}

// ---- devices (w.mu held)

func (w *world) addDev(name, phy, mac string) {
	if !slices.Contains(w.f.Dirs["/sys/class/net"], name) {
		w.f.Dirs["/sys/class/net"] = append(w.f.Dirs["/sys/class/net"], name)
	}
	w.f.Files["/sys/class/net/"+name+"/address"] = []byte(mac + "\n")
	w.f.Files["/sys/class/net/"+name+"/phy80211/name"] = []byte(phy + "\n")
	w.f.Files["/sys/class/net/"+name+"/operstate"] = []byte("down\n")
	w.f.Files["/sys/class/net/"+name+"/statistics/rx_packets"] = []byte("0\n")
}

func (w *world) delDev(name string) {
	w.f.Dirs["/sys/class/net"] = slices.DeleteFunc(w.f.Dirs["/sys/class/net"], func(n string) bool { return n == name })
	for f := range w.f.Files {
		if strings.HasPrefix(f, "/sys/class/net/"+name+"/") {
			delete(w.f.Files, f)
		}
	}
	if w.oldKernel && w.chains[name] != "" {
		delete(w.chains, name)
	}
	delete(w.f.Links, "/sys/class/net/"+name+"/master")
	delete(w.f.Dirs, "/sys/class/net/"+name+"/brif")
}

func (w *world) radioOn(phy, netdev string) {
	w.f.Files["/sys/class/ieee80211/"+phy+"/macaddress"] = []byte(permMAC + "\n")
	w.f.Links["/sys/class/ieee80211/"+phy+"/device"] = "../../../" + usbIf
	w.f.Links["/sys/bus/usb/devices/"+usbIf+"/driver"] = "../../../../bus/usb/drivers/" + w.driver()
	w.addDev(netdev, phy, permMAC)
}

func (w *world) radioOff() {
	for f := range w.f.Files {
		if strings.HasPrefix(f, "/sys/class/ieee80211/") {
			delete(w.f.Files, f)
		}
	}
	for l := range w.f.Links {
		if strings.HasPrefix(l, "/sys/class/ieee80211/") {
			delete(w.f.Links, l)
		}
	}
	delete(w.f.Links, "/sys/bus/usb/devices/"+usbIf+"/driver")
	for _, n := range slices.Clone(w.f.Dirs["/sys/class/net"]) {
		if n != "wlan0" && w.f.Files["/sys/class/net/"+n+"/phy80211/name"] != nil {
			w.delDev(n)
		}
	}
}

func (w *world) plug(phy, netdev string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.present = true
	w.f.Dirs["/sys/bus/usb/devices"] = []string{"usb1", "1-1", "1-1.3", usbIf}
	w.radioOn(phy, netdev)
}

func (w *world) unplug() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.present = false
	w.radioOff()
	w.f.Dirs["/sys/bus/usb/devices"] = []string{"usb1", "1-1"}
}

// ---- commands (w.mu held)

func (w *world) exec(argv []string) error {
	line := strings.Join(argv, " ")
	switch {
	case strings.HasPrefix(line, "iw phy phy1 set txpower "):
		if argv[5] == "auto" {
			w.power = w.full
			break
		}
		n, _ := strconv.Atoi(argv[6])
		w.power = fmt.Sprintf("txpower %.2f dBm", float64(n)/100)
	case strings.HasPrefix(line, "iw phy "):
		if w.f.Files["/sys/class/ieee80211/"+argv[2]+"/macaddress"] == nil {
			return errors.New("command failed: No such file or directory (-2)")
		}
		w.addDev(argv[5], argv[2], argv[9])
	case strings.HasPrefix(line, "iw dev ") && argv[3] == "del":
		w.delDev(argv[2])
	case strings.HasPrefix(line, "iw dev segap-5g set txpower limit ") && (!w.loud || w.early && w.active != "active"):
		n, _ := strconv.Atoi(argv[6])
		w.power = fmt.Sprintf("txpower %.2f dBm", float64(n)/100)
	case line == "systemctl start --no-block "+unit5:
		w.runs++
		w.active = "active"
		if w.startFail != "" {
			w.active = "failed"
			return nil
		}
		w.hapd = startHostapd(w, "segap-5g")
	case line == "systemctl stop --no-block "+unit5:
		if !w.ignoreEnd {
			w.end()
		}
	case line == "systemctl kill -s KILL "+unit5:
		w.end()
	case strings.HasPrefix(line, "ip link set dev ") && argv[5] == "master":
		w.f.Links["/sys/class/net/"+argv[4]+"/master"] = "../" + argv[6]
	case strings.HasPrefix(line, "ip link set dev ") && argv[5] == "nomaster":
		delete(w.f.Links, "/sys/class/net/"+argv[4]+"/master")
	}
	return nil
}

func (w *world) end() {
	w.active = "inactive"
	if w.hapd != nil {
		w.hapd.kill()
		w.hapd = nil
	}
}

func (w *world) query(argv []string) (string, bool) {
	switch strings.Join(argv[:2], " ") {
	case "systemctl show":
		if argv[len(argv)-1] != unit5 {
			return "ActiveState=inactive\nInvocationID=\n", true
		}
		return fmt.Sprintf("ActiveState=%s\nInvocationID=run%d\nMainPID=%s\n", w.active, w.runs, w.pid), true
	case "systemctl is-active":
		return w.active + "\n", true
	case "nft -j":
		return w.nftList(), w.chains != nil && w.badNft == ""
	case "timeout 10":
		if w.nm == nil {
			return "", false
		}
		w.nmAsks++
		if st := w.nm(w.nmAsks); st != "" {
			return "wlan0:connected\nsegap-5g:" + st + "\n", true
		}
		return "wlan0:connected\n", true
	case "iw reg":
		return w.reg, true
	case "iw dev":
		return "Interface segap-5g\n\tifindex 9\n\ttype AP\n\t" + w.power + "\n", w.power != ""
	case "journalctl -o":
		if argv[len(argv)-1] != fmt.Sprintf("_SYSTEMD_INVOCATION_ID=run%d", w.runs) {
			w.t.Errorf("the journal of another run was asked for: %v", argv)
		}
		return w.startFail, true
	}
	return "", false
}

// ---- system.System

func (w *world) Query(argv ...string) (string, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if argv[0] == "nft" && w.badNft != "" {
		return "", errors.New(w.badNft)
	}
	if argv[0] == "nft" && w.chains == nil {
		return "", errors.New("nft -j list table netdev sgap: exit status 1: Error: No such file or directory\nlist table netdev sgap\n")
	}
	return w.f.Query(argv...)
}

const dropRule = "meta protocol 0x0001 drop"

// nftList is nft 1.1.3's answer.
func (w *world) nftList() string {
	out := `{"nftables": [{"metainfo": {"version": "1.1.3", "release_name": "Commodore Bullmoose #4", "json_schema_version": 1}}, {"table": {"family": "netdev", "name": "sgap", "handle": 2}}`
	for n, rule := range w.chains {
		out += `, {"chain": {"family": "netdev", "table": "sgap", "name": "` + n + `", "handle": 1, "dev": "` + n + `", "type": "filter", "hook": "egress", "prio": 0, "policy": "accept"}}`
		if rule == dropRule {
			out += `, {"rule": {"family": "netdev", "table": "sgap", "chain": "` + n + `", "handle": 2, "expr": [{"match": {"op": "==", "left": {"meta": {"key": "protocol"}}, "right": 1}}, {"drop": null}]}}`
		}
	}
	return out + "]}\n"
}

// nftLoad is one transaction (w.mu held).
func (w *world) nftLoad(text string) error {
	if w.badNft != "" {
		return errors.New(w.badNft)
	}
	missing := errors.New("nft -f -: exit status 1: /dev/stdin:3:1-9: Error: Could not process rule: No such file or directory")
	next, table := maps.Clone(w.chains), w.chains != nil
	if next == nil {
		next = map[string]string{}
	}
	for _, l := range lines(text) {
		f := strings.Fields(l)
		switch {
		case l == "add table netdev sgap":
			table = true
		case !table:
			return missing
		case l == "delete table netdev sgap":
			next, table = nil, false
		case strings.HasPrefix(l, "destroy chain netdev sgap "):
			delete(next, f[4])
		case strings.HasPrefix(l, "add chain netdev sgap "):
			if l != "add chain netdev sgap "+f[4]+` { type filter hook egress device "`+f[4]+`" priority 0; policy accept; }` {
				w.t.Errorf("nft: %s", l)
			}
			if w.oldKernel && !slices.Contains(w.f.Dirs["/sys/class/net"], f[4]) {
				return missing
			}
			next[f[4]] = "empty"
		case strings.HasPrefix(l, "add rule netdev sgap ") && next[f[4]] == "empty":
			next[f[4]] = strings.Join(f[5:], " ")
		default:
			w.t.Errorf("nft: %s", l)
		}
	}
	w.chains = nil
	if table {
		w.chains = next
	}
	return nil
}

// bare notes the ports that need a chain and have none (w.mu held).
func (w *world) bare(when string) {
	var ports []render.Port
	_ = json.Unmarshal(w.f.Files[platform.RunDir+"/ports.json"], &ports)
	for _, p := range ports {
		if p.DropLocal && w.chains[p.Name] != dropRule {
			w.bareAt = append(w.bareAt, p.Name+" "+when)
		}
	}
}

func (w *world) table() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.chains == nil {
		return "none"
	}
	return strings.Join(slices.Sorted(maps.Keys(w.chains)), " ")
}

func (w *world) Exec(argv ...string) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.f.Exec(argv...)
}

func (w *world) ExecInput(in string, argv ...string) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.f.ExecInput(in, argv...); err != nil {
		return err
	}
	if strings.Join(argv, " ") != "nft -f -" {
		w.t.Errorf("unexpected: %v", argv)
	}
	return w.nftLoad(in)
}

func (w *world) ReadFile(p string) ([]byte, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.f.ReadFile(p)
}

func (w *world) WriteFile(p string, data []byte) error {
	w.mu.Lock()
	slow := w.slowDrv
	w.mu.Unlock()
	if slow != nil && strings.HasPrefix(p, usbDrv) {
		<-slow
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.f.WriteFile(p, data); err != nil || !strings.HasPrefix(p, "/sys/bus/usb/") {
		return err
	}
	delete(w.f.Files, p)
	if string(data) != usbIf {
		w.t.Errorf("%s was written to %s", data, p)
	}
	switch p {
	case usbDrv + "/" + w.driver() + "/unbind":
		w.radioOff()
	case usbDrv + "/" + w.driver() + "/bind":
		if w.bindFails > 0 {
			w.bindFails--
			return errors.New("input/output error")
		}
		w.binds++
		w.deaf = false
		w.radioOn(fmt.Sprintf("phy%d", 1+w.binds), w.nextName)
	default:
		w.t.Errorf("a write to %s", p)
	}
	return nil
}

func (w *world) Remove(p string) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.f.Remove(p)
}

func (w *world) ListDir(p string) ([]string, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.f.ListDir(p)
}

func (w *world) MkdirAll(string) error { return nil }

// The engine's way for a router: here the chains are enough.
func (w *world) TcDrop(string) (bool, error) { return false, errors.New("nobody asks for that here") }
func (w *world) SetTcDrop(dev string, _ bool) error {
	w.t.Errorf("a second filter on %s", dev)
	return nil
}

func (w *world) Spawn(...string) (int, error)    { return 0, errors.New("nothing is spawned here") }
func (w *world) SpawnLow(...string) (int, error) { return 0, errors.New("nothing is spawned here") }

func (w *world) Readlink(p string) (string, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.f.Readlink(p)
}

// ---------------------------------------------------------------- a pretended hostapd

type fakeSta struct {
	mac       string
	vlan      int
	pw        string
	auth      bool
	heard     time.Time // by the radio
	joined    time.Time
	away      bool // out of reach, or asleep and not answering
	extra     string
	listFails int  // STA-NEXT after it fails so often
	waits     bool // for the end of the password exchange
	rx        int64
	signal    int // -52, if 0
}

type fakeHostapd struct {
	w        *world
	conn     *net.UnixConn
	mu       sync.Mutex
	state    string
	enabled  time.Time
	stas     []*fakeSta
	pws      []string // the PSK file's lines
	denied   []string // the blocked devices it knows
	refuses  string   // a command that fails
	attach   []*net.UnixAddr
	debug    map[string]bool // who of them asked for more than the events
	noise    int             // events before each answer
	delay    time.Duration   // before each answer
	silent   bool            // it hangs
	silentAt string          // it doesn't answer this command
	seen     time.Duration   // age of the newest tracked device; <0: none
	dead     bool
	cmds     []string
	claims   bool // its driver calls everything acknowledged that it sent
	noPolls  bool // its driver doesn't report answers to a poll
	keeps    bool // it doesn't disconnect a device whose password is gone
}

// startHostapd runs with w.mu held.
func startHostapd(w *world, ifname string) *fakeHostapd {
	file := filepath.Join(w.dir, ifname)
	_ = os.Remove(file)
	conn, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: file, Net: "unixgram"})
	if err != nil {
		w.t.Error(err)
		return nil
	}
	w.bare("at the start")
	h := &fakeHostapd{w: w, conn: conn, state: "HT_SCAN", enabled: w.nowLocked().Add(2 * time.Second), seen: -1}
	h.pws, h.denied = lines(string(w.f.Files[pskFile])), lines(string(w.f.Files[denyFil]))
	for _, l := range lines(string(w.f.Files[platform.WifiDir+"/segap-5g.vlan"])) {
		f := strings.Fields(l)
		br := "brvlan" + f[0]
		if len(f) > 2 {
			br = f[2]
		}
		w.addDev(f[1], strings.TrimSpace(string(w.f.Files["/sys/class/net/"+ifname+"/phy80211/name"])), "06:00:00:00:00:99")
		w.f.Links["/sys/class/net/"+f[1]+"/master"] = "../" + br
	}
	if w.tuning != nil {
		w.tuning(h)
	}
	go h.serve()
	return h
}

func lines(s string) []string {
	return slices.DeleteFunc(strings.Split(s, "\n"), func(l string) bool { return l == "" })
}

func (h *fakeHostapd) kill() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.dead {
		h.dead = true
		_ = h.conn.Close()
	}
}

func (h *fakeHostapd) serve() {
	buf := make([]byte, 4096)
	for {
		n, from, err := h.conn.ReadFromUnix(buf)
		if err != nil {
			return
		}
		cmd := string(buf[:n])
		now := h.w.now()
		h.mu.Lock()
		h.cmds = append(h.cmds, cmd)
		noise, delay, silent := h.noise, h.delay, h.silent || h.silentAt != "" && strings.HasPrefix(cmd, h.silentAt)
		h.mu.Unlock()
		if silent {
			continue
		}
		reply := h.answer(cmd, from, now)
		time.Sleep(delay)
		for i := 0; i < noise; i++ {
			h.event("<3>AP-STA-CONNECTED " + devC)
		}
		_, _ = h.conn.WriteToUnix([]byte(reply), from)
	}
}

func (h *fakeHostapd) event(text string) {
	h.mu.Lock()
	to := slices.Clone(h.attach)
	if strings.HasPrefix(text, "<2>") {
		to = slices.DeleteFunc(to, func(a *net.UnixAddr) bool { return !h.debug[a.Name] })
	}
	h.mu.Unlock()
	for _, a := range to {
		_ = h.conn.SetWriteDeadline(time.Now().Add(time.Second))
		_, _ = h.conn.WriteToUnix([]byte(text), a)
	}
	_ = h.conn.SetWriteDeadline(time.Time{})
}

func (h *fakeHostapd) index(mac string) int {
	return slices.IndexFunc(h.stas, func(s *fakeSta) bool { return s.mac == mac })
}

func (h *fakeHostapd) describe(i int, now time.Time) string {
	if i >= len(h.stas) {
		return ""
	}
	s := h.stas[i]
	flags := "[AUTH][ASSOC][AUTHORIZED][WMM]"
	if !s.auth {
		flags = "[WMM]"
	}
	if s.waits {
		flags = "[AUTH][ASSOC][WMM]"
	}
	inactive, signal := now.Sub(s.heard), s.signal
	if h.claims {
		inactive = min(inactive, 2*time.Second) // something is always sent to it
	}
	if signal == 0 {
		signal = -52
	}
	t := s.mac + "\nflags=" + flags + "\naid=1\nhostapdWPAPTKState=11\n" + s.extra
	if len(t) < replyMax-300 {
		t += fmt.Sprintf("rx_packets=5\ntx_packets=6\nrx_bytes=%d\ntx_bytes=2000\ninactive_msec=%d\nsignal=%d\nrx_rate_info=866 vhtmcs 9 vhtnss 2\n"+
			"tx_rate_info=0\nconnected_time=%d\n", 1000+s.rx, inactive.Milliseconds(), signal, int(now.Sub(s.joined).Seconds()))
		if s.vlan > 0 {
			t += "vlan_id=" + strconv.Itoa(s.vlan) + "\n"
		}
	}
	return t[:min(len(t), replyMax-1)]
}

func (h *fakeHostapd) answer(cmd string, from *net.UnixAddr, now time.Time) string {
	h.w.mu.Lock()
	deaf := h.w.deaf
	pskNow, denyNow := lines(string(h.w.f.Files[pskFile])), lines(string(h.w.f.Files[denyFil]))
	h.w.mu.Unlock()
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.stas { // a device in reach is heard all the time
		if !s.away && !deaf {
			s.heard = now
			s.rx++
		}
	}
	if h.refuses != "" && strings.HasPrefix(cmd, h.refuses) {
		return "FAIL\n"
	}
	word, arg, _ := strings.Cut(cmd, " ")
	switch word {
	case "DENY_ACL":
		if arg != "CLEAR" {
			return "FAIL\n"
		}
		h.denied = nil
	case "ATTACH":
		h.attach = append(h.attach, from)
		delete(h.debug, from.Name) // as hostapd: each begins with the events alone
	case "LEVEL":
		if !slices.ContainsFunc(h.attach, func(a *net.UnixAddr) bool { return a.Name == from.Name }) {
			return "FAIL\n"
		}
		if h.debug == nil {
			h.debug = map[string]bool{}
		}
		h.debug[from.Name] = arg == "2"
	case "DETACH":
		i := slices.IndexFunc(h.attach, func(a *net.UnixAddr) bool { return a.Name == from.Name })
		if i < 0 {
			return "FAIL\n"
		}
		h.attach = slices.Delete(h.attach, i, i+1)
	case "STATUS":
		if h.state == "HT_SCAN" && !now.Before(h.enabled) {
			h.state = "ENABLED"
		}
		return "state=" + h.state + "\nphy=phy1\nfreq=5180\nchannel=36\nnum_sta[0]=" + strconv.Itoa(len(h.stas)) + "\n"
	case "SET":
		if arg == "deny_mac_file "+denyFil { // as hostapd 2.10: they come to the ones it has
			h.denied = append(h.denied, denyNow...)
			for _, s := range h.stas {
				s.auth = s.auth && !slices.Contains(h.denied, s.mac)
			}
		}
	case "TRACK_STA_LIST":
		if h.seen < 0 || deaf {
			return ""
		}
		return fmt.Sprintf("02:00:00:00:77:01 %d -70\n02:00:00:00:77:02 %d -80\n", int(h.seen.Seconds()), int(h.seen.Seconds())+60)
	case "STA-FIRST":
		return h.describe(0, now)
	case "STA":
		if i := h.index(arg); i >= 0 {
			return h.describe(i, now)
		}
		return "FAIL\n"
	case "STA-NEXT":
		i := h.index(arg)
		if i < 0 {
			return "FAIL\n"
		}
		if h.stas[i].listFails > 0 {
			h.stas[i].listFails--
			return "FAIL\n"
		}
		return h.describe(i+1, now)
	case "POLL_STA":
		if i := h.index(arg); i >= 0 && !h.stas[i].away && !deaf && !h.noPolls {
			for _, a := range h.attach {
				_, _ = h.conn.WriteToUnix([]byte("<3>AP-STA-POLL-OK "+arg), a)
			}
		}
	case "RELOAD_WPA_PSK":
		h.pws = pskNow
		for _, s := range h.stas { // as hostapd 2.10: only a password that is in no line any more counts
			if !h.keeps && !slices.ContainsFunc(h.pws, func(l string) bool { return strings.HasSuffix(l, " "+s.pw) }) {
				s.auth = false
			}
		}
	case "DEAUTHENTICATE":
		if i := h.index(arg); i >= 0 {
			h.stas[i].auth = false
		}
	default:
		return "UNKNOWN COMMAND\n"
	}
	return "OK\n"
}

func (h *fakeHostapd) join(mac string, vlan int, pw string) *fakeSta {
	now := h.w.now()
	s := &fakeSta{mac: mac, vlan: vlan, pw: pw, auth: true, heard: now, joined: now}
	h.mu.Lock()
	h.stas = append(h.stas, s)
	h.mu.Unlock()
	h.event("<3>AP-STA-CONNECTED " + mac)
	return s
}

// leave: the device says goodbye, with the reason of somebody who wants to leave.
func (h *fakeHostapd) leave(mac string) { h.leaveFor(mac, 3) }

func (h *fakeHostapd) leaveFor(mac string, reason int) {
	h.mu.Lock()
	if i := h.index(mac); i >= 0 {
		h.stas = slices.Delete(h.stas, i, i+1)
	}
	h.mu.Unlock()
	h.event("<2>deauthentication: STA=" + mac + " reason_code=" + strconv.Itoa(reason))
	h.event("<3>AP-STA-DISCONNECTED " + mac)
}

func (h *fakeHostapd) with(f func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	f()
}

func (h *fakeHostapd) got(cmd string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, c := range h.cmds {
		if strings.HasPrefix(c, cmd) {
			n++
		}
	}
	return n
}

func (h *fakeHostapd) isOn(mac string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	i := h.index(mac)
	return i >= 0 && h.stas[i].auth
}

// eventually waits in real time for what happens in other goroutines.
func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(2 * time.Millisecond) {
		if f() {
			return
		}
	}
	t.Fatal("not in time: " + what)
}
