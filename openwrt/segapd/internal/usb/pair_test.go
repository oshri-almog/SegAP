package usb

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

// usb.pair over a scripted console.

const pairSerial = "0E5EA1000042"

type scriptedConsole struct {
	answers map[string]string // by the line's first word(s); "config set" etc.
	lines   []string
	fail    error
}

func (c *scriptedConsole) talk(line string, _ bool) (Reply, error) {
	c.lines = append(c.lines, line)
	if c.fail != nil {
		return Reply{}, c.fail
	}
	for _, k := range []string{"config set", "mgmt pair", "status", "config"} {
		if strings.HasPrefix(line, k) {
			return ParseReply(c.answers[k]), nil
		}
	}
	return ParseReply("ERR unknown command"), nil
}

func statusLine(mgmt bool, wifi string) string {
	caps := `"usb_modes":["off","lan","wan"]`
	if wifi != "" {
		caps += `,"wifi":` + wifi
	}
	if mgmt {
		caps += `,"mgmt":{"api":1,"sign":true,"enc":true,"mask":true}`
	}
	return `I (123) log line` + "\n" + `{"sys":{"fw":"1.9.0","board":"rc32","hostname":"station-3","caps":{` + caps + `}},"usb":{"mode":"lan"}}`
}

func pairAnswer(fm string) string {
	return `{"ok":true,"pub":"` + strings.Repeat("0f", 32) + `","kid":"1cef34fc577dad9f","fm":"` + fm + `","proof":"` + strings.Repeat("f9", 32) + `"}`
}

func on() *bool { b := true; return &b }

func TestPairOnOlderFirmware(t *testing.T) {
	c := &scriptedConsole{answers: map[string]string{
		"status":     statusLine(false, "true"),
		"config":     `{"sys":{"admin_user":"root","admin_pass":""},"wifi":{"mode":"ap"}}`,
		"config set": "ERR unknown command\nOK saved, rebooting",
	}}
	logins := &Logins{}
	out, err := RunPair(c.talk, pairSerial, PairPlan{ServerPub: strings.Repeat("7b", 32), SetAdmin: true, SetAP: true, AutoUpdate: on()}, logins)
	if err != nil {
		t.Fatal(err)
	}
	// 1.8.x: no `mgmt pair` (the server learns why), the settings in one "config set".
	if out.Mgmt || out.Pair != nil || out.PairSkipped == nil || *out.PairSkipped != "unsupported" || out.Fw != "1.9.0" || out.Board != "rc32" {
		t.Fatalf("%+v", out)
	}
	for _, l := range c.lines {
		if strings.HasPrefix(l, "mgmt") {
			t.Fatal("paired an unsupported board")
		}
	}
	set := c.lines[len(c.lines)-1]
	var sent struct {
		Sys struct {
			AutoUpdate *bool  `json:"auto_update"`
			AdminPass  string `json:"admin_pass"`
		} `json:"sys"`
		Wifi struct {
			APPass string `json:"ap_pass"`
		} `json:"wifi"`
	}
	if !strings.HasPrefix(set, "config set ") || json.Unmarshal([]byte(strings.TrimPrefix(set, "config set ")), &sent) != nil {
		t.Fatal(set)
	}
	if sent.Sys.AutoUpdate == nil || !*sent.Sys.AutoUpdate || len(sent.Sys.AdminPass) != PasswordLen || len(sent.Wifi.APPass) != PasswordLen ||
		sent.Sys.AdminPass == sent.Wifi.APPass {
		t.Fatalf("%+v", sent)
	}
	if !out.Config.Applied || !out.Config.Reboot || strings.Join(out.Config.Keys, ",") != "sys.auto_update,sys.admin_pass,wifi.ap_pass" ||
		out.Login == nil || *out.Login != (PairLogin{User: "root", Pass: sent.Sys.AdminPass}) || out.APPass == nil || *out.APPass != sent.Wifi.APPass {
		t.Fatalf("%+v", out)
	}
	// The new admin login is the board's saved login now.
	if l := logins.Get(pairSerial); l.User != "root" || l.Pass != sent.Sys.AdminPass || l.PendingPass != "" {
		t.Fatalf("%+v", l)
	}
	// Without a server key: no pairing either, and the reason says so.
	c.lines = nil
	out, err = RunPair(c.talk, pairSerial, PairPlan{SetAdmin: true, AdminPass: "chosen-pass"}, &Logins{})
	if err != nil || *out.PairSkipped != "no_server_pub" || strings.Join(out.Config.Keys, ",") != "sys.admin_pass" || out.Login.Pass != "chosen-pass" ||
		out.APPass != nil {
		t.Fatalf("%+v %v", out, err)
	}
}

