package apply_test

// A backend from outside the package, as internal/linux/backend is one: it proves that Backend and what Engine exports
// are enough, and drives the controller through what only such a backend does (platform settings, the guard's verdicts,
// suspended networks, starts that are tried again).

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const platformFile, platformPrev = "/etc/segap/platform.json", "/etc/segap/platform.prev.json"

type fakeOS struct {
	f         *system.Fake
	si        *render.SysInfo
	steps     []string
	causes    []apply.Cause
	verdict   apply.Verdict
	suspended map[string]string
	uplinks   bool // RefreshUplinks' answer
	wifiErr   error
	country   bool // a plan needs a country in the platform's settings
	usbLan    string
	warnings  []string
}

var _ apply.Backend = (*fakeOS)(nil)

func (b *fakeOS) step(s string) { b.steps = append(b.steps, s) }

// flash is the fake system with what /etc holds after every change of it, while on.
type flash struct {
	*system.Fake
	on    bool
	snaps []map[string][]byte
}

func (f *flash) snap(path string) {
	if !f.on || !strings.HasPrefix(path, "/etc/") {
		return
	}
	now := map[string][]byte{}
	for p, data := range f.Files {
		if strings.HasPrefix(p, "/etc/") {
			now[p] = append([]byte{}, data...)
		}
	}
	f.snaps = append(f.snaps, now)
}

func (f *flash) WriteFile(path string, data []byte) error {
	defer f.snap(path)
	return f.Fake.WriteFile(path, data)
}

func (f *flash) Remove(path string) error {
	defer f.snap(path)
	return f.Fake.Remove(path)
}

func (b *fakeOS) Name() string { return "fake" }

func (b *fakeOS) Collect(e *apply.Engine) (*render.SysInfo, error) {
	data, _ := json.Marshal(b.si)
	var si render.SysInfo
	return &si, json.Unmarshal(data, &si)
}

func (b *fakeOS) AdaptSysInfo(c *config.Config, si *render.SysInfo) { si.Suspended = b.suspended }

func (b *fakeOS) Compile(c *config.Config, si *render.SysInfo, p *render.Plan) {
	if b.country {
		st := si.Platform
		if len(st) == 0 {
			st = b.f.Files[platformFile]
		}
		if !strings.Contains(string(st), `"country"`) {
			p.Problems = append(p.Problems, config.Problem{Path: "platform", Message: "Set the Wi-Fi country"})
		}
	}
	p.Os = &render.OsPlan{Fw: "table inet sgfw {}\n", Files: []render.OsFile{{Path: "/run/segap/wifi/segap-2g.conf", Text: "ssid=" + c.SSID + "\n", Unit: "x"}},
		Radios: []render.OsRadio{{Band: "2g", Netdev: "wlan1", Ifname: "segap-2g", Mode: "vlan", ClientLimit: 32}}}
	p.Os.UsbLan = b.usbLan
	for i, br := range p.Bridges {
		p.Rules = append(p.Rules, render.Rule{Pref: render.NetMainRulePref(i + 1), Iif: br.Name, Table: "main"})
	}
}

func (b *fakeOS) RefreshUplinks(si *render.SysInfo, _ []string) bool {
	si.Interfaces = append([]render.Iface{}, b.si.Interfaces...)
	v := b.uplinks
	b.uplinks = false
	return v
}
func (b *fakeOS) RefreshRadios(*render.SysInfo) bool { return false }

func (b *fakeOS) Checkpoint(e *apply.Engine, next json.RawMessage) error {
	b.step("checkpoint")
	old, err := e.Sys.ReadFile(platformFile)
	if err != nil {
		old = []byte("{}")
	}
	if err := e.Sys.WriteFile(platformPrev, old); err != nil || len(next) == 0 {
		return err
	}
	return e.Sys.WriteFile(platformFile, next)
}

func (b *fakeOS) Restore(e *apply.Engine) error {
	b.step("restore")
	old, err := e.Sys.ReadFile(platformPrev)
	if err != nil {
		return nil
	}
	return e.Sys.WriteFile(platformFile, old)
}

