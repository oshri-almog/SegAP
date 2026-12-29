package apply

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

func remoteErr(t *testing.T, err error, code string) *RemoteError {
	t.Helper()
	re, ok := err.(*RemoteError)
	if !ok || re.Code != code {
		t.Fatalf("want %s, got %v", code, err)
	}
	return re
}

func TestRemotePutWhileRunningAppliesWithTheRollbackArmed(t *testing.T) {
	f, c, clk := newController(t)
	c.Init()
	applyCfg(t, c, two(""), 0)
	_, rev, err := c.RemoteConfig()
	if err != nil {
		t.Fatal(err)
	}
	// Another revision: conflict, with the router's config and revision.
	re := remoteErr(t, func() error { _, err := c.RemotePut(json.RawMessage(two("")), "old", 60); return err }(), "conflict")
	if d := re.Details.(map[string]any); d["rev"] != rev {
		t.Fatalf("%+v", re)
	}
	// Problems: invalid, the details a list of strings.
	bad := strings.Replace(two(""), `"ssid":"SegAP"`, `"ssid":""`, 1)
	re = remoteErr(t, func() error { _, err := c.RemotePut(json.RawMessage(bad), rev, 60); return err }(), "invalid")
	if probs, ok := re.Details.([]string); !ok || len(probs) == 0 || !strings.Contains(re.Message, probs[0]) {
		t.Fatalf("%#v", re.Details)
	}
	if c.ConfigRev() != rev {
		t.Fatal("a refused config was saved")
	}
	// Saved and applied, waiting for its confirmation.
	res, err := c.RemotePut(json.RawMessage(strings.Replace(two(""), `"ssid":"SegAP"`, `"ssid":"Depot"`, 1)), rev, 60)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Applied || res.Token == "" || res.Rev != c.ConfigRev() || ssidNow(f) != "Depot" || !strings.Contains(string(res.Config), `"ssid": "Depot"`) {
		t.Fatalf("%+v", res)
	}
	if c.PendingToken() != res.Token {
		t.Fatal("no rollback armed")
	}
	// While it waits, other changes are refused (busy).
	remoteErr(t, func() error { _, err := c.RemotePut(json.RawMessage(two("")), res.Rev, 60); return err }(), "busy")
	remoteErr(t, func() error { _, err := c.RemoteStop(); return err }(), "busy")
	// Unconfirmed: rolled back by itself.
	clk.uptime += 61
	c.Tick()
	if ssidNow(f) != "SegAP" || c.ConfigRev() != rev {
		t.Fatal("not rolled back")
	}
	// Confirmed: kept.
	res, err = c.RemotePut(json.RawMessage(strings.Replace(two(""), `"ssid":"SegAP"`, `"ssid":"Depot"`, 1)), rev, 60)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Confirm(res.Token); err != nil {
		t.Fatal(err)
	}
	clk.uptime += 100
	c.Tick()
	if ssidNow(f) != "Depot" {
		t.Fatal("rolled back after the confirmation")
	}
}

func TestRemotePutWhileStoppedOnlySaves(t *testing.T) {
	f, c, _ := newController(t)
	c.Init()
	_, rev, _ := c.RemoteConfig()
	res, err := c.RemotePut(json.RawMessage(two("")), rev, 60)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Applied || res.Token != "" || c.Running() || f.Files["/etc/segap/stopped"] == nil || f.HasCall("ip link add") {
		t.Fatalf("%+v running=%v", res, c.Running())
	}
	saved, _ := config.Parse(f.Files["/etc/segap/config.json"])
	if len(saved.Groups) != 2 || saved.ActiveProfile == "" || res.Rev != c.ConfigRev() {
		t.Fatalf("not saved normalized: %s", f.Files["/etc/segap/config.json"])
	}
	// hotspot.start starts it.
	if state, err := c.RemoteStart(); err != nil || state != "RUNNING" || !c.Running() {
		t.Fatal(state, err)
	}
	if state, err := c.RemoteStop(); err != nil || state != "STOPPED" || c.Running() || f.Files["/etc/segap/stopped"] == nil {
		t.Fatal(state, err)
	}
	if s, _ := c.EngineState(); s != "STOPPED" {
		t.Fatal(s)
	}
}

