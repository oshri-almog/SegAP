package apply

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

type clock struct {
	uptime float64
	boot   string
	tokens int
}

func controller(t *testing.T, f *system.Fake, si *render.SysInfo, clk *clock) *Controller {
	t.Helper()
	c := NewController(f, DefaultPaths(), t.Logf)
	c.Collect = func() (*render.SysInfo, error) {
		data, _ := json.Marshal(si)
		var cp render.SysInfo
		_ = json.Unmarshal(data, &cp)
		return &cp, nil
	}
	c.Uptime = func() float64 { return clk.uptime }
	c.BootID = func() string { return clk.boot }
	c.NewToken = func() string { clk.tokens++; return fmt.Sprintf("tok%d", clk.tokens) }
	return c
}

func newController(t *testing.T) (*system.Fake, *Controller, *clock) {
	si := mt1300(t)
	f := system.NewFake()
	f.SeedFromSysInfo(si)
	clk := &clock{uptime: 100, boot: "boot-1"}
	return f, controller(t, f, si, clk), clk
}

func applyCfg(t *testing.T, c *Controller, js string, rollback int) *ApplyResult {
	t.Helper()
	res, err := c.Apply(ApplyParams{Config: json.RawMessage(js), RollbackS: &rollback})
	if err != nil {
		t.Fatal(err)
	}
	if !res.OK {
		t.Fatalf("problems: %+v", res.Problems)
	}
	return res
}

func ssidNow(f *system.Fake) string { return uciValue(f, "wireless", "segap_ap_2g", "ssid") }

func savedSSID(t *testing.T, f *system.Fake, file string) string {
	t.Helper()
	c, err := config.Parse(f.Files[file])
	if err != nil {
		t.Fatal(err)
	}
	return c.SSID
}

func TestInitCreatesTheDefaultConfigAndStaysStopped(t *testing.T) {
	f, c, _ := newController(t)
	c.Init()
	if f.Files["/etc/segap/config.json"] == nil || f.Files["/etc/segap/stopped"] == nil {
		t.Fatal("no default config / stopped marker")
	}
	if c.Running() || f.HasCall("ip link add") || f.HasCall("uci") {
		t.Fatalf("started a never-applied config:\n%s", calls(f))
	}
	st := c.Status()
	if st.State != "stopped" || len(st.Groups) != 0 {
		t.Fatalf("%+v", st)
	}
	got, err := c.ConfigGet()
	if err != nil || got.Applied || !strings.Contains(string(got.Config), `"ssid": "SegAP"`) {
		t.Fatalf("%v %s", err, got.Config)
	}
}

func TestApplyThenConfirm(t *testing.T) {
	f, c, clk := newController(t)
	c.Init()
	res := applyCfg(t, c, two(""), 60)
	if res.Token == "" || f.Files["/etc/segap/pending.json"] == nil || f.Files["/etc/segap/config.prev.json"] == nil {
		t.Fatal("rollback not armed")
	}
	if f.Files["/etc/segap/stopped"] != nil || !c.Running() || c.PendingToken() != res.Token {
		t.Fatal("not running")
	}
	if got, _ := c.ConfigGet(); !got.Applied {
		t.Fatal("config-get says not applied")
	}
	if err := c.Confirm("wrong"); err == nil {
		t.Fatal("wrong token accepted")
	}
	if err := c.Confirm(res.Token); err != nil {
		t.Fatal(err)
	}
	if f.Files["/etc/segap/pending.json"] != nil || c.Status().PendingApply {
		t.Fatal("still pending")
	}
	clk.uptime += 1000
	for i := 0; i < 3; i++ {
		c.Tick()
	}
	if ssidNow(f) != "SegAP" || savedSSID(t, f, "/etc/segap/config.json") != "SegAP" {
		t.Fatal("rolled back after confirm")
	}
}

func TestRollbackAfterTimeoutRestoresThePreviousPlan(t *testing.T) {
	f, c, clk := newController(t)
	c.Init()
	applyCfg(t, c, two(""), 0) // the confirmed state
	if f.Files["/etc/segap/pending.json"] != nil {
		t.Fatal("rollbackS 0 armed a rollback")
	}
	res := applyCfg(t, c, strings.Replace(two(""), `"ssid":"SegAP"`, `"ssid":"Trial"`, 1), 60)
	if ssidNow(f) != "Trial" || savedSSID(t, f, "/etc/segap/config.prev.json") != "SegAP" {
		t.Fatal("trial not applied")
	}
	clk.uptime += 59
	c.Tick()
	if ssidNow(f) != "Trial" {
		t.Fatal("rolled back too early")
	}
	f.Reset()
	clk.uptime += 2
	c.Tick()
	if ssidNow(f) != "SegAP" || savedSSID(t, f, "/etc/segap/config.json") != "SegAP" || !f.HasCall("wifi reload radio0") {
		t.Fatalf("not rolled back:\n%s", calls(f))
	}
	if f.Files["/etc/segap/pending.json"] != nil || c.PendingToken() != "" || !c.Running() {
		t.Fatal("pending left")
	}
	if err := c.Confirm(res.Token); err == nil || !strings.Contains(err.Error(), "rolled back") {
		t.Fatalf("late confirm: %v", err)
	}
}