func (b *fakeOS) Before(e *apply.Engine, prev, n *render.Plan) error {
	b.step("before")
	b.causes = append(b.causes, e.Cause)
	return nil
}
func (b *fakeOS) Observe(e *apply.Engine, n, into *render.Plan) {}
func (b *fakeOS) DHCP(e *apply.Engine, prev, n *render.Plan, rep *apply.Report) error {
	b.step("dhcp")
	return e.Run(nil, "systemctl", "restart", "segap-dnsmasq@dhcp")
}
func (b *fakeOS) Firewall(e *apply.Engine, prev, n *render.Plan, addrs map[string][]string, force bool, rep *apply.Report) error {
	b.step("firewall")
	return e.Sys.ExecInput(n.Os.Fw, "nft", "-f", "-")
}
func (b *fakeOS) SetAcl(*apply.Engine, []render.AclSet, map[string][]string) error { return nil }
func (b *fakeOS) Leases(e *apply.Engine, n *render.Plan, elems map[string][]render.Elem) error {
	b.step("leases")
	return nil
}
func (b *fakeOS) Wifi(e *apply.Engine, prev, n *render.Plan, force bool, rep *apply.Report) (map[string]bool, error) {
	b.step("wifi")
	if b.wifiErr != nil {
		return nil, b.wifiErr
	}
	for _, f := range n.Os.Files {
		if err := e.Write(f.Path, f.Text); err != nil {
			return nil, err
		}
	}
	return map[string]bool{"wlan1": true}, nil
}
func (b *fakeOS) After(*apply.Engine, *render.Plan, *apply.Report) error { b.step("after"); return nil }
func (b *fakeOS) StopWifi(*apply.Engine) error                           { b.step("stop wifi"); return nil }
func (b *fakeOS) StopDHCP(*apply.Engine) error                           { return nil }
func (b *fakeOS) StopFirewall(*apply.Engine) error                       { return nil }
func (b *fakeOS) StopLast(*apply.Engine) error                           { b.step("stop last"); return nil }
func (b *fakeOS) Ensure(*apply.Engine, int) apply.Verdict                { return b.verdict }
func (b *fakeOS) Stations(*apply.Engine, *render.Plan) apply.Stations {
	return apply.Stations{Up: map[string]bool{"2g": true}, Channel: map[string]int{"2g": 6}, Clients: map[string][]status.HostapdClient{}, Warnings: b.warnings}
}

type rig struct {
	t      *testing.T
	f      *system.Fake
	flash  *flash
	os     *fakeOS
	c      *apply.Controller
	uptime float64
	boot   string
	ready  bool
	tokens int
}

func newRig(t *testing.T) *rig {
	t.Helper()
	si, err := render.LoadSysInfo(filepath.Join("..", "..", "testdata", "golden", "see-each-other", "sysinfo.json"))
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{t: t, f: system.NewFake(), os: &fakeOS{si: si}, uptime: 100, boot: "boot-1", ready: true}
	r.os.f, r.flash = r.f, &flash{Fake: r.f}
	r.f.SeedFromSysInfo(si)
	r.daemon()
	return r
}

// daemon is a new segapd on the same system.
func (r *rig) daemon() {
	r.c = apply.NewControllerWith(r.flash, apply.DefaultPaths(), apply.Options{
		Backend: r.os, NoTethering: true, Retry: true, Ready: func() bool { return r.ready }}, r.t.Logf)
	r.c.Uptime = func() float64 { return r.uptime }
	r.c.BootID = func() string { return r.boot }
	r.c.NewToken = func() string { r.tokens++; return fmt.Sprintf("tok%d", r.tokens) }
}

func (r *rig) tick(seconds int) {
	for i := 0; i < seconds; i++ {
		r.uptime++
		r.c.Tick()
	}
}

func cfg(ssid string) json.RawMessage {
	g := func(id, third string) string {
		return `{"id":"` + id + `","name":"Net ` + id + `","password":"password-` + id + `","gateway":"192.168.` + third + `.1","prefix":24,` +
			`"dhcpStart":"192.168.` + third + `.100","dhcpEnd":"192.168.` + third + `.200","dns1":"1.1.1.1"}`
	}
	return json.RawMessage(`{"ssid":"` + ssid + `","channel":6,"groups":[` + g("g1", "10") + `,` + g("g2", "20") + `,` + g("g3", "30") + `]}`)
}

func (r *rig) apply(ssid, platform string) *apply.ApplyResult {
	r.t.Helper()
	p := apply.ApplyParams{Config: cfg(ssid)}
	if platform != "" {
		p.Platform = json.RawMessage(platform)
	}
	res, err := r.c.Apply(p)
	if err != nil || !res.OK {
		r.t.Fatalf("apply: %v %+v", err, res)
	}
	return res
}

func (r *rig) ssid() string {
	c, err := config.Parse(r.f.Files["/etc/segap/config.json"])
	if err != nil {
		r.t.Fatal(err)
	}
	return c.SSID
}

