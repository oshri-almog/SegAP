package gate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/daemon"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/api"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// linuxOS is the OpenWrt backend under another name: only then the status names the pending change.
type linuxOS struct{ apply.OpenWrt }

func (*linuxOS) Name() string { return "linux" }

const (
	pwHome  = "home-pass-1234"
	pwGuest = `gu"est\pass<5678`
	conf    = `{"ssid":"SegAP","channel":6,"bssid":"02:00:00:00:00:01","groups":[
{"id":"g1","name":"Home","password":"home-pass-1234","gateway":"192.168.10.1","prefix":24,"dhcpStart":"192.168.10.100","dhcpEnd":"192.168.10.200","fromSet":"s1"},
{"id":"g2","name":"Guests","password":"gu\"est\\pass<5678","gateway":"192.168.20.1","prefix":24,"dhcpStart":"192.168.20.100","dhcpEnd":"192.168.20.200"}]}`
)

// real is a gate on a real daemon and controller, on a fake router.
type real struct {
	t   *testing.T
	d   *daemon.Daemon
	g   *Gate
	f   *system.Fake
	now float64
}

func newReal(t *testing.T) *real {
	t.Helper()
	si, err := render.LoadSysInfo(filepath.Join("..", "..", "..", "testdata", "golden", "one-group-2g", "sysinfo.json"))
	if err != nil {
		t.Fatal(err)
	}
	r := &real{t: t, f: system.NewFake(), now: 10}
	r.f.SeedFromSysInfo(si)
	r.f.Files["/etc/segap/config.json"] = []byte(conf)
	paths := apply.DefaultPaths()
	paths.RunDir = t.TempDir()
	log := daemon.NewLogBuf(1000)
	log.Echo = false
	ctl := apply.NewControllerWith(r.f, paths, apply.Options{Backend: &linuxOS{}}, log.Logf)
	ctl.Collect = func() (*render.SysInfo, error) { return si, nil }
	ctl.Uptime = func() float64 { return r.now }
	ctl.BootID = func() string { return "b" }
	r.d = &daemon.Daemon{Ctl: ctl, Log: log, Extra: api.New(r.f, ctl)}
	r.g = New(Options{Keep: ctl.ConfirmID, Handle: func(m string, p json.RawMessage) (any, error) {
		return r.d.Handle(daemon.Request{Method: m, Params: p})
	}})
	return r
}

func (r *real) call(method, params string) (map[string]any, *Error) {
	r.t.Helper()
	res, err := r.g.Call(context.Background(), method, json.RawMessage(params))
	if err != nil {
		return nil, err
	}
	var o map[string]any
	if err := json.Unmarshal(res, &o); err != nil {
		r.t.Fatalf("%s: %s", method, res)
	}
	return o, nil
}

func (r *real) must(method, params string) map[string]any {
	r.t.Helper()
	o, err := r.call(method, params)
	if err != nil {
		r.t.Fatalf("%s: %+v", method, err)
	}
	return o
}

func (r *real) stored() map[string]string {
	var c struct {
		Groups []struct{ ID, Password string }
	}
	if err := json.Unmarshal(r.f.Files["/etc/segap/config.json"], &c); err != nil {
		r.t.Fatal(err)
	}
	out := map[string]string{}
	for _, g := range c.Groups {
		out[g.ID] = g.Password
	}
	return out
}

func js(v any) string {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(data)
}

func groups(c any) []any { return c.(map[string]any)["groups"].([]any) }

func group(c any, i int) map[string]any { return groups(c)[i].(map[string]any) }

func hasSecret(s string) bool {
	return strings.Contains(s, pwHome) || strings.Contains(s, "home-pass") || strings.Contains(s, `est\\pass`) || strings.Contains(s, `est\pass`)
}

