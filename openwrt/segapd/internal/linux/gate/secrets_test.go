package gate

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/api"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/remoteup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/upgrade"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// plant fills every field of v: texts with text, raw JSON with raw.
func plant(v reflect.Value, text string, raw json.RawMessage, depth int) int {
	n := 0
	if depth > 12 {
		return 0
	}
	if v.Type() == reflect.TypeOf(json.RawMessage{}) {
		v.SetBytes(append([]byte{}, raw...))
		return 1
	}
	switch v.Kind() {
	case reflect.String:
		v.SetString(text)
		return 1
	case reflect.Bool:
		v.SetBool(true)
	case reflect.Int, reflect.Int64, reflect.Int32:
		v.SetInt(7)
	case reflect.Float64:
		v.SetFloat(1.5)
	case reflect.Pointer:
		v.Set(reflect.New(v.Type().Elem()))
		return plant(v.Elem(), text, raw, depth+1)
	case reflect.Slice:
		v.Set(reflect.MakeSlice(v.Type(), 2, 2))
		for i := 0; i < 2; i++ {
			n += plant(v.Index(i), text, raw, depth+1)
		}
	case reflect.Map:
		v.Set(reflect.MakeMap(v.Type()))
		k, e := reflect.New(v.Type().Key()).Elem(), reflect.New(v.Type().Elem()).Elem()
		if k.Kind() == reflect.String {
			k.SetString("g1")
		}
		n = plant(e, text, raw, depth+1)
		v.SetMapIndex(k, e)
	case reflect.Struct:
		for i := 0; i < v.NumField(); i++ {
			if v.Field(i).CanSet() {
				n += plant(v.Field(i), text, raw, depth+1)
			}
		}
	}
	return n
}

// answers are the types each method answers with (daemon.go).
var answers = map[string]any{
	"status": &status.Status{}, "logs": &map[string][]string{}, "logs_before": &map[string][]string{}, "usb_status": &usb.Status{}, "board_get": &usb.BoardGetResult{},
	"watch": &map[string]any{}, "ts_info": &ts.Info{}, "ts_exit_nodes": &map[string][]ts.ExitNode{}, "mgmt_status": &mgmt.StatusView{},
	"upgrade_status": &upgrade.Status{}, "upgrade_releases": &[]remoteup.Release{}, "net_info": &api.NetInfo{}, "platform_get": &api.PlatformInfo{},
	"validate": &apply.ValidateResult{}, "apply": &apply.ApplyResult{}, "usb_link_save": &apply.LinkSaveResult{}, "usb_link_delete": &apply.LinkSaveResult{},
	"mgmt_enroll": &mgmt.EnrollResult{}, "ts_gc": &map[string][]string{}, "upgrade_release": &remoteup.Fetch{}, "config_get": &apply.ConfigGetResult{},
}

// params are right arguments for the methods that need some.
var params = map[string]string{
	"board_get": `{"id":"u1","what":"status"}`, "ts_exit_nodes": `{"id":"g1"}`, "secret_get": `{"kind":"network","id":"g1"}`,
	"validate": `{"config":` + conf + `}`, "apply": `{"config":` + conf + `,"baseRev":"r1"}`, "usb_link_save": `{"link":{"id":"u1"}}`,
	"usb_link_delete": `{"id":"u1"}`, "usb_direction": `{"id":"u1","mode":"RC32_ROUTER"}`, "usb_enable_networking": `{"serial":"020000000001"}`,
	"usb_move_subnet": `{"id":"u1"}`, "board_set": `{"id":"u1","changes":{"sys":{"admin_pass":"board-pass-77"}}}`, "board_reboot": `{"id":"u1"}`,
	"board_fw": `{"id":"u1"}`, "board_login": `{"id":"u1","user":"admin","pass":"board-pass-77"}`, "board_password_reset": `{"serial":"020000000001","password":"board-pass-77"}`,
	"ts_login": `{"id":"g1"}`, "ts_logout": `{"id":"g1"}`, "ts_restart": `{"id":"g1"}`, "ts_auth_key": `{"id":"g1","key":"tskey-auth-kAbCdEf-0123456789"}`,
	"upgrade_release": `{"version":"1.7.0-1"}`, "usb_port_set": `{"config":{"role":"off"}}`, "mgmt_enroll": `{"link":"segap://mgmt/enroll?u=https://x.example&c=K7Q2-M9XD-4H"}`,
}