// confirmed: SegAP runs with settings A.
func confirmed(t *testing.T) *rig {
	t.Helper()
	r := newRig(t)
	r.c.Init()
	if err := r.c.Confirm(r.apply("A", `{"country":"DE"}`).Token); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestABackendOutsideThePackageRunsEveryStepInOrder(t *testing.T) {
	r := newRig(t)
	r.c.Init()
	r.apply("A", "")
	want := []string{"checkpoint", "before", "dhcp", "firewall", "leases", "wifi", "after"}
	if !reflect.DeepEqual(r.os.steps, want) || r.os.causes[0] != apply.CauseApply {
		t.Fatalf("steps %v %v", r.os.steps, r.os.causes)
	}
	if string(r.f.Files["/run/segap/wifi/segap-2g.conf"]) != "ssid=A\n" {
		t.Fatal("the plan's file is not written")
	}
	for _, call := range r.f.Calls {
		if strings.HasPrefix(call, "uci") || strings.Contains(call, "fw4") || strings.HasPrefix(call, "wifi") || strings.Contains(call, "init.d") {
			t.Errorf("an OpenWrt command: %s", call)
		}
	}
	if !r.f.HasCall("ip rule add pref 981 iif br-sg-g1 lookup main") {
		t.Fatal("no rule at 981")
	}
	st := r.c.Status()
	if st.Platform != "fake" || st.Pending == nil || st.Pending.SecondsLeft != 60 || st.Radios[0].Mode != "vlan" ||
		st.Radios[0].Segmented == nil || !*st.Radios[0].Segmented || st.Radios[0].ClientLimit != 32 {
		t.Fatalf("%+v %+v", st.Pending, st.Radios)
	}
	if err := r.c.Stop(true); err != nil {
		t.Fatal(err)
	}
	if n := len(r.os.steps); r.os.steps[n-1] != "stop last" {
		t.Fatalf("steps %v", r.os.steps)
	}
}

// The device's own USB port in the role LAN while no network runs: routing goes on, and the firewall stays.
func TestTheUsbPortAloneSwitchesRoutingOn(t *testing.T) {
	const forward = "/proc/sys/net/ipv4/ip_forward"
	for _, usbLan := range []string{"", "a port"} {
		r := newRig(t)
		r.os.usbLan = usbLan
		r.f.Files[forward] = []byte("0\n")
		r.c.Init()
		r.os.suspended = map[string]string{"g1": "x", "g2": "x", "g3": "x"}
		r.apply("A", "")
		if on := strings.TrimSpace(string(r.f.Files[forward])) == "1"; on != (usbLan != "") {
			t.Errorf("%q: routing %v", usbLan, on)
		}
		// The port gets the role while SegAP runs: the backend's Ensure says so, and it is planned again.
		r.os.usbLan, r.os.verdict = "another", apply.Verdict{Do: "rerender", Reason: "the USB port changed"}
		r.f.Reset()
		r.tick(1)
		r.os.verdict = apply.Verdict{}
		if on := strings.TrimSpace(string(r.f.Files[forward])) == "1"; !on || !r.f.HasCall("nft -f -") || r.c.Engine.Applied().Os.UsbLan != "another" {
			t.Errorf("%q: not planned again: %v", usbLan, r.f.Calls)
		}
	}
}

func TestAStopRemovesTheMainRulesWithoutTheState(t *testing.T) {
	r := newRig(t)
	r.f.Queries["ip -4 rule show"] = "0:\tfrom all lookup local\n981:\tfrom all iif br-sg-g1 lookup main\n992:\tfrom all iif sg2 lookup main\n" +
		"983:\tfrom all iif eth0 lookup main\n32766:\tfrom all lookup main\n"
	if err := r.c.Engine.Stop(); err != nil {
		t.Fatal(err)
	}
	if !r.f.HasCall("ip rule del pref 981 iif br-sg-g1") || !r.f.HasCall("ip rule del pref 992 iif sg2") || r.f.HasCall("ip rule del pref 983") {
		t.Fatalf("calls %v", r.f.Calls)
	}
}

func TestAConfirmedChangeStaysReversibleWhileTheGuardWatches(t *testing.T) {
	r := confirmed(t)
	r.os.verdict = apply.Verdict{Guarded: true, Left: 42}
	res := r.apply("B", `{"country":"FR"}`)
	id, left, conf := r.c.Pending()
	if id == "" || id == res.Token || strings.Contains(string(mustJSON(t, r.c.Status())), res.Token) || left != 60 || conf {
		t.Fatalf("pending %q %d %v", id, left, conf)
	}
	if err := r.c.ConfirmID("other"); err == nil {
		t.Fatal("a wrong id confirmed")
	}
	if err := r.c.ConfirmID(id); err != nil {
		t.Fatal(err)
	}
	if id2, left, conf := r.c.Pending(); id2 != id || left != 42 || !conf {
		t.Fatalf("pending %q %d %v", id2, left, conf)
	}
	if _, err := r.c.Apply(apply.ApplyParams{Config: cfg("C")}); err == nil || !strings.Contains(err.Error(), "checking the connection (42 s)") {
		t.Fatalf("another apply: %v", err)
	}
	r.tick(100) // past the deadline: no rollback any more
	if r.ssid() != "B" {
		t.Fatal("rolled back after the confirm")
	}
	r.os.verdict = apply.Verdict{Do: "rollback", Reason: "the default route is gone"}
	r.tick(1)
	r.os.verdict = apply.Verdict{}
	if r.ssid() != "A" || string(r.f.Files[platformFile]) != `{"country":"DE"}` || !r.c.Running() {
		t.Fatalf("not rolled back: %s %s", r.ssid(), r.f.Files[platformFile])
	}
	if c := r.os.causes[len(r.os.causes)-1]; c != apply.CauseRestore {
		t.Fatalf("cause %s", c)
	}
	if st := r.c.Status(); !strings.Contains(st.Error, "the default route is gone") || st.PendingApply || st.State != "running" {
		t.Fatalf("status %+v", st)
	}
	if err := r.c.ConfirmID(id); err == nil {
		t.Fatal("a late confirm says it worked")
	}
}

func TestTheChangeIsKeptWhenTheGuardsWindowCloses(t *testing.T) {
	r := confirmed(t)
	r.os.verdict = apply.Verdict{Guarded: true, Left: 60}
	if err := r.c.Confirm(r.apply("B", "").Token); err != nil {
		t.Fatal(err)
	}
	r.tick(3)
	r.os.verdict = apply.Verdict{}
	r.tick(1)
	if id, _, _ := r.c.Pending(); id != "" || r.f.Files["/etc/segap/pending.json"] != nil || r.ssid() != "B" {
		t.Fatal("still pending")
	}
}

func TestARollbackVerdictStopsWhatWasStoppedBefore(t *testing.T) {
	r := confirmed(t)
	if err := r.c.Stop(true); err != nil {
		t.Fatal(err)
	}
	r.os.verdict = apply.Verdict{Guarded: true}
	if err := r.c.Confirm(r.apply("B", "").Token); err != nil {
		t.Fatal(err)
	}
	r.os.verdict = apply.Verdict{Do: "rollback", Reason: "gone"}
	r.tick(1)
	if r.c.Running() || r.ssid() != "A" || r.f.Files["/etc/segap/stopped"] == nil {
		t.Fatal("SegAP was stopped before the change: it must be again")
	}
}

func TestAConfirmedChangeSurvivesARebootAndAnUnconfirmedOneDoesNot(t *testing.T) {
	r := confirmed(t)
	r.os.verdict = apply.Verdict{Guarded: true}
	if err := r.c.Confirm(r.apply("B", `{"country":"FR"}`).Token); err != nil {
		t.Fatal(err)
	}
	r.boot, r.uptime = "boot-2", 20
	r.daemon()
	r.c.Init()
	if id, _, _ := r.c.Pending(); id != "" || r.ssid() != "B" || !r.c.Running() {
		t.Fatal("the confirmed change is not kept")
	}
	r.apply("C", `{"country":"IT"}`)
	r.boot = "boot-3"
	r.daemon()
	r.c.Init()
	if r.ssid() != "B" || string(r.f.Files[platformFile]) != `{"country":"FR"}` {
		t.Fatalf("the unconfirmed change is kept: %s %s", r.ssid(), r.f.Files[platformFile])
	}
}

func TestARefusedOrFailedApplyPutsThePlatformsSettingsBack(t *testing.T) {
	r := confirmed(t)
	res, err := r.c.Apply(apply.ApplyParams{Config: json.RawMessage(`{"ssid":"","groups":[]}`), Platform: json.RawMessage(`{"country":"FR"}`)})
	if err != nil || res.OK {
		t.Fatalf("%v %+v", err, res)
	}
	r.os.wifiErr = errors.New("hostapd says no")
	if _, err := r.c.Apply(apply.ApplyParams{Config: cfg("B"), Platform: json.RawMessage(`{"country":"FR"}`)}); err == nil {
		t.Fatal("no error")
	}
	if string(r.f.Files[platformFile]) != `{"country":"DE"}` || r.ssid() != "A" {
		t.Fatalf("%s %s", r.f.Files[platformFile], r.ssid())
	}
}

// cut is the system after segapd was killed when /etc was as in snap; reboot: by a power cut.
func (r *rig) cut(snap map[string][]byte, reboot bool) {
	for p := range r.f.Files {
		if strings.HasPrefix(p, "/etc/") || (reboot && (strings.HasPrefix(p, "/tmp/") || strings.HasPrefix(p, "/run/"))) {
			delete(r.f.Files, p)
		}
	}
	for p, data := range snap {
		r.f.Files[p] = data
	}
	if reboot {
		r.boot, r.uptime = r.boot+"+", 20
	}
	r.daemon()
	r.c.Init()
}

func TestAChangeCutOffInTheMiddleIsUndone(t *testing.T) {
	for _, stopped := range []bool{false, true} {
		for _, reboot := range []bool{true, false} {
			r := confirmed(t)
			// An older checkpoint than A's: it must not come back.
			if err := r.c.Confirm(r.apply("A", `{"country":"AT"}`).Token); err != nil {
				t.Fatal(err)
			}
			if stopped {
				if err := r.c.Stop(true); err != nil {
					t.Fatal(err)
				}
			}
			r.flash.on = true
			r.apply("B", `{"country":"FR"}`)
			if err := r.c.Rollback(); err != nil {
				t.Fatal(err)
			}
			r.flash.on = false
			if len(r.flash.snaps) < 10 {
				t.Fatalf("only %d changes of /etc", len(r.flash.snaps))
			}
			for i, snap := range r.flash.snaps {
				r.cut(snap, reboot)
				r.tick(apply.DefaultRollbackS + 1) // a kill after the apply was done: its deadline
				if id, _, _ := r.c.Pending(); id != "" || r.f.Files["/etc/segap/pending.json"] != nil || r.ssid() != "A" ||
					string(r.f.Files[platformFile]) != `{"country":"AT"}` || r.c.Running() == stopped || (r.f.Files["/etc/segap/stopped"] != nil) != stopped {
					t.Fatalf("stopped before %v, reboot %v, cut after change %d: %q %s %s running %v", stopped, reboot, i, id, r.ssid(), r.f.Files[platformFile], r.c.Running())
				}
			}
		}
	}
}

func TestASettingThatCantBeNotedIsNotApplied(t *testing.T) {
	r := confirmed(t)
	r.f.Fail["write /etc/segap/pending.json"] = errors.New("no space left on device")
	r.os.steps = nil
	if _, err := r.c.Apply(apply.ApplyParams{Config: cfg("B"), Platform: json.RawMessage(`{"country":"FR"}`)}); err == nil {
		t.Fatal("applied without a way back")
	}
	if r.ssid() != "A" || string(r.f.Files[platformFile]) != `{"country":"DE"}` || !r.c.Running() || strings.Contains(strings.Join(r.os.steps, " "), "before") {
		t.Fatalf("%s %s %v", r.ssid(), r.f.Files[platformFile], r.os.steps)
	}
}

func TestTheConfigAndThePlatformsSettingsGoBackTogether(t *testing.T) {
	r := confirmed(t)
	if err := r.c.Confirm(r.apply("B", `{"country":"FR"}`).Token); err != nil {
		t.Fatal(err)
	}
	res, err := r.c.Apply(apply.ApplyParams{Config: json.RawMessage(`{"ssid":"","groups":[]}`), Platform: json.RawMessage(`{"country":"IT"}`)})
	if err != nil || res.OK {
		t.Fatalf("%v %+v", err, res)
	}
	if string(r.f.Files[platformFile]) != `{"country":"FR"}` {
		t.Fatalf("a refused change was written: %s", r.f.Files[platformFile])
	}
	if err := r.c.Rollback(); err != nil {
		t.Fatal(err)
	}
	if r.ssid() != "A" || string(r.f.Files[platformFile]) != `{"country":"DE"}` {
		t.Fatalf("%s with %s", r.ssid(), r.f.Files[platformFile])
	}
}

func TestAConfigIsCheckedWithTheSettingsThatComeWithIt(t *testing.T) {
	r := newRig(t)
	r.os.country = true
	r.c.Init()
	for platform, want := range map[string]bool{"": false, "null": false, `{"country":"DE"}`: true} {
		v, err := r.c.ValidateChange(apply.ValidateParams{Config: cfg("A"), Platform: json.RawMessage(platform)})
		if err != nil || v.OK != want {
			t.Fatalf("%q: %v %+v", platform, err, v)
		}
	}
	if r.f.Files[platformFile] != nil || len(r.os.steps) != 0 {
		t.Fatalf("a check wrote something: %v", r.os.steps)
	}
	r.apply("A", `{"country":"DE"}`)
	if v, err := r.c.Validate(cfg("B")); err != nil || !v.OK {
		t.Fatalf("with the stored settings: %v %+v", err, v)
	}
}

func TestAChangeKeptAtOnceStaysReversibleWhileTheGuardWatches(t *testing.T) {
	r := confirmed(t)
	r.os.verdict = apply.Verdict{Guarded: true, Left: 60}
	now := 0
	res, err := r.c.Apply(apply.ApplyParams{Config: cfg("B"), Platform: json.RawMessage(`{"country":"FR"}`), RollbackS: &now})
	if err != nil || !res.OK {
		t.Fatalf("%v %+v", err, res)
	}
	if _, _, conf := r.c.Pending(); !conf {
		t.Fatal("not reversible")
	}
	if err := r.c.Confirm(res.Token); err != nil {
		t.Fatal(err)
	}
	r.tick(5)
	if r.ssid() != "B" {
		t.Fatal("rolled back without a reason")
	}
	r.os.verdict = apply.Verdict{Do: "rollback", Reason: "route gone"}
	r.tick(1)
	if r.ssid() != "A" || string(r.f.Files[platformFile]) != `{"country":"DE"}` || !r.c.Running() {
		t.Fatalf("%s %s", r.ssid(), r.f.Files[platformFile])
	}
	// Without a guard nothing stays pending.
	r.os.verdict = apply.Verdict{}
	if _, err := r.c.Apply(apply.ApplyParams{Config: cfg("C"), RollbackS: &now}); err != nil {
		t.Fatal(err)
	}
	if id, _, _ := r.c.Pending(); id != "" || r.f.Files["/etc/segap/pending.json"] != nil || r.ssid() != "C" {
		t.Fatal("still pending")
	}
}

func TestAConfirmedChangeThatBrokeTheUplinkIsUndoneAfterARestart(t *testing.T) {
	for _, fails := range []bool{false, true} { // the start after the restart fails once
		r := confirmed(t)
		r.os.verdict = apply.Verdict{Guarded: true, Left: 60}
		if err := r.c.Confirm(r.apply("B", "").Token); err != nil {
			t.Fatal(err)
		}
		r.ready = false
		if fails {
			r.os.wifiErr = errors.New("busy")
		}
		r.daemon()
		r.c.Init()
		r.os.wifiErr = nil
		r.tick(apply.RetryFirst + 1)
		if id, _, _ := r.c.Pending(); id == "" || !r.c.Running() || r.ssid() != "B" {
			t.Fatalf("fails %v: pending %q, running %v", fails, id, r.c.Running())
		}
		r.os.verdict = apply.Verdict{Do: "rollback", Reason: "route gone"}
		r.tick(1)
		if r.ssid() != "A" || !r.c.Running() {
			t.Fatalf("fails %v: A is not back", fails)
		}
	}
}

func TestAConfirmedChangeThatDoesntStartBlocksNothingForLong(t *testing.T) {
	r := confirmed(t)
	r.os.verdict = apply.Verdict{Guarded: true, Left: 60}
	if err := r.c.Confirm(r.apply("B", "").Token); err != nil {
		t.Fatal(err)
	}
	r.os.wifiErr = errors.New("no such radio")
	r.daemon()
	r.c.Init()
	r.tick(apply.RetryFirst + 2)
	if id, _, _ := r.c.Pending(); id != "" {
		t.Fatal("still pending")
	}
	r.os.wifiErr = nil
	r.apply("C", "")
}

func TestARollbackBringsBackAStartThatWaited(t *testing.T) {
	r := confirmed(t)
	r.ready = false
	r.daemon()
	r.c.Init() // waits for the uplink
	r.apply("B", "")
	r.tick(apply.DefaultRollbackS + 1)
	if r.ssid() != "A" || !r.c.Running() || r.f.Files["/etc/segap/stopped"] != nil {
		t.Fatalf("%s, running %v", r.ssid(), r.c.Running())
	}
}

func TestARollbackToStoppedForgetsTheNextTry(t *testing.T) {
	r := confirmed(t)
	if err := r.c.Stop(true); err != nil {
		t.Fatal(err)
	}
	r.apply("B", "")
	r.os.wifiErr = errors.New("busy")
	r.daemon()
	r.c.Init() // B doesn't start: the next try is due before or after the deadline
	r.tick(apply.DefaultRollbackS + 1)
	r.os.wifiErr = nil
	r.tick(2 * apply.RetryMax)
	if r.c.Running() || r.ssid() != "A" || r.f.Files["/etc/segap/stopped"] == nil {
		t.Fatalf("%s, running %v", r.ssid(), r.c.Running())
	}
}

func TestAServersConfigCanBeUndoneWhileAStartWaits(t *testing.T) {
	r := confirmed(t)
	r.os.verdict = apply.Verdict{Do: "stop", Reason: "route gone"}
	r.tick(1)
	r.os.verdict = apply.Verdict{}
	if r.c.Running() {
		t.Fatal("not stopped")
	}
	res, err := r.c.RemotePut(cfg("S"), r.c.ConfigRev(), 60)
	if err != nil || res.Token == "" || !r.c.Running() {
		t.Fatalf("%v %+v", err, res)
	}
	r.tick(61)
	if r.ssid() != "A" || !r.c.Running() {
		t.Fatalf("%s, running %v", r.ssid(), r.c.Running())
	}
}

func TestTheInterfacesStayCurrentWhileStopped(t *testing.T) {
	r := confirmed(t)
	if err := r.c.Stop(true); err != nil {
		t.Fatal(err)
	}
	n := len(r.c.Interfaces())
	r.os.si.Interfaces = append(r.os.si.Interfaces, render.Iface{Name: "eth1", Up: true, Default: true})
	r.tick(10)
	if got := r.c.Interfaces(); len(got) != n+1 || got[n].Name != "eth1" {
		t.Fatalf("%+v", got)
	}
}

func TestAnApplyFromAnOldRevisionIsAConflict(t *testing.T) {
	r := confirmed(t)
	got, err := r.c.ConfigGet()
	if err != nil || got.Rev == "" {
		t.Fatal(err, got)
	}
	if err := r.c.Confirm(r.apply("B", "").Token); err != nil {
		t.Fatal(err)
	}
	r.os.steps = nil
	_, err = r.c.Apply(apply.ApplyParams{Config: cfg("C"), BaseRev: got.Rev, Platform: json.RawMessage(`{}`)})
	var re *apply.RemoteError
	if !errors.As(err, &re) || re.Code != "conflict" || len(r.os.steps) != 0 || r.ssid() != "B" {
		t.Fatalf("%v %v", err, r.os.steps)
	}
	got, _ = r.c.ConfigGet()
	if _, err := r.c.Apply(apply.ApplyParams{Config: cfg("C"), BaseRev: got.Rev}); err != nil {
		t.Fatal(err)
	}
}

func TestASuspendedNetworkKeepsItsNumberAndComesBack(t *testing.T) {
	r := confirmed(t)
	names := func() string {
		var out []string
		for _, g := range r.c.Engine.Applied().Groups {
			out = append(out, fmt.Sprintf("%s=%d", g.ID, g.Index))
		}
		return strings.Join(out, " ")
	}
	r.os.suspended, r.os.uplinks = map[string]string{"g2": "it overlaps eth0"}, true
	r.tick(5)
	if names() != "g1=1 g3=3" || r.c.Status().Suspended["g2"] != "it overlaps eth0" || !r.f.HasCall("ip link del br-sg-g2") {
		t.Fatalf("groups %s", names())
	}
	r.os.suspended, r.os.verdict = nil, apply.Verdict{Do: "rerender", Reason: "uplink change"}
	r.tick(1)
	r.os.verdict = apply.Verdict{}
	if names() != "g1=1 g2=2 g3=3" || r.c.Status().Suspended != nil {
		t.Fatalf("groups %s", names())
	}
}

// closedIn is cfg with g2's uplinkLan as given ("": no such key).
func closedIn(ssid, uplinkLan string) json.RawMessage {
	s := string(cfg(ssid))
	if uplinkLan != "" {
		s = strings.Replace(s, `"id":"g2"`, `"id":"g2","uplinkLan":`+uplinkLan, 1)
	}
	return json.RawMessage(s)
}

func TestAClosedNetworkNeverOpensByAccident(t *testing.T) {
	r := confirmed(t)
	closed := func() bool {
		c, err := config.Parse(r.f.Files["/etc/segap/config.json"])
		if err != nil {
			t.Fatal(err)
		}
		if !c.Groups[0].MayReachUplinkLan() || !c.Groups[2].MayReachUplinkLan() {
			t.Fatal("another network was closed")
		}
		return !c.Groups[1].MayReachUplinkLan()
	}
	step := func(ssid, uplinkLan string, want, warned bool) {
		t.Helper()
		data := closedIn(ssid, uplinkLan)
		v, err := r.c.Validate(data)
		if err != nil || strings.Contains(strings.Join(v.Warnings, " "), "stays closed") != warned {
			t.Fatalf("%s: validate: %v %+v", ssid, err, v)
		}
		res, err := r.c.Apply(apply.ApplyParams{Config: data})
		if err != nil || !res.OK || strings.Contains(strings.Join(res.Warnings, " "), "Net g2: the new settings") != warned {
			t.Fatalf("%s: %v %+v", ssid, err, res)
		}
		if err := r.c.Confirm(res.Token); err != nil || closed() != want {
			t.Fatalf("%s: closed %v, %v", ssid, closed(), err)
		}
	}
	step("B", "", false, false)
	step("C", "false", true, false)
	step("D", "", true, true)
	step("E", "true", false, false)
	step("F", "false", true, false)
	// The same from the management server, running and stopped.
	for i, ssid := range []string{"G", "H"} {
		if i == 1 {
			if err := r.c.Stop(true); err != nil {
				t.Fatal(err)
			}
		}
		got, err := r.c.ConfigGet()
		if err != nil {
			t.Fatal(err)
		}
		res, err := r.c.RemotePut(closedIn(ssid, ""), got.Rev, 0)
		if err != nil || !closed() || r.ssid() != ssid || !res.Applied {
			t.Fatalf("%s: %v %+v", ssid, err, res)
		}
	}
	// A rollback brings back what was, also an open network.
	if err := r.c.Start(); err != nil {
		t.Fatal(err)
	}
	step("I", "true", false, false)
	if _, err := r.c.Apply(apply.ApplyParams{Config: closedIn("J", "false")}); err != nil || !closed() {
		t.Fatal(err)
	}
	r.tick(61)
	if r.ssid() != "I" || closed() {
		t.Fatal("not rolled back to the open network")
	}
}

func TestTheStartAtBootWaitsForTheUplink(t *testing.T) {
	r := confirmed(t)
	r.ready = false
	r.daemon()
	r.c.Init()
	r.tick(10)
	if r.c.Running() {
		t.Fatal("started without an uplink")
	}
	r.ready = true
	r.tick(1)
	if !r.c.Running() {
		t.Fatal("not started with an uplink")
	}
	r.ready = false
	r.daemon()
	r.c.Init()
	r.tick(apply.BootWait)
	if !r.c.Running() {
		t.Fatal("not started after the wait")
	}
}

func TestAFailedStartIsTriedAgain(t *testing.T) {
	r := confirmed(t)
	r.os.wifiErr = errors.New("no such radio")
	r.daemon()
	r.c.Init()
	r.os.steps = nil
	r.tick(29)
	if len(r.os.steps) != 0 {
		t.Fatalf("too early: %v", r.os.steps)
	}
	r.tick(1) // the second try, the third 60 s later
	r.os.wifiErr = nil
	r.tick(59)
	if r.c.Running() {
		t.Fatal("too early")
	}
	r.tick(1)
	if !r.c.Running() || r.c.Status().Error != "" {
		t.Fatal("not started")
	}
}

func TestTheGuardEndsAStartAtMostThreeTimesAgain(t *testing.T) {
	r := confirmed(t)
	r.os.verdict = apply.Verdict{Do: "rollback", Reason: "the gateway is gone"} // nothing to roll back to
	r.tick(1)
	if st := r.c.Status(); r.c.Running() || st.State != "error" || !strings.Contains(st.Error, "the gateway is gone") {
		t.Fatalf("%+v", st)
	}
	r.os.causes = nil
	r.tick(2 * apply.GuardRetry * (apply.GuardRetryMax + 2))
	starts := 0
	for _, c := range r.os.causes {
		if c == apply.CauseStart {
			starts++
		}
	}
	if starts != apply.GuardRetryMax || r.c.Running() {
		t.Fatalf("%d starts", starts)
	}
	r.os.verdict = apply.Verdict{}
	if err := r.c.Start(); err != nil || !r.c.Running() {
		t.Fatal(err)
	}
}

func TestEnsureRulesPutsADeletedRuleBack(t *testing.T) {
	r := confirmed(t)
	var have []string
	for _, x := range r.c.Engine.Applied().Rules[1:] {
		a := x.Args()
		line := a[1] + ":\tfrom all "
		have = append(have, line+strings.Join(a[2:], " "))
	}
	r.f.Queries["ip -4 rule show"] = strings.Join(have, "\n") + "\n"
	r.f.Reset()
	r.c.Engine.EnsureRules()
	want := "ip rule add " + strings.Join(r.c.Engine.Applied().Rules[0].Args(), " ")
	if len(r.f.Calls) != 1 || r.f.Calls[0] != want {
		t.Fatalf("calls %v, want %s", r.f.Calls, want)
	}
}

func TestRenderFilesOfAnotherBackend(t *testing.T) {
	r := newRig(t)
	c, err := config.Parse(cfg("A"))
	if err != nil {
		t.Fatal(err)
	}
	files := apply.RenderFilesWith(r.os, c, r.os.si)
	if files["segap-2g.conf"] != "ssid=A\n" || files["sgfw.nft"] == "" || files["segap.nft"] == "" || files["commands.sh"] == "" {
		t.Fatalf("%v", files)
	}
	if _, ok := files["uci.batch"]; ok {
		t.Fatal("uci.batch")
	}
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// What a backend has to say at this moment is in the status only as long as it says it, and never in the plan.
func TestWarningsOfTheMoment(t *testing.T) {
	r := newRig(t)
	r.apply("A", "")
	own := len(r.c.Status().Warnings)
	r.os.warnings = []string{"the adapter is deaf"}
	for range 2 {
		if w := r.c.Status().Warnings; len(w) != own+1 || w[own] != "the adapter is deaf" {
			t.Fatalf("%q", w)
		}
	}
	r.os.warnings = nil
	if w := r.c.Status().Warnings; len(w) != own {
		t.Errorf("still there: %q", w)
	}
}

// keeperOS is a backend that keeps the devices of a port apart by itself.
type keeperOS struct {
	*fakeOS
	appeared []string
}

func (k *keeperOS) PortAppeared(dev string) { k.appeared = append(k.appeared, dev) }

// The filter of a port is the work of one: the engine does it for a router, and leaves it to a backend that says so.
func TestThePortFilterIsSetByOne(t *testing.T) {
	for _, keeper := range []bool{false, true} {
		r := newRig(t)
		k := &keeperOS{fakeOS: r.os}
		var os apply.Backend = r.os
		if keeper {
			os = k
		}
		r.c = apply.NewControllerWith(r.flash, apply.DefaultPaths(), apply.Options{Backend: os, NoTethering: true}, t.Logf)
		r.c.Init()
		const port = "segap-2g-v1"
		r.f.Dirs["/sys/class/net"] = append(r.f.Dirs["/sys/class/net"], port)
		change := func(see string) {
			t.Helper()
			c := strings.Replace(string(cfg("A")), `"name":"Net g1"`, `"name":"Net g1","devicesSeeEachOther":`+see, 1)
			if res, err := r.c.Apply(apply.ApplyParams{Config: json.RawMessage(c)}); err != nil || !res.OK {
				t.Fatal(err, res)
			}
		}
		change("false")
		if p := r.c.Engine.Applied().Ports[0]; p.Name != port || !p.DropLocal {
			t.Fatalf("%+v", p)
		}
		r.c.PortAppeared(port)
		if err := r.c.PortHotplug("add", port); err != nil {
			t.Fatal(err)
		}
		r.c.Engine.EnsurePorts()
		if r.f.TcDrops[port] == keeper || !r.f.HasCall("ip link set dev "+port+" master br-sg-g1") {
			t.Errorf("keeper %v: the engine's filter %v, calls %v", keeper, r.f.TcDrops[port], r.f.Calls)
		}
		if keeper && !reflect.DeepEqual(k.appeared, []string{port, port}) {
			t.Errorf("announced: %v", k.appeared)
		}
		// The backend's filter isn't on the engine's list: it must not take it off either.
		r.f.TcDrops[port] = true
		change("true")
		r.c.Engine.EnsurePorts()
		if r.f.TcDrops[port] != keeper || len(r.c.Engine.OpenBridges()) != 0 {
			t.Errorf("keeper %v: after the change the filter is %v, open %v", keeper, r.f.TcDrops[port], r.c.Engine.OpenBridges())
		}
	}
}