func TestConfigRoundTrip(t *testing.T) {
	r := newReal(t)
	c := r.must("config_get", "")
	if hasSecret(js(c)) || group(c["config"], 0)["password"] != Mask || group(c["config"], 1)["password"] != Mask {
		t.Fatalf("%s", js(c))
	}
	if group(c["config"], 0)["name"] != "Home" || c["rev"] == "" {
		t.Errorf("%s", js(c))
	}
	// Sent back as it came: the passwords stay.
	if v := r.must("validate", js(map[string]any{"config": c["config"]})); v["ok"] != true {
		t.Fatalf("%v", v)
	}
	a := r.must("apply", js(map[string]any{"config": c["config"], "baseRev": c["rev"], "rollbackS": 60}))
	if a["ok"] != true || a["token"] != nil || a["id"] == nil {
		t.Fatalf("%v", a)
	}
	if s := r.stored(); s["g1"] != pwHome || s["g2"] != pwGuest {
		t.Fatalf("stored: %v", s)
	}
	// The new revision, and the id the status has.
	now := r.must("config_get", "")
	if a["rev"] != now["rev"] || a["rev"] == c["rev"] {
		t.Errorf("rev %v, now %v, before %v", a["rev"], now["rev"], c["rev"])
	}
	st := r.must("status", "")
	if p := st["pending"].(map[string]any); p["id"] != a["id"] || p["confirmed"] != false {
		t.Errorf("%v", p)
	}
	token := r.d.Ctl.PendingToken()
	if token == "" || strings.Contains(js(a)+js(st)+js(r.must("logs", "")), token) {
		t.Error("the confirm token got out")
	}
	if ChangeID(token) != a["id"] {
		t.Error("the id isn't the controller's")
	}
	if err := r.g.Keep(context.Background(), "abc123"); err == nil || err.Code != CodeInvalid {
		t.Errorf("another id: %v", err)
	}
	if err := r.g.Keep(context.Background(), token+token+"x"); err == nil || err.Code != CodeInvalid {
		t.Errorf("no id: %v", err)
	}
	if err := r.g.Keep(context.Background(), a["id"].(string)); err != nil {
		t.Fatal(err)
	}
	if r.d.Ctl.PendingToken() != "" {
		t.Error("not kept")
	}
	// From the page's old revision: a conflict, with the settings as they are now, masked.
	_, err := r.call("apply", js(map[string]any{"config": c["config"], "baseRev": c["rev"]}))
	if err == nil || err.Code != CodeConflict || hasSecret(js(err)) || !strings.Contains(string(err.Details), Mask) || !strings.Contains(string(err.Details), now["rev"].(string)) {
		t.Fatalf("%+v %s", err, js(err))
	}
	if codeRe.FindString(err.Code) == "" {
		t.Error(err.Code)
	}
}

func TestKeepTooLate(t *testing.T) {
	r := newReal(t)
	c := r.must("config_get", "")
	a := r.must("apply", js(map[string]any{"config": c["config"], "baseRev": c["rev"], "rollbackS": 30}))
	if _, err := r.call("usb_link_delete", `{"id":"u1"}`); err == nil || err.Code != CodeBusy {
		t.Errorf("while a change waits: %+v", err)
	}
	r.now = 41
	r.d.Ctl.Tick()
	if err := r.g.Keep(context.Background(), a["id"].(string)); err == nil || err.Code != CodeTooLate {
		t.Errorf("%+v", err)
	}
	if s := r.stored(); s["g1"] != pwHome {
		t.Errorf("%v", s)
	}
}

