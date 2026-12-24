package apply

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// The address plan's key survives the router's own changes: LuCI's (and ctl's) apply, the server's config.put,
// network.enable and profile.select, the USB link editing.
func TestAddressingKeySurvivesTheRoutersChanges(t *testing.T) {
	f, c, _ := newController(t)
	key := `{"managed":true,"block":"10.192.8.0/21","prefix":24}`
	js := strings.Replace(two(""), `"groups":`, `"addressing":`+key+`,"groups":`, 1)
	saved := func(what string) {
		t.Helper()
		var o map[string]json.RawMessage
		if err := json.Unmarshal(f.Files[c.Paths.ConfigFile], &o); err != nil {
			t.Fatal(err)
		}
		var got, want any
		_ = json.Unmarshal(o["addressing"], &got)
		_ = json.Unmarshal([]byte(key), &want)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: addressing is %s", what, o["addressing"])
		}
	}
	applyCfg(t, c, js, 0)
	saved("apply")
	if res, err := c.RemoteChange(func(cfg *config.Config) (*config.Config, bool, error) {
		changed, err := cfg.SetGroupEnabled("g2", false)
		return cfg, changed, err
	}, 0); err != nil || res == nil {
		t.Fatal(err)
	}
	saved("network.enable")
	if _, err := c.RemoteChange(func(cfg *config.Config) (*config.Config, bool, error) {
		next, err := cfg.SelectProfile(cfg.ActiveProfile)
		return next, true, err
	}, 0); err != nil {
		t.Fatal(err)
	}
	saved("profile.select")
	cur, rev, err := c.RemoteConfig()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.RemotePut(cur, rev, 0); err != nil {
		t.Fatal(err)
	}
	saved("config.put")
	if res, err := c.UsbLinkSave(LinkSaveParams{Link: json.RawMessage(`{"id":"u1","name":"B","serial":"2A84859D0F1E","mode":"RC32_ROUTER"}`)}); err != nil || !res.OK {
		t.Fatalf("%+v %v", res, err)
	}
	saved("usb_link_save")
	got, err := c.ConfigGet()
	if err != nil || !strings.Contains(string(got.Config), `"block": "10.192.8.0/21"`) {
		t.Fatalf("config-get: %v %s", err, got.Config)
	}
}