func TestPairOn19(t *testing.T) {
	pub := strings.Repeat("7b", 32)
	c := &scriptedConsole{answers: map[string]string{
		"status":     statusLine(true, "false"), // a XIAO: no Wi-Fi radio
		"config":     `{"sys":{"admin_user":"admin"}}`,
		"mgmt pair":  "I (5) mgmt: paired\n" + pairAnswer(pairSerial),
		"config set": "OK saved, rebooting",
	}}
	out, err := RunPair(c.talk, pairSerial, PairPlan{ServerPub: pub, SetAdmin: true, SetAP: true, AutoUpdate: on()}, &Logins{})
	if err != nil {
		t.Fatal(err)
	}
	// Paired first (before the restart), the answer unchanged.
	if c.lines[2] != "mgmt pair "+pub || string(out.Pair) != pairAnswer(pairSerial) || !out.Mgmt || out.PairSkipped != nil {
		t.Fatalf("%v %+v", c.lines, out)
	}
	if out.APSkipped == nil || *out.APSkipped != "no_wifi" || out.APPass != nil || strings.Contains(c.lines[3], "ap_pass") {
		t.Fatalf("%+v %s", out, c.lines[3])
	}
	// The result as the server reads it.
	data, _ := json.Marshal(out)
	var back map[string]any
	_ = json.Unmarshal(data, &back)
	if back["pair"].(map[string]any)["kid"] != "1cef34fc577dad9f" || back["apPass"] != nil || back["config"].(map[string]any)["error"] != nil {
		t.Fatalf("%s", data)
	}
}

func TestPairRefusals(t *testing.T) {
	pub := strings.Repeat("7b", 32)
	base := map[string]string{"status": statusLine(true, "true"), "config": `{"sys":{"admin_user":"admin"}}`, "config set": "OK saved, rebooting"}
	run := func(answers map[string]string) (*PairOutcome, *scriptedConsole, error) {
		c := &scriptedConsole{answers: map[string]string{}}
		for k, v := range base {
			c.answers[k] = v
		}
		for k, v := range answers {
			c.answers[k] = v
		}
		out, err := RunPair(c.talk, pairSerial, PairPlan{ServerPub: pub, SetAdmin: true, SetAP: true, AutoUpdate: on()}, &Logins{})
		return out, c, err
	}
	code := func(err error) string {
		var pe *PairError
		if errors.As(err, &pe) {
			return pe.Code
		}
		return ""
	}
	// The board refuses to pair (or answers for another unit, or without a proof): nothing is changed.
	for _, ans := range []string{"ERR unknown command\nERR mgmt: pairing is not allowed now", `{"ok":false,"error":"not now"}`, pairAnswer("2884859DDD60"),
		`{"ok":true,"pub":"` + strings.Repeat("0f", 32) + `","kid":"1cef34fc577dad9f","fm":"` + pairSerial + `"}`} {
		out, c, err := run(map[string]string{"mgmt pair": ans})
		if code(err) != "failed" || out != nil || strings.HasPrefix(c.lines[len(c.lines)-1], "config set") {
			t.Errorf("%s: %v %v", ans, err, c.lines)
		}
	}
	// No answer at all: unavailable.
	if _, _, err := run(map[string]string{"mgmt pair": "I (1) unrelated log line"}); code(err) != "unavailable" {
		t.Fatal(err)
	}
	// Not a HaLowRouter board, or in safe mode.
	if _, _, err := run(map[string]string{"status": `{"other":"esp32"}`}); code(err) != "unavailable" {
		t.Fatal(err)
	}
	if _, _, err := run(map[string]string{"status": `{"sys":{"fw":"1.9.0","caps":{}},"usb":{"mode":"lan","paused":"safe_mode"}}`}); code(err) != "unavailable" {
		t.Fatal(err)
	}
	// Paired, then the board refuses the settings: the pairing still goes back (with the error), no login kept.
	logins := &Logins{}
	c := &scriptedConsole{answers: map[string]string{"status": base["status"], "config": base["config"], "mgmt pair": pairAnswer(pairSerial),
		"config set": "ERR unknown command\nERR wifi.ap_pass: too long"}}
	out, err := RunPair(c.talk, pairSerial, PairPlan{ServerPub: pub, SetAdmin: true, SetAP: true}, logins)
	if err != nil || out.Pair == nil || out.Config.Applied || out.Config.Error == nil || !strings.Contains(*out.Config.Error, "too long") || out.Login != nil {
		t.Fatalf("%+v %v", out, err)
	}
	if l := logins.Get(pairSerial); l.Pass != DefaultLogin || l.PendingPass != "" {
		t.Fatalf("%+v", l)
	}
	// Not paired and refused: an error.
	c.answers["status"] = statusLine(false, "true")
	if _, err := RunPair(c.talk, pairSerial, PairPlan{SetAdmin: true}, &Logins{}); code(err) != "failed" {
		t.Fatal(err)
	}
	// No answer to the settings: the new password stays pending (the board may have taken it).
	c.answers["config set"] = "I (9) something else"
	logins = &Logins{}
	if _, err := RunPair(c.talk, pairSerial, PairPlan{SetAdmin: true, AdminPass: "maybe-set"}, logins); code(err) != "failed" {
		t.Fatal(err)
	}
	if l := logins.Get(pairSerial); l.PendingPass != "maybe-set" {
		t.Fatalf("%+v", l)
	}
	// Nothing to change and nothing to pair: no "config set" at all.
	c2 := &scriptedConsole{answers: base}
	out, err = RunPair(c2.talk, pairSerial, PairPlan{}, &Logins{})
	if err != nil || out.Config.Applied || len(out.Config.Keys) != 0 || len(c2.lines) != 2 {
		t.Fatalf("%+v %v %v", out, err, c2.lines)
	}
}