func TestMasks(t *testing.T) {
	r := newReal(t)
	c := r.must("config_get", "")
	send := func(change func(c map[string]any)) (map[string]any, *Error) {
		var next map[string]any
		_ = json.Unmarshal([]byte(js(c["config"])), &next)
		change(next)
		a, err := r.call("apply", js(map[string]any{"config": next, "baseRev": c["rev"]}))
		if strings.Contains(string(r.f.Files["/etc/segap/config.json"]), bullet) {
			t.Fatal("a mask was saved")
		}
		return a, err
	}
	// A network under a new id has no stored password.
	if _, err := send(func(c map[string]any) { group(c, 1)["id"] = "g9" }); err == nil || err.Code != CodeInvalid || !strings.Contains(err.Message, "Guests") {
		t.Errorf("new id: %+v", err)
	}
	if _, err := send(func(c map[string]any) { group(c, 1)["password"] = Mask + "x" }); err == nil || err.Code != CodeInvalid {
		t.Errorf("typed behind the mask: %+v", err)
	}
	if _, err := send(func(c map[string]any) { group(c, 1)["password"] = "•••••" }); err == nil || err.Code != CodeInvalid {
		t.Errorf("a part of the mask: %+v", err)
	}
	if _, err := send(func(c map[string]any) { group(c, 1)["name"] = Mask }); err == nil || err.Code != CodeInvalid {
		t.Errorf("a mask as a name: %+v", err)
	}
	if _, err := send(func(c map[string]any) { c["blockedMacs"] = []string{Mask} }); err == nil {
		t.Error("a mask in a list")
	}
	if s := r.stored(); s["g1"] != pwHome || s["g2"] != pwGuest {
		t.Fatalf("%v", s)
	}
	// Two networks swapped, one with a new password: each keeps its own.
	a, err := send(func(c map[string]any) {
		l := groups(c)
		l[0], l[1] = l[1], l[0]
		group(c, 1)["password"] = "a-new-password"
	})
	if err != nil || a["ok"] != true {
		t.Fatalf("%v %+v", a, err)
	}
	if s := r.stored(); s["g1"] != "a-new-password" || s["g2"] != pwGuest {
		t.Errorf("%v", s)
	}
}

func TestLinkAndBoardMasks(t *testing.T) {
	var got []string
	g := New(Options{Handle: func(m string, p json.RawMessage) (any, error) {
		switch m {
		case "config_get":
			return json.RawMessage(`{"config":{"groups":[],"usbLinks":[{"id":"u1","serial":"020000000001","pairKey":"stored-pair-key"}]},"rev":"1"}`), nil
		case "board_get":
			return json.RawMessage(`{"data":{"halow":{"pass":"halow-pass-1","ssid":"field"},"wifi":{"ap_pass":"","sta_pass":"uplink-pass"},"lora":{"link":{"key":"lora-key-1"}},"sys":{"admin_pass":"","hostname":"base"}},"user":"admin","pendingPassword":false}`), nil
		}
		got = append(got, m+" "+string(p))
		return map[string]bool{"ok": true}, nil
	}})
	call := func(m, p string) (string, *Error) {
		got = nil
		res, err := g.Call(context.Background(), m, json.RawMessage(p))
		return string(res), err
	}
	// The same for a key that segapd doesn't know, in a link.
	if _, err := call("usb_link_save", `{"link":{"id":"u1","serial":"020000000001","pairKey":"`+Mask+`"},"reachFrom":[]}`); err != nil || !strings.Contains(js(got), "stored-pair-key") {
		t.Errorf("%v %+v", got, err)
	}
	if _, err := call("usb_link_save", `{"link":{"id":"u2","pairKey":"`+Mask+`"}}`); err == nil || got != nil {
		t.Errorf("another link's: %v %v", got, err)
	}
	if _, err := call("usb_link_save", `{"link":{"id":"u1","pearKey":"x"}}`); err == nil || err.Message != "usb_link_save: link.pearKey is unknown" {
		t.Errorf("%v", err)
	}
	// A board's answer has its passwords masked, and nothing else.
	res, err := call("board_get", `{"id":"u1","what":"config"}`)
	if err != nil || strings.Contains(res, "halow-pass") || strings.Contains(res, "uplink-pass") || strings.Contains(res, "lora-key") ||
		!strings.Contains(res, `"ap_pass":""`) || !strings.Contains(res, `"hostname":"base"`) || !strings.Contains(res, `"user":"admin"`) {
		t.Errorf("%s %v", res, err)
	}
	// A mask isn't sent to a board at all: what isn't sent stays.
	if _, err := call("board_set", `{"id":"u1","changes":{"halow":{"pass":"`+Mask+`","ssid":"new"},"wifi":{"ap_pass":"typed-pass"}}}`); err != nil ||
		len(got) != 1 || got[0] != `board_set {"changes":{"halow":{"ssid":"new"},"wifi":{"ap_pass":"typed-pass"}},"id":"u1"}` {
		t.Errorf("%v %+v", got, err)
	}
	if res, err := call("board_set", `{"id":"u1","changes":{"halow":{"pass":"`+Mask+`"}}}`); err != nil || got != nil || res != `{"ok":true}` {
		t.Errorf("only a mask: %v %s %v", got, res, err)
	}
	for _, p := range []string{`{"id":"u1","changes":{"wifi":{"ap_pass":"` + Mask + `"}}}`, `{"id":"u1","changes":{"sys":{"admin_pass":"` + Mask + `","hostname":"x"}}}`,
		`{"id":"u1","changes":{"halow":{"pass":"` + Mask + ` "}}}`, `{"id":"u1","changes":{"halow":{"ssid":"` + Mask + `"}}}`} {
		if _, err := call("board_set", p); err == nil || err.Code != CodeInvalid || got != nil {
			t.Errorf("%s: %v %v", p, got, err)
		}
	}
	for m, p := range map[string]string{
		"board_login":          `{"id":"u1","user":"admin","pass":"` + Mask + `"}`,
		"board_password_reset": `{"serial":"020000000001","password":"` + Mask + `"}`,
		"ts_auth_key":          `{"id":"g1","key":"` + Mask + `"}`,
	} {
		if _, err := call(m, p); err == nil || got != nil {
			t.Errorf("%s with a mask went through", m)
		}
	}
}

