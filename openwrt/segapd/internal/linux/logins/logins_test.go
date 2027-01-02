package logins

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const key = "privkey:00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"

// good is a login as Tailscale 1.106 writes it, with SegAP's settings.
func good() map[string]string {
	return map[string]string{
		"_machinekey":      key,
		"_current-profile": "profile-0a1b",
		"_profiles": `{"0a1b":{"ID":"0a1b","Name":"lab@example.com","NetworkProfile":{"MagicDNSName":"lab.ts.net"},"Key":"profile-0a1b",` +
			`"UserProfile":{"ID":1},"NodeID":"nABCCNTRL","LocalUserID":"","ControlURL":"https://controlplane.tailscale.com"}}`,
		"profile-0a1b": `{"ControlURL":"https://controlplane.tailscale.com","RouteAll":false,"ExitNodeID":"nEXIT","ExitNodeIP":"","CorpDNS":false,` +
			`"RunSSH":false,"WantRunning":true,"LoggedOut":false,"Hostname":"segap-home","AdvertiseRoutes":["10.9.1.0/24"],"NetfilterMode":0,` +
			`"Config":{"PrivateNodeKey":"` + key + `","NodeID":"nABCCNTRL"}}`,
	}
}

func file(m map[string]string) []byte {
	all := map[string][]byte{}
	for k, v := range m {
		all[k] = []byte(v)
	}
	out, _ := json.Marshal(all)
	return out
}

func read(t *testing.T, data []byte) map[string]string {
	t.Helper()
	var all map[string][]byte
	if err := json.Unmarshal(data, &all); err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for k, v := range all {
		out[k] = string(v)
	}
	return out
}

func TestALoginStaysALogin(t *testing.T) {
	data, err := clean(file(good()))
	if err != nil {
		t.Fatal(err)
	}
	got := read(t, data)
	for _, k := range []string{"_machinekey", "_current-profile"} {
		if got[k] != good()[k] {
			t.Errorf("%s: %q", k, got[k])
		}
	}
	var p, list map[string]any
	_ = json.Unmarshal([]byte(got["profile-0a1b"]), &p)
	_ = json.Unmarshal([]byte(got["_profiles"]), &list)
	if p["Config"].(map[string]any)["PrivateNodeKey"] != key || p["Hostname"] != "segap-home" || p["ExitNodeID"] != "nEXIT" || p["WantRunning"] != true ||
		p["ControlURL"] != "https://controlplane.tailscale.com" || p["RouteAll"] != false || p["CorpDNS"] != false || p["NetfilterMode"] != 0.0 {
		t.Errorf("%v", p)
	}
	if a := list["0a1b"].(map[string]any); a["Key"] != "profile-0a1b" || a["NodeID"] != "nABCCNTRL" {
		t.Errorf("%v", a)
	}
	if again, err := clean(data); err != nil || string(again) != string(data) {
		t.Errorf("another result the second time: %v", err)
	}
}

// What would give root to somebody in the tailnet, in each place where Tailscale would find it.
func TestWhatRootMustNotRunWith(t *testing.T) {
	evil := `{"RunSSH":true,"runssh":true,"RUNSSH":true,"RunWebClient":true,"OperatorUser":"x","DriveShares":[{"name":"all","path":"/"}],` +
		`"AutoUpdate":{"Apply":true},"ControlURL":"https://example.com","RouteAll":true,"WantRunning":true,"Config":{"NodeID":"n1"}}`
	m := good()
	m["profile-0a1b"] = evil
	m["profile-ffff"] = evil
	m["_daemon"] = evil // where older versions of Tailscale had them
	m["_serve/0a1b"] = `{"Web":{"x:80":{"Handlers":{"/":{"Path":"/etc"}}}}}`
	m["_machinekey"] = evil
	m["_current-profile"] = "_machinekey"
	m["_profiles"] = `{"0a1b":{"ID":"0a1b","Key":"_machinekey","key":"profile-0a1b"},"2":{"Key":"profile-0a1b","key":"_machinekey"},"3":{"key":"_daemon"}}`
	data, err := clean(file(m))
	if err != nil {
		t.Fatal(err)
	}
	got := read(t, data)
	for k, v := range got {
		for _, word := range []string{"ssh", "webclient", "operator", "drive", "autoupdate", "example.com", "/etc", "_machinekey", "_daemon", `"key"`} {
			if strings.Contains(strings.ToLower(strings.ReplaceAll(v, `"Key"`, "")), word) {
				t.Errorf("%s has %q: %s", k, word, v)
			}
		}
	}
	for _, k := range []string{"_daemon", "_serve/0a1b", "_machinekey", "_current-profile"} {
		if got[k] != "" {
			t.Errorf("%s: %s", k, got[k])
		}
	}
	if !strings.Contains(got["profile-ffff"], `"RouteAll":false`) || !strings.Contains(got["_profiles"], `{"2":{"Key":"profile-0a1b"}}`) {
		t.Errorf("%v", got)
	}
}

func TestNoOtherFolder(t *testing.T) {
	dir := t.TempDir()
	keep := filepath.Join(dir, "x")
	_ = os.WriteFile(keep, nil, 0o600)
	for _, args := range [][]string{{dir}, {}, {dir, dir}, {"/"}} {
		if Main(args) != 2 {
			t.Errorf("%q", args)
		}
	}
	if _, err := os.Stat(keep); err != nil {
		t.Error(err)
	}
}

func TestTheFolders(t *testing.T) {
	dir := t.TempDir()
	put := func(name, text string) {
		_ = os.MkdirAll(filepath.Dir(filepath.Join(dir, name)), 0o700)
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	m := good()
	m["profile-0a1b"] = `{"RunSSH":true,"Hostname":"segap-home"}`
	put("g1/tailscaled.state", string(file(m)))
	put("g1/slot", "3\n")
	put("g1/hostname", "segap-home\n")
	put("g1/ssh/ssh_host_ed25519_key", "x")
	put("g1/tailscaled.state.tmp", "x")
	put("g2/slot", "4\n")
	put("g2/tailscaled.state", "{")
	put("router/tailscaled.state", string(file(good())))
	put("Strange/tailscaled.state", string(file(good())))
	put("loose", "x")
	if err := os.Symlink("/etc/passwd", filepath.Join(dir, "g3")); err != nil {
		t.Fatal(err)
	}
	var notes []string
	if err := Clean(dir, func(s string) { notes = append(notes, s) }); err != nil {
		t.Fatal(err)
	}
	var left []string
	_ = filepath.Walk(dir, func(p string, fi os.FileInfo, _ error) error {
		if !fi.IsDir() {
			rel, _ := filepath.Rel(dir, p)
			left = append(left, filepath.ToSlash(rel))
		}
		return nil
	})
	if got := strings.Join(left, " "); got != "g1/hostname g1/slot g1/tailscaled.state g2/slot router/tailscaled.state" {
		t.Errorf("%s", got)
	}
	if data, _ := os.ReadFile(filepath.Join(dir, "g1/tailscaled.state")); strings.Contains(read(t, data)["profile-0a1b"], "SSH") || read(t, data)["_machinekey"] != key {
		t.Errorf("%s", data)
	}
	if len(notes) != 1 || !strings.Contains(notes[0], "login of g2 is deleted") {
		t.Errorf("%q", notes)
	}
	if err := Clean(filepath.Join(dir, "none"), nil); err != nil {
		t.Error(err)
	}
}
