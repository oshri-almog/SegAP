package mgmt

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// node.http's relay rules (docs/MGMT.md §11 in the firmware repo) and usb.pair's args.

func relayArgs(t *testing.T, js string) map[string]json.RawMessage {
	t.Helper()
	var a map[string]json.RawMessage
	if err := json.Unmarshal([]byte(js), &a); err != nil {
		t.Fatal(err)
	}
	return a
}

func relayCode(err error) string {
	if oe, ok := err.(*OpError); ok {
		return oe.Code
	}
	if err != nil {
		return "other"
	}
	return ""
}

const testSigned = "v1 kid=1cef34fc577dad9f nonce=00112233445566778899aabb sig=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

func TestRelayHeaderAllowlist(t *testing.T) {
	r, err := parseRelay(relayArgs(t, `{"target":{"serial":"0E5EA100DD60"},"path":"/api/config","headers":{"x-hlr-AUTH":"`+testSigned+`"}}`), 15*time.Second)
	if err != nil || r.authHeader != testSigned {
		t.Fatal(r, err)
	}
	for _, bad := range []string{
		`{"Authorization":"Basic YTpi"}`,
		`{"Host":"evil"}`,
		`{"X-HLR-Next":"00"}`,
		`{"X-HLR-Auth":"` + testSigned + `","Cookie":"a=b"}`,
		`{"X-HLR-Auth":"a\r\nX-Evil: 1"}`,
		`{"X-HLR-Auth":""}`,
		`{"X-HLR-Auth":5}`,
		`{"X-HLR-Auth":"` + strings.Repeat("x", 513) + `"}`,
		`{"X-HLR-Auth":"v1 kid=é"}`,
		`{"X-HLR-Auth":"a","x-hlr-auth":"b"}`,
		`{"X-HLR-Auth":"a","X-HLR-Auth":"b"}`,
		`"X-HLR-Auth: x"`,
	} {
		_, err := parseRelay(relayArgs(t, `{"target":{"ip":"10.42.1.2"},"path":"/api/status","headers":`+bad+`}`), 15*time.Second)
		if relayCode(err) != "invalid" {
			t.Errorf("%s: %v", bad, err)
		}
	}
	// A signed request never carries Basic auth.
	_, err = parseRelay(relayArgs(t, `{"target":{"ip":"10.42.1.2"},"path":"/api/status","headers":{"X-HLR-Auth":"`+testSigned+`"},"auth":{"user":"admin","pass":"x"}}`), 15*time.Second)
	if relayCode(err) != "invalid" {
		t.Fatal(err)
	}
}

func TestRelayDangerousPaths(t *testing.T) {
	for _, p := range []string{"/api/factory", "/api/usb/flashmode", "/api/mgmt/unpair", "/api/factory/", "/api/Factory", "/api/USB/FlashMode/"} {
		for _, flag := range []string{"", `,"dangerous":false`, `,"dangerous":null`} {
			_, err := parseRelay(relayArgs(t, `{"target":{"serial":"0E5EA100DD60"},"method":"POST","path":"`+p+`"`+flag+`}`), 15*time.Second)
			if relayCode(err) != "forbidden" {
				t.Errorf("%s%s: %v", p, flag, err)
			}
		}
		r, err := parseRelay(relayArgs(t, `{"target":{"serial":"0E5EA100DD60"},"method":"POST","path":"`+p+`","dangerous":true}`), 15*time.Second)
		if err != nil || !r.dangerous {
			t.Errorf("%s with the flag: %v", p, err)
		}
	}
	if _, err := parseRelay(relayArgs(t, `{"target":{"serial":"0E5EA100DD60"},"path":"/api/factory","dangerous":"yes"}`), 15*time.Second); relayCode(err) != "invalid" {
		t.Fatal(err)
	}
	for _, p := range []string{"/api/mgmt/pair", "/api/reboot", "/api/config", "/api/factoryx", "/api/usb"} {
		if _, err := parseRelay(relayArgs(t, `{"target":{"serial":"0E5EA100DD60"},"method":"POST","path":"`+p+`"}`), 15*time.Second); err != nil {
			t.Errorf("%s: %v", p, err)
		}
	}
}