// daemonMethods are the method names in the daemon's code.
func daemonMethods(t *testing.T) map[string]bool {
	out := map[string]bool{}
	for _, f := range []string{"../../daemon/daemon.go", "../api/api.go"} {
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, l := range regexp.MustCompile(`(?m)^\t+case ("[a-z_", \n\t]+"):`).FindAllStringSubmatch(string(src), -1) {
			for _, m := range regexp.MustCompile(`"([a-z_]+)"`).FindAllStringSubmatch(l[1], -1) {
				out[m[1]] = true
			}
		}
	}
	return out
}

func TestMethodList(t *testing.T) {
	never := []string{"ping", "confirm", "teardown", "port_hotplug", "usb_console", "usb_hotplug", "usb_dhcp_event", "upgrade"}
	all := daemonMethods(t)
	if len(all) < 45 {
		t.Fatalf("only %d methods found: %v", len(all), all)
	}
	for m := range all {
		if _, ok := methods[m]; ok == contains(never, m) {
			t.Errorf("%s: allowed is %v", m, ok)
		}
	}
	for m := range methods {
		if !all[m] && !strings.HasPrefix(m, "usb_port_") {
			t.Errorf("%s isn't in the daemon's code", m)
		}
	}
	called := false
	g := New(Options{Handle: func(string, json.RawMessage) (any, error) { called = true; return nil, nil }})
	for _, m := range append(never, "", "config-get", "usb-console", "STATUS", "status ", "secret_get2", "../status", "upgrade_release_base") {
		if _, err := g.Call(context.Background(), m, nil); err == nil || err.Code != CodeNotAllowed || called {
			t.Errorf("%q: %v", m, err)
		}
	}
	// A segapd without the USB port's methods: the page hears so by a code. The settings are all that the page sends.
	const port = `{"config":{"role":"lan","lan":{"ip":"","offerGateway":true,"internet":false,"homeNetwork":true,"homeRoute":true,"canReach":["g1"]},` +
		`"wan":{"dhcp":true,"ip":"","prefix":24,"gateway":"","dns1":"","dns2":"","prefer":"last"},"manage":true,"hostMaySwitch":true}}`
	g = New(Options{Handle: func(m string, _ json.RawMessage) (any, error) { return nil, fmt.Errorf("unknown method %q", m) }})
	for m, p := range map[string]string{"usb_port_get": "", "usb_port_keep": "", "usb_port_revert": "", "usb_port_set": port} {
		if _, err := g.Call(context.Background(), m, json.RawMessage(p)); err == nil || err.Code != CodeUnknown {
			t.Errorf("%s: %+v", m, err)
		}
	}
}