func TestRollbackOfAFirstApplyStops(t *testing.T) {
	f, c, clk := newController(t)
	c.Init()
	applyCfg(t, c, two(""), 30)
	clk.uptime += 31
	c.Tick()
	if c.Running() || ownCount(f, "wireless") != 0 || ownCount(f, "firewall") != 0 || f.Files["/etc/segap/stopped"] == nil {
		t.Fatalf("not back to stopped:\n%s", f.UCI.Show("wireless"))
	}
}

func TestExplicitRollback(t *testing.T) {
	f, c, _ := newController(t)
	c.Init()
	if err := c.Rollback(); err == nil {
		t.Fatal("nothing to roll back to")
	}
	applyCfg(t, c, two(""), 0)
	applyCfg(t, c, strings.Replace(two(""), `"ssid":"SegAP"`, `"ssid":"Next"`, 1), 0)
	if err := c.Rollback(); err != nil {
		t.Fatal(err)
	}
	if ssidNow(f) != "SegAP" {
		t.Fatal("not rolled back")
	}
}

func TestApplyWithProblemsChangesNothing(t *testing.T) {
	f, c, _ := newController(t)
	c.Init()
	f.Reset()
	res, err := c.Apply(ApplyParams{Config: json.RawMessage(strings.Replace(two(""), `"password-g2"`, `"short"`, 1))})
	if err != nil || res.OK || len(res.Problems) == 0 || res.Problems[0].Path != "groups[1].password" {
		t.Fatalf("%v %+v", err, res)
	}
	if len(f.Calls) != 0 {
		t.Fatalf("calls:\n%s", calls(f))
	}
	// A subnet that collides with the router's own (wwan 192.168.8.0/24) is refused too.
	res, _ = c.Apply(ApplyParams{Config: json.RawMessage(cfgJSON("", groupSpec{"g1", "Clash", "8", ""}))})
	if res.OK || !strings.Contains(res.Problems[0].Message, "wwan") {
		t.Fatalf("%+v", res)
	}
	if _, err := c.Apply(ApplyParams{Config: json.RawMessage(`[]`)}); err == nil {
		t.Fatal("not an object")
	}
}

func TestFailedApplyRestoresThePreviousConfig(t *testing.T) {
	f, c, _ := newController(t)
	c.Init()
	applyCfg(t, c, two(""), 0)
	f.Fail["ip link add name br-sg-g3"] = system.ErrFake
	three := cfgJSON("", groupSpec{"g1", "Home", "10", ""}, groupSpec{"g2", "Guest", "20", ""}, groupSpec{"g3", "Lab", "30", ""})
	_, err := c.Apply(ApplyParams{Config: json.RawMessage(three)})
	if err == nil || !strings.Contains(err.Error(), "previous config is back") {
		t.Fatal(err)
	}
	cfg, _ := config.Parse(f.Files["/etc/segap/config.json"])
	if len(cfg.Groups) != 2 || !c.Running() || c.PendingToken() != "" || ownCount(f, "firewall") != 10 {
		t.Fatalf("not restored: %d groups, running %v\n%s", len(cfg.Groups), c.Running(), f.UCI.Show("firewall"))
	}
}

// The change that is undone doesn't stay on the air when the config before it can't be started: nobody would look after it.
func TestAnUndoneChangeStopsWhenThePreviousConfigIsBroken(t *testing.T) {
	for name, prev := range map[string]string{
		"has problems": strings.Replace(two(""), `"password-g2"`, `"short"`, 1),
		"no config":    "{",
	} {
		f, c, clk := newController(t)
		c.Init()
		applyCfg(t, c, two(""), 0)
		applyCfg(t, c, strings.Replace(two(""), `"ssid":"SegAP"`, `"ssid":"Trial"`, 1), 30)
		f.Files[c.Paths.PrevConfigFile] = []byte(prev)
		clk.uptime += 31
		c.Tick()
		if c.Running() || ownCount(f, "wireless") != 0 || ownCount(f, "firewall") != 0 {
			t.Errorf("%s: left on the air: running %v\n%s", name, c.Running(), f.UCI.Show("wireless"))
		}
		f.Files["/etc/segap/config.json"] = []byte(two(""))
		if err := c.Start(); err != nil || !c.Running() || ssidNow(f) != "SegAP" {
			t.Errorf("%s: a later start: %v", name, err)
		}
	}
}