func TestRemotePutReplacesADamagedConfig(t *testing.T) {
	for _, damaged := range []string{"", "{\"groups\":"} {
		f, c, _ := newController(t)
		f.Files["/etc/segap/config.json"] = []byte(damaged)
		c.Init()
		res, err := c.RemotePut(json.RawMessage(two("")), "the server's revision", 60)
		if err != nil {
			t.Fatalf("%q: %v", damaged, err)
		}
		if saved, err := config.Parse(f.Files["/etc/segap/config.json"]); err != nil || len(saved.Groups) != 2 || res.Rev != c.ConfigRev() || c.Running() {
			t.Fatalf("%q: %v %+v", damaged, err, res)
		}
	}
}

func TestRemoteStartRefusesAConfigWithProblems(t *testing.T) {
	f, c, _ := newController(t)
	c.Init()
	f.Files["/etc/segap/config.json"] = []byte(strings.Replace(two(""), `"ssid":"SegAP"`, `"ssid":""`, 1))
	_, err := c.RemoteStart()
	if re := remoteErr(t, err, "invalid"); !strings.HasPrefix(re.Message, "Fix before starting") || len(re.Details.([]string)) == 0 {
		t.Fatalf("%+v", re)
	}
}

func TestRemoteChangeProfileAndNetwork(t *testing.T) {
	f, c, _ := newController(t)
	c.Init()
	applyCfg(t, c, two(`"profiles":[{"id":"p1","name":"Default"},{"id":"p2","name":"Event","ssid":"EventNet","channel":11}],"activeProfile":"p1"`), 0)
	sel := func(id string) (*RemoteResult, error) {
		return c.RemoteChange(func(cfg *config.Config) (*config.Config, bool, error) {
			next, err := cfg.SelectProfile(id)
			return next, err == nil, err
		}, 0)
	}
	res, err := sel("p2")
	if err != nil {
		t.Fatal(err)
	}
	saved, _ := config.Parse(res.Config)
	if saved.ActiveProfile != "p2" || saved.SSID != "EventNet" || saved.Channel != 11 || ssidNow(f) != "EventNet" {
		t.Fatalf("%s", res.Config)
	}
	// The profile left keeps the settings it had (synced before the switch).
	for _, p := range saved.Profiles {
		if p.ID == "p1" && p.SSID() != "SegAP" {
			t.Fatalf("p1 lost its settings: %s", res.Config)
		}
	}
	if _, err := sel("nope"); err == nil {
		t.Fatal("an unknown profile")
	}
	enable := func(id string, on bool) (*RemoteResult, error) {
		return c.RemoteChange(func(cfg *config.Config) (*config.Config, bool, error) {
			changed, err := cfg.SetGroupEnabled(id, on)
			return cfg, changed, err
		}, 0)
	}
	before := c.ConfigRev()
	res, err = enable("g2", true) // already on: nothing changes
	if err != nil || res.Rev != before {
		t.Fatal(res, err)
	}
	if res, err = enable("g2", false); err != nil {
		t.Fatal(err)
	}
	if saved, _ := config.Parse(res.Config); saved.Group("g2").Enabled {
		t.Fatal("not switched off")
	}
	re := remoteErr(t, func() error { _, err := enable("g1", false); return err }(), "invalid")
	if re.Message != "At least one network has to stay on" {
		t.Fatal(re.Message)
	}
}

func TestRemotePutRefusesADirectionChange(t *testing.T) {
	_, c, _ := newController(t)
	c.Init()
	link := `{"id":"u1","name":"Board","serial":"2A84859D0F1E","mode":"RC32_ROUTER","remoteSubnets":[]}`
	applyCfg(t, c, cfgJSON(`"usbLinks":[`+link+`]`, groupSpec{"g1", "Home", "10", ""}), 0)
	_, rev, _ := c.RemoteConfig()
	turned := cfgJSON(`"usbLinks":[`+strings.Replace(link, "RC32_ROUTER", "PHONE_ROUTER", 1)+`]`, groupSpec{"g1", "Home", "10", ""})
	_, err := c.RemotePut(json.RawMessage(turned), rev, 60)
	if re := remoteErr(t, err, "invalid"); !strings.Contains(re.Message, "Switch direction") {
		t.Fatal(re.Message)
	}
}