func TestArguments(t *testing.T) {
	r := newReal(t)
	before := string(r.f.Files["/etc/segap/config.json"])
	seen := ""
	g := New(Options{Handle: func(m string, p json.RawMessage) (any, error) {
		if m == "config_get" {
			return r.d.Handle(daemon.Request{Method: m, Params: p})
		}
		seen = m
		return nil, errors.New("must not come here")
	}})
	for _, x := range []struct{ method, params, want string }{
		{"status", `{"x":1}`, "x is unknown"},
		{"status", `[]`, "must be a JSON object"},
		{"status", `{} {}`, "not valid"},
		{"status", `{"a":`, "not valid"},
		{"logs", `{"lines":"5"}`, "whole number"},
		{"logs", `{"lines":5.5}`, "whole number"},
		{"logs", `{"lines":-1}`, "must be 1 to 1000"},
		{"logs", `{"lines":null}`, "null"},
		{"logs", `{"Lines":5}`, "Lines is unknown"},
		{"logs", `{"lines":5,"lines":6}`, "twice"},
		{"watch", `{"on":1}`, "true or false"},
		{"watch", `{"on":false,"seconds":-1}`, "0 to 600"},
		{"board_get", `{"id":"u1"}`, "what is missing"},
		{"board_get", `{"id":"u1","what":"flash"}`, "one of"},
		{"board_get", `{"id":["u1"],"what":"config"}`, "text"},
		{"ts_login", `{}`, "id is missing"},
		{"ts_login", `{"id":""}`, "id is missing"},
		{"ts_login", `{"id":"g1","key":"x"}`, "key is unknown"},
		{"upgrade_release", `{"version":"1.7.0-1","base":"https://example.com"}`, "base is unknown"},
		{"upgrade_release", `{"version":"1.7.0-1","Base":"https://example.com"}`, "Base is unknown"},
		{"usb_enable_networking", `{"serial":"020000000001","mode":"both"}`, "one of"},
		{"board_set", `{"id":"u1","changes":{"sys":{"hostname":5}}}`, "object of texts"},
		{"board_set", `{"id":"u1","changes":{"sys":"x"}}`, "object of texts"},
		{"board_set", `{"id":"u1","changes":{},"raw":"x"}`, "raw is unknown"},
		{"usb_port_set", `{"config":{"role":"lan","lan":{"command":"x"}}}`, "config.lan.command is unknown"},
		{"validate", `{}`, "config is missing"},
		{"validate", `{"config":[]}`, "object"},
		{"validate", `{"config":{},"platform":{"country":"US","radios":{"2g":1}}}`, "platform.radios"},
		{"validate", `{"config":{},"platform":{"county":"US"}}`, "platform.county is unknown"},
		{"validate", `{"config":{"chanel":6}}`, "config.chanel is unknown"},
		{"validate", `{"config":{"channel":"6"}}`, "config.channel must be a whole number"},
		{"validate", `{"config":{"groups":{}}}`, "list"},
		{"validate", `{"config":{"groups":["x"]}}`, "groups[0]"},
		{"validate", `{"config":{"groups":[{"id":"g1","Password":"x"}]}}`, "config.groups[0].Password is unknown"},
		{"validate", `{"config":{"groups":[{"id":"g1","password":{"a":1}}]}}`, "config.groups[0].password must be text"},
		{"validate", `{"config":{"groups":[{"id":"g1","canReach":[1]}]}}`, "list of texts"},
		{"validate", `{"config":{"groups":[{"id":"g1","internet":"no"}]}}`, "true or false"},
		{"validate", `{"config":{"groups":[{"id":"g1","fromSet":"s1"},{"id":"g3","fromSets":"s1"}]}}`, "groups[1].fromSets is unknown"},
		{"validate", `{"config":{"location":{"lat":"x","lon":1}}}`, "number"},
		{"apply", `{"config":{}}`, "baseRev is missing"},
		{"apply", `{"config":{},"baseRev":"x","token":"y"}`, "changed"},
		{"apply", `{"config":{},"baseRev":"REV","rollbackS":0}`, "must be 20 to 600"},
		{"apply", `{"config":{},"baseRev":"REV","rollbackS":true}`, "whole number"},
		{"validate", `{"config":` + strings.Repeat(`{"acl":`, 40) + `1` + strings.Repeat(`}`, 41), "deeply"},
	} {
		p := strings.Replace(x.params, "REV", r.d.Ctl.ConfigRev(), 1)
		_, err := g.Call(context.Background(), x.method, json.RawMessage(p))
		if err == nil || !strings.Contains(err.Message, x.want) || (err.Code != CodeInvalid && err.Code != CodeConflict) {
			t.Errorf("%s %s: %+v", x.method, x.params, err)
		}
		if seen != "" {
			t.Fatalf("%s %s reached the daemon", x.method, x.params)
		}
	}
	// Keys that segapd doesn't know may come back where the stored settings have them (fromSet).
	if v := r.must("validate", `{"config":`+conf+`}`); v["ok"] != true {
		t.Errorf("%v", v)
	}
	if string(r.f.Files["/etc/segap/config.json"]) != before {
		t.Error("the settings changed")
	}
}