func TestRebootBeforeConfirmRollsBack(t *testing.T) {
	si := mt1300(t)
	f := system.NewFake()
	f.SeedFromSysInfo(si)
	clk := &clock{uptime: 100, boot: "boot-1"}
	c := controller(t, f, si, clk)
	c.Init()
	applyCfg(t, c, two(""), 0)
	applyCfg(t, c, strings.Replace(two(""), `"ssid":"SegAP"`, `"ssid":"Trial"`, 1), 60)
	// Reboot: /tmp is gone, the pending apply is on flash.
	for p := range f.Files {
		if strings.HasPrefix(p, "/tmp/") {
			delete(f.Files, p)
		}
	}
	f.Dirs = map[string][]string{}
	clk.boot, clk.uptime = "boot-2", 30
	c = controller(t, f, si, clk)
	c.Init()
	if savedSSID(t, f, "/etc/segap/config.json") != "SegAP" || ssidNow(f) != "SegAP" || !c.Running() || f.Files["/etc/segap/pending.json"] != nil {
		t.Fatalf("unconfirmed apply survived the reboot: %s", ssidNow(f))
	}
}

func TestDaemonRestartKeepsThePendingApply(t *testing.T) {
	si := mt1300(t)
	f := system.NewFake()
	f.SeedFromSysInfo(si)
	clk := &clock{uptime: 100, boot: "boot-1"}
	c := controller(t, f, si, clk)
	c.Init()
	res := applyCfg(t, c, two(""), 60)
	clk.uptime += 10
	f.Reset()
	c = controller(t, f, si, clk) // procd respawned segapd
	c.Init()
	if c.PendingToken() != res.Token || !c.Running() || f.HasCall("wifi reload") {
		t.Fatalf("pending %q running %v\n%s", c.PendingToken(), c.Running(), calls(f))
	}
	if err := c.Confirm(res.Token); err != nil {
		t.Fatal(err)
	}
}