// Every secret in every field of every answer and every error: none may come out.
func TestPlantedSecrets(t *testing.T) {
	const link = "https://login.tailscale.com/a/0123456789abcdef"
	jsonPw := string(encode(pwGuest))
	secrets := []string{pwHome, pwGuest, jsonPw[1 : len(jsonPw)-1], "tskey-auth-kAbCdEf-0123456789", "board-pass-77", "unseen-pass-9", "unseen-psk-9", "unseen-basic-9", "c0nfirm-t0ken-0123456789"}
	text := "failed: " + pwHome + " / " + pwGuest + " / wpa_passphrase=unseen-pass-9 / {\"sta_pass\":\"unseen-psk-9\"} / Authorization: Basic unseen-basic-9 / " +
		"--authkey=tskey-auth-kAbCdEf-0123456789 / " + link + " / config set " + js(map[string]string{"admin_pass": pwGuest})
	raw := json.RawMessage(js(map[string]any{"halow": map[string]any{"pass": "unseen-pass-9", "ssid": text}, "wifi": map[string]string{"ap_pass": "unseen-psk-9", "sta_pass": pwHome},
		"sys": map[string]any{"admin_pass": 12345678, "hostname": "base"}, "lora": map[string]any{"link": map[string]string{"key": "unseen-psk-9"}}, "error": text, "list": []string{text}}))
	mode := ""
	g := New(Options{Handle: func(m string, p json.RawMessage) (any, error) {
		if m == "config_get" {
			return json.RawMessage(`{"config":` + conf + `,"rev":"r1"}`), nil
		}
		switch mode {
		case "plain":
			return nil, errors.New(text)
		case "details":
			return nil, &apply.RemoteError{Code: "failed", Message: text, Details: map[string]any{"why": text, "list": []string{text}, "config": json.RawMessage(conf), "raw": raw}}
		}
		v, ok := answers[m]
		if !ok {
			return map[string]bool{"ok": true}, nil
		}
		x := reflect.New(reflect.TypeOf(v).Elem())
		if n := plant(x.Elem(), text, raw, 0); n == 0 && m != "watch" {
			t.Errorf("%s: nothing planted", m)
		}
		if a, ok := x.Interface().(*apply.ApplyResult); ok {
			a.Token = "c0nfirm-t0ken-0123456789"
		}
		return x.Interface(), nil
	}})
	look := func(what, out string) {
		t.Helper()
		if !utf8.ValidString(out) {
			t.Errorf("%s: broken text", what)
		}
		for _, s := range secrets {
			if strings.Contains(out, s) {
				t.Errorf("%s: %q is in %s", what, s, out)
			}
		}
	}
	for _, mode = range []string{"answer", "plain", "details"} {
		for m := range methods {
			if m == "config_get" || m == "secret_get" && mode == "answer" {
				continue
			}
			res, err := g.Call(context.Background(), m, json.RawMessage(params[m]))
			if (err != nil) != (mode != "answer") {
				t.Errorf("%s %s: %v", m, mode, err)
				continue
			}
			out := string(res)
			if err != nil {
				out = js(err) + err.Message + string(err.Details)
			}
			look(m+" "+mode, out)
			// The link to sign in is for the page's sign-in button, in its own field only.
			if n := strings.Count(out, link); n > 0 && strings.Count(out, `"authUrl":`) < n {
				t.Errorf("%s: a login link outside its field: %s", m, out)
			}
		}
	}
	mode = "answer"
	res, _ := g.Call(context.Background(), "ts_info", nil)
	if !strings.Contains(string(res), link) {
		t.Errorf("no sign-in link: %s", res)
	}
	res, _ = g.Call(context.Background(), "logs", nil)
	if strings.Contains(string(res), link) || !strings.Contains(string(res), "failed: "+Mask) {
		t.Errorf("the log: %s", res)
	}
	g.o.Keep = func(string) error { return errors.New(text) }
	look("keep", js(g.Keep(context.Background(), "ab")))
}