func TestRandomPasswords(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 50; i++ {
		p := RandomPassword(PasswordLen)
		if len(p) != PasswordLen || AdminPassProblem(p) != "" || APPassProblem(p) != "" || strings.ContainsAny(p, "0O1lI") || seen[p] {
			t.Fatal(p)
		}
		seen[p] = true
	}
	if APPassProblem("short") == "" || APPassProblem("tab\there!") == "" || APPassProblem("long-enough") != "" {
		t.Fatal("ap rule")
	}
	if !ServerPubOK(strings.Repeat("ab", 32)) || ServerPubOK(strings.Repeat("AB", 32)) || ServerPubOK("ab") {
		t.Fatal("pub rule")
	}
}

func TestManagerPairOnARealBoardsConsole(t *testing.T) {
	r := newRig(t)
	r.boardConsole() // rc32-0f1e, fw 1.8.1
	r.board("1-1", serialA, ProductNet, "eth1", 7)
	c := r.cfg(cfgWith(rc32Link("u1", serialA, ""), ""))
	r.pass(c)
	yes := true
	out, err := r.m.Pair(serialA, PairPlan{ServerPub: strings.Repeat("7b", 32), SetAdmin: true, SetAP: true, AutoUpdate: &yes})
	if err != nil {
		t.Fatal(err)
	}
	// 1.8.1: no pairing, one "config set" (after the board's status and config).
	if out.Mgmt || out.Pair != nil || *out.PairSkipped != "unsupported" || !out.Config.Applied || !out.Config.Reboot || out.Login == nil {
		t.Fatalf("%+v", out)
	}
	if len(r.con.lines) != 3 || r.con.lines[0] != "status" || r.con.lines[1] != "config" || !strings.HasPrefix(r.con.lines[2], "config set ") {
		t.Fatalf("%v", r.con.lines)
	}
	if l := r.m.Logins.Get(serialA); l.Pass != out.Login.Pass || l.PendingPass != "" {
		t.Fatalf("%+v", l)
	}
	// Tracked as the link's operation until the board is back from its restart: a second one is busy.
	r.m.mu.Lock()
	o := r.m.ops["u1"]
	r.m.mu.Unlock()
	if o == nil || !o.Busy || o.Confirmed.IsZero() {
		t.Fatalf("%+v", o)
	}
	var pe *PairError
	if _, err := r.m.Pair(serialA, PairPlan{SetAdmin: true}); !errors.As(err, &pe) || pe.Code != "busy" {
		t.Fatal(err)
	}
	if _, err := r.m.Pair("AABBCCDDEEFF", PairPlan{}); !errors.As(err, &pe) || pe.Code != "unavailable" {
		t.Fatal(err)
	}
	if _, err := r.m.Pair("nope", PairPlan{}); !errors.As(err, &pe) || pe.Code != "invalid" {
		t.Fatal(err)
	}
	// Nothing to change on another board: done at once, nothing tracked.
	r.board("1-2", serialB, ProductNet, "eth2", 8)
	r.pass(c)
	r.con.lines = nil
	if out, err := r.m.Pair(serialB, PairPlan{}); err != nil || out.Config.Applied {
		t.Fatal(out, err)
	}
	r.m.mu.Lock()
	defer r.m.mu.Unlock()
	if r.m.ops[serialB] != nil {
		t.Fatal("tracked an operation that changed nothing")
	}
}