func TestRelayTargetsAndThePort80Rule(t *testing.T) {
	boards := []usb.RelayBoard{
		{LinkID: "u1", Serial: "0E5EA100DD60", Up: true, Peer: "192.168.150.1", OwnIP: "192.168.150.23", Subnet: "192.168.150.0/24",
			Remotes: []string{"10.42.0.0/16"}},
		{LinkID: "u2", Serial: "0E5EA100DDC4", Up: false, Subnet: "10.48.2.0/24", Remotes: []string{"172.20.0.0/16"}},
	}
	ip := func(a string, port int) (string, int, string, string) {
		h, p, login, err := resolveRelay(&relayReq{ip: a, port: port}, boards)
		return h, p, login, relayCode(err)
	}
	if h, p, l, c := ip("192.168.150.1", 80); h != "192.168.150.1" || p != 80 || l != "0E5EA100DD60" || c != "" {
		t.Fatal(h, p, l, c)
	}
	// The board's own address on another port: allowed, never with its saved login.
	if h, p, l, c := ip("192.168.150.1", 8080); h != "192.168.150.1" || p != 8080 || l != "" || c != "" {
		t.Fatal(h, p, l, c)
	}
	if _, _, l, c := ip("10.42.9.9", 80); l != "" || c != "" {
		t.Fatal(l, c)
	}
	if _, _, l, c := ip("192.168.150.77", 8080); l != "" || c != "" {
		t.Fatal(l, c)
	}
	for _, a := range []string{"192.168.150.23", "192.168.44.1", "10.48.2.2", "172.20.0.5", "8.8.8.8", "127.0.0.1", "10.43.0.1"} {
		if _, _, _, c := ip(a, 80); c != "forbidden" {
			t.Errorf("%s: %s", a, c)
		}
	}
	if _, p, l, _ := resolveRelay(&relayReq{serial: "0E5EA100DD60"}, boards); p != 80 || l != "0E5EA100DD60" {
		t.Fatal(p, l)
	}
}

func TestRelayQueryOrderAndReplyHeaders(t *testing.T) {
	r, err := parseRelay(relayArgs(t, `{"target":{"ip":"10.42.1.2"},"path":"/api/fwup/install","query":{"version":"1.9.0","force":"1","confirm_s":120,"note":"a b+c"}}`), 15*time.Second)
	if err != nil || r.query != "confirm_s=120&force=1&note=a%20b%2Bc&version=1.9.0" {
		t.Fatalf("%q %v", r.query, err)
	}
	h := ReplyHeaders(map[string]string{"content-type": "application/json", "x-hlr-rsig": " bb ", "x-hlr-next": "00112233445566778899aabb",
		"set-cookie": "a=b", "x-hlr-future": "1", "x-hlr-bad": "a\x01b"})
	if len(h) != 3 || h["X-HLR-RSig"] != "bb" || h["X-HLR-Next"] != "00112233445566778899aabb" || h["x-hlr-future"] != "1" {
		t.Fatalf("%v", h)
	}
	many := map[string]string{}
	for i := 0; i < 30; i++ {
		many["x-hlr-h"+strings.Repeat("x", i)] = "v"
	}
	if len(ReplyHeaders(many)) != 16 || len(ReplyHeaders(nil)) != 0 {
		t.Fatal("limit")
	}
	if res := relayResult(200, "application/json", []byte("{}"), nil); len(res["headers"].(map[string]string)) != 0 {
		t.Fatalf("%v", res)
	}
}

func TestPairArgs(t *testing.T) {
	pub := strings.Repeat("7b", 32)
	plan, serial, err := ParsePairArgs(relayArgs(t, `{"serial":"0e:5e:a1:00:dd:60","serverPub":"`+pub+`"}`))
	if err != nil || serial != "0E5EA100DD60" || plan.ServerPub != pub || !plan.SetAdmin || !plan.SetAP || plan.AdminPass != "" ||
		plan.AutoUpdate == nil || !*plan.AutoUpdate {
		t.Fatalf("%+v %s %v", plan, serial, err)
	}
	plan, _, err = ParsePairArgs(relayArgs(t, `{"serial":"0E5EA100DD60","adminPass":"n3w-admin","apPass":"rescue-ap-1","autoUpdate":null}`))
	if err != nil || plan.AdminPass != "n3w-admin" || plan.APPass != "rescue-ap-1" || plan.AutoUpdate != nil || plan.ServerPub != "" {
		t.Fatalf("%+v %v", plan, err)
	}
	plan, _, err = ParsePairArgs(relayArgs(t, `{"serial":"0E5EA100DD60","setAdminPass":false,"setApPass":false,"autoUpdate":false}`))
	if err != nil || plan.SetAdmin || plan.SetAP || plan.AutoUpdate == nil || *plan.AutoUpdate {
		t.Fatalf("%+v %v", plan, err)
	}
	for _, bad := range []string{
		`{}`,
		`{"serial":"nope"}`,
		`{"serial":"0E5EA100DD60","serverPub":"` + strings.ToUpper(pub) + `"}`,
		`{"serial":"0E5EA100DD60","serverPub":"abcd"}`,
		`{"serial":"0E5EA100DD60","serverPub":5}`,
		`{"serial":"0E5EA100DD60","adminPass":"abc"}`,
		`{"serial":"0E5EA100DD60","adminPass":"tab\there"}`,
		`{"serial":"0E5EA100DD60","apPass":"short"}`,
		`{"serial":"0E5EA100DD60","setAdminPass":false,"adminPass":"n3w-admin"}`,
		`{"serial":"0E5EA100DD60","setApPass":"no"}`,
		`{"serial":"0E5EA100DD60","autoUpdate":"on"}`,
	} {
		if _, _, err := ParsePairArgs(relayArgs(t, bad)); relayCode(err) != "invalid" {
			t.Errorf("%s: %v", bad, err)
		}
	}
}