func TestTexts(t *testing.T) {
	var v vault
	v.add("password1", "password12", "it's-a-pass", "sp ace&pass", "short")
	long := strings.Repeat("x", 90)
	for in, want := range map[string]string{
		"password12 and password1":           Mask + " and " + Mask,
		`echo 'it'\''s-a-pass'`:              `echo '` + Mask + `'`,
		"?p=sp+ace%26pass":                   "?p=" + Mask,
		"short stays":                        "short stays",
		"a password: wrong":                  "a password: wrong",
		"Password must be at least 8":        "Password must be at least 8",
		"psk=abc,ssid=x":                     "psk=" + blank + ",ssid=x",
		`password="a b" x`:                   "password=" + blank + " x",
		`{"key":"a\"b","ssid":"x"}`:          `{"key":"` + Mask + `","ssid":"x"}`,
		`sent {\"ap_pass\":\"abc\"}`:         `sent {\"ap_pass\":\"` + Mask + `\"}`,
		"open https://login.tailscale.com/a": "open " + blank,
		"see https://github.com/x/releases":  "see https://github.com/x/releases",
		long + " passwor":                    long + " " + Mask,
		"ends with passwor":                  "ends with passwor",
		long + " passwor...":                 long + " " + Mask + "...",
		long + ` "passwor…": exit status 1`:  long + ` "` + Mask + `…": exit status 1`,
		"wait... " + long + "... done":       "wait... " + long + "... done",
	} {
		if in == "open https://login.tailscale.com/a" {
			in += "/x"
		}
		if got := v.text(in, nil, false); got != want {
			t.Errorf("%q: %q, not %q", in, got, want)
		}
	}
	if got := v.text("pass abcd refused", []string{"abcd"}, false); got != "pass "+Mask+" refused" {
		t.Errorf("the request's own: %q", got)
	}
	for k, want := range map[string]bool{"password": true, "admin_pass": true, "sta_pass": true, "psk": true, "key": true, "authKey": true, "routerKey": true, "token": true,
		"link.key": true, "wifi.sta_pass": true, "psk2": true, "wifi_pwd": true, "pass.count": false, "dns1": false, "2": false, "": false,
		"name": false, "publicKey": false, "pub_key": false, "pub_pass": true, "server_pub": false, "monkey": false, "kid": false, "passive": false, "authUrl": false, "keys": false} {
		if secretKey(k) != want {
			t.Errorf("%s: %v", k, !want)
		}
	}
	for i := 0; i < 3*maxVault; i++ {
		v.add("a-password-" + strings.Repeat("z", i))
	}
	if len(v.list) != maxVault {
		t.Errorf("%d remembered", len(v.list))
	}
}

func FuzzArgs(f *testing.F) {
	f.Add(`{"config":` + conf + `}`)
	f.Add(`{"a":[1,{"b":null}],"a":2}`)
	f.Fuzz(func(t *testing.T, s string) {
		o, err := parseArgs([]byte(s))
		if err != nil {
			return
		}
		_ = methods["apply"].args.check("", o, nil)
		_ = unmask("", o, o)
		if again, err := parseArgs(encode(o)); err != nil || !reflect.DeepEqual(o, again) {
			t.Errorf("%q: %v", s, err)
		}
	})
}