// TestEveryRecordedConfig: the settings of all recorded cases go to the page and come back as they were, so no key that
// segapd reads is missing in the list.
func TestEveryRecordedConfig(t *testing.T) {
	n := 0
	for _, dir := range []string{"golden", "golden-linux"} {
		files, err := filepath.Glob(filepath.Join("..", "..", "..", "testdata", dir, "*", "config.json"))
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range files {
			data, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			var want any
			if json.Unmarshal(data, &want) != nil || strings.Contains(f, "invalid-router-fields") { // that one has wrong types
				continue
			}
			n++
			var sent struct{ Config any }
			g := New(Options{Handle: func(m string, p json.RawMessage) (any, error) {
				if m == "config_get" {
					return map[string]any{"config": json.RawMessage(data), "rev": "1"}, nil
				}
				return nil, json.Unmarshal(p, &sent)
			}})
			res, gerr := g.Call(context.Background(), "config_get", nil)
			if gerr != nil {
				t.Errorf("%s: %v", f, gerr)
				continue
			}
			var got struct{ Config json.RawMessage }
			if err := json.Unmarshal(res, &got); err != nil {
				t.Fatal(err)
			}
			_, gerr = g.Call(context.Background(), "validate", json.RawMessage(`{"config":`+string(got.Config)+`}`))
			if gerr != nil || !reflect.DeepEqual(sent.Config, want) {
				t.Errorf("%s: %v", f, gerr)
			}
		}
	}
	if n < 40 {
		t.Errorf("only %d cases", n)
	}
}

func TestSecretGet(t *testing.T) {
	r := newReal(t)
	if s := r.must("secret_get", `{"kind":"network","id":"g2"}`); len(s) != 1 || s["secret"] != pwGuest {
		t.Errorf("%v", s)
	}
	for _, p := range []string{`{"kind":"board","id":"g1"}`, `{"id":"g1"}`, `{"kind":"network","id":"g7"}`, `{"kind":"network"}`} {
		if s, err := r.call("secret_get", p); err == nil || hasSecret(js(err)) {
			t.Errorf("%s: %v", p, s)
		}
	}
}