func TestStopPersistsAndStartClearsIt(t *testing.T) {
	f, c, clk := newController(t)
	c.Init()
	applyCfg(t, c, two(""), 0)
	if err := c.Stop(true); err != nil {
		t.Fatal(err)
	}
	if f.Files["/etc/segap/stopped"] == nil || ownCount(f, "wireless") != 0 || c.Running() {
		t.Fatal("not stopped")
	}
	c = controller(t, f, mt1300(t), clk)
	c.Init()
	if c.Running() {
		t.Fatal("started at boot after a user stop")
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	if f.Files["/etc/segap/stopped"] != nil || !c.Running() || ownCount(f, "wireless") == 0 {
		t.Fatal("not started")
	}
	// The service's own stop doesn't persist: SegAP comes back at boot.
	if err := c.Stop(false); err != nil {
		t.Fatal(err)
	}
	c = controller(t, f, mt1300(t), clk)
	c.Init()
	if !c.Running() {
		t.Fatal("didn't start at boot")
	}
}

func TestValidateAndStatus(t *testing.T) {
	f, c, _ := newController(t)
	c.Init()
	v, err := c.Validate(json.RawMessage(two(`"bands":["2g","5g"]`)))
	if err != nil || !v.OK || len(v.Problems) != 0 || len(v.Warnings) == 0 {
		t.Fatalf("%v %+v", err, v) // radio1 carries the uplink: a warning
	}
	v, _ = c.Validate(json.RawMessage(strings.Replace(two(""), `"dns1":"1.1.1.1"`, `"dns1":"x"`, 1)))
	if v.OK || len(v.Problems) != 1 || v.Problems[0].Path != "groups[0].dns1" {
		t.Fatalf("%+v", v)
	}
	applyCfg(t, c, two(""), 0)
	f.Queries["ubus call hostapd.segap-2g get_clients"] = `{"clients":{"02:11:22:33:44:01":{"authorized":true,"vlanid":2,"signal":-60,"rate":{"rx":1000,"tx":2000}}}}`
	f.Queries["iwinfo segap-2g info"] = "segap-2g  ESSID: \"SegAP\"\n          Mode: Master  Channel: 6 (2.437 GHz)\n"
	f.Files["/tmp/dhcp.leases"] = []byte("1 02:11:22:33:44:01 192.168.20.150 tablet *\n")
	f.Files["/sys/class/net/br-sg-g1/flags"] = []byte("0x1003\n")
	st := c.Status()
	if st.State != "running" || len(st.Clients) != 1 || st.Clients[0].Group != "g2" || st.Clients[0].IP != "192.168.20.150" ||
		st.Groups[1].Clients != 1 || !st.Groups[0].Up || st.Groups[1].Up || st.Radios[0].Channel != 6 || st.Applied == "" {
		t.Fatalf("%+v", st)
	}
	data, _ := json.Marshal(st)
	for _, key := range []string{`"running":true`, `"pendingApply":false`, `"uplinkUp":true`, `"sharedWithUplink":false`, `"connectedSec":0`} {
		if !strings.Contains(string(data), key) {
			t.Errorf("status JSON lacks %s: %s", key, data)
		}
	}
}

func TestTickFollowsUplinks(t *testing.T) {
	f, c, _ := newController(t)
	c.Init()
	applyCfg(t, c, cfgJSON("", groupSpec{"g1", "Wired", "10", `,"uplink":"wan"`}), 0)
	f.Queries["ubus call network.interface.wan status"] = `{"up": true, "l3_device": "wan", "ipv4-address": [{"address": "192.168.112.101", "mask": 24}],
		"route": [{"target": "0.0.0.0", "mask": 0, "nexthop": "192.168.112.1"}]}`
	f.Reset()
	for i := 0; i < 5; i++ {
		c.Tick()
	}
	if f.HasCall("ip route") {
		t.Fatalf("no change, but:\n%s", calls(f))
	}
	f.Queries["ubus call network.interface.wan status"] = `{"up": false, "ipv4-address": [], "route": []}`
	for i := 0; i < 5; i++ {
		c.Tick()
	}
	if !f.HasCall("ip route flush table 61101") || f.HasCall("wifi reload") || f.HasCall("fw4") {
		t.Fatalf("calls:\n%s", calls(f))
	}
}

// SegAP's access point is off while its radio is (GL's repeater restarts all Wi-Fi for an enabled one that never
// comes), and on again once the radio is.
func TestTickFollowsARadioSwitchedOff(t *testing.T) {
	f, c, _ := newController(t)
	c.Init()
	applyCfg(t, c, two(""), 0)
	tick := func() {
		for i := 0; i < 30; i++ {
			c.Tick()
		}
	}
	f.Reset()
	tick()
	if f.HasCall("wifi reload") {
		t.Fatalf("no change, but:\n%s", calls(f))
	}
	for _, off := range []bool{true, false} {
		cmd, want := "delete wireless.radio0.disabled", ""
		if off {
			cmd, want = "set wireless.radio0.disabled='1'", "1"
		}
		if err := f.ExecInput(cmd+"\ncommit wireless\n", "uci", "batch"); err != nil {
			t.Fatal(err)
		}
		f.Reset()
		tick()
		if got := uciValue(f, "wireless", "segap_ap_2g", "disabled"); got != want {
			t.Errorf("radio off %v: segap_ap_2g disabled %q\n%s", off, got, calls(f))
		}
		if got := uciValue(f, "wireless", "segap_ap_5g", "disabled"); got != "" {
			t.Errorf("radio off %v: segap_ap_5g disabled %q", off, got)
		}
	}
}

// A start that fails half-way is undone: no access point stays on the air without DHCP and rules.
func TestFailedStartIsUndone(t *testing.T) {
	f, c, _ := newController(t)
	c.Init()
	f.Files["/etc/segap/config.json"] = []byte(two(""))
	f.Queries["ubus call network.wireless status"] = `{"radio0":{"interfaces":[{"section":"segap_ap_2g","ifname":"segap-2g","config":{"mode":"ap"}}]}}`
	c.Engine.WifiWait = time.Nanosecond
	c.Engine.Sleep = func(time.Duration) {}
	if err := c.Start(); err == nil || !strings.Contains(err.Error(), "didn't come back") {
		t.Fatal(err)
	}
	if c.Running() || ownCount(f, "wireless") != 0 || ownCount(f, "firewall") != 0 {
		t.Fatalf("left behind: running %v\n%s", c.Running(), f.UCI.Show("wireless"))
	}
	delete(f.Queries, "ubus call network.wireless status")
	if err := c.Start(); err != nil || !c.Running() || ownCount(f, "wireless") == 0 {
		t.Fatalf("a later start: %v", err)
	}
}