// TestLongCall: slow changes leave room for the status, and one that doesn't get a place says so.
func TestLongCall(t *testing.T) {
	hold, begun := make(chan struct{}), make(chan string, 10)
	var mu sync.Mutex
	most, now := 0, 0
	g := New(Options{Handle: func(m string, p json.RawMessage) (any, error) {
		mu.Lock()
		if now++; now > most {
			most = now
		}
		mu.Unlock()
		defer func() { mu.Lock(); now--; mu.Unlock() }()
		if m == "board_reboot" || m == "board_get" {
			begun <- m
			<-hold
		}
		return map[string]bool{"ok": true}, nil
	}})
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = g.Call(context.Background(), "board_reboot", json.RawMessage(`{"id":"u1"}`))
		}()
	}
	<-begun
	<-begun
	start := time.Now()
	if _, err := g.Call(context.Background(), "status", nil); err != nil || time.Since(start) > 2*time.Second {
		t.Fatalf("the status waited: %v", err)
	}
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = g.Call(context.Background(), "board_get", json.RawMessage(`{"id":"u1","what":"status"}`))
		}()
	}
	<-begun
	<-begun
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if _, err := g.Call(ctx, "status", nil); err == nil || err.Code != CodeBusy {
		t.Errorf("a fifth call: %v", err)
	}
	close(hold)
	wg.Wait()
	if most > MaxCalls+1 { // and the look at the passwords
		t.Errorf("%d calls at once", most)
	}
	if _, err := g.Call(context.Background(), "status", nil); err != nil {
		t.Errorf("a place was lost: %v", err)
	}
}

// TestApplyHoldsConfig: while an apply holds the config, the log is still there.
func TestApplyHoldsConfig(t *testing.T) {
	hold := make(chan struct{})
	defer close(hold)
	g := New(Options{Handle: func(m string, p json.RawMessage) (any, error) {
		if m == "config_get" {
			<-hold
		}
		return map[string]any{"lines": []string{"x"}}, nil
	}})
	start := time.Now()
	for i := 0; i < 3; i++ {
		if _, err := g.Call(context.Background(), "logs", nil); err != nil {
			t.Fatal(err)
		}
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Errorf("%v", d)
	}
}

func TestAnswerSize(t *testing.T) {
	size := MaxAnswer - 100
	g := New(Options{Handle: func(m string, p json.RawMessage) (any, error) {
		return map[string]string{"x": strings.Repeat("a", size)}, nil
	}})
	if res, err := g.Call(context.Background(), "status", nil); err != nil || len(res) < size {
		t.Errorf("%d %v", len(res), err)
	}
	size = MaxAnswer
	if _, err := g.Call(context.Background(), "status", nil); err == nil || err.Code != CodeTooLarge {
		t.Errorf("%v", err)
	}
}

func TestErrorCodes(t *testing.T) {
	var next error
	g := New(Options{Handle: func(m string, p json.RawMessage) (any, error) { return nil, next }})
	for _, x := range []struct {
		err  error
		code string
	}{
		{&apply.RemoteError{Code: "busy", Message: "x"}, "busy"},
		{&apply.RemoteError{Code: "The board said no", Message: "x"}, "failed"},
		{&apply.RemoteError{Message: "x"}, "failed"},
		{fmt.Errorf("around: %w", &apply.RemoteError{Code: "invalid", Message: "x", Details: []string{"a"}}), "invalid"},
		{errors.New("anything"), "failed"},
	} {
		next = x.err
		if _, err := g.Call(context.Background(), "start", nil); err == nil || err.Code != x.code {
			t.Errorf("%v: %+v", x.err, err)
		}
	}
}
