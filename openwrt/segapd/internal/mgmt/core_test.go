package mgmt

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func TestBackoff(t *testing.T) {
	// Without jitter (r = 0.5): 2 s, doubling, capped at 5 min.
	want := []time.Duration{2, 4, 8, 16, 32, 64, 128, 256, 300, 300}
	for i, w := range want {
		if got := DelayFor(i, 0.5); got != w*time.Second {
			t.Errorf("attempt %d: %v, want %v", i, got, w*time.Second)
		}
	}
	if DelayFor(0, 0) != 1600*time.Millisecond || DelayFor(0, 1) != 2400*time.Millisecond {
		t.Errorf("jitter: %v %v", DelayFor(0, 0), DelayFor(0, 1))
	}
	if DelayFor(30, 1) != 5*time.Minute || DelayFor(1000, 1) != 5*time.Minute {
		t.Error("over 5 min")
	}
	b := &Backoff{Random: func() float64 { return 0.5 }}
	for i := 0; i < 4; i++ {
		b.Next()
	}
	if b.Next() != 32*time.Second {
		t.Fatal("not doubling")
	}
	b.OnClosed(59 * time.Second)
	if b.Next() != 64*time.Second {
		t.Fatal("reset by a short connection")
	}
	b.OnClosed(time.Minute)
	if b.Next() != 2*time.Second {
		t.Fatal("not reset after a minute up")
	}
}

func TestNormalizeURL(t *testing.T) {
	for in, want := range map[string]string{
		"segap-mgmt.tail1234.ts.net":          "https://segap-mgmt.tail1234.ts.net",
		" https://Segap.Example.ts.net/ ":     "https://segap.example.ts.net",
		"https://100.101.102.103:8443/x/?q=1": "https://100.101.102.103:8443/x",
		"http://host:80/":                     "http://host",
		"https://host:443":                    "https://host",
		"ftp://host":                          "",
		"https://user:pw@host":                "",
		"has space.example":                   "",
		"":                                    "",
		"https://host:99999":                  "",
	} {
		if got := NormalizeURL(in); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
}

func TestDeepLink(t *testing.T) {
	u, c, p, err := ParseDeepLink("segap://mgmt/enroll?u=https%3A%2F%2Fsegap.tail1234.ts.net%2F&c=K7Q2-M9XD-4H")
	if err != nil || u != "https://segap.tail1234.ts.net" || c != "K7Q2-M9XD-4H" || p != "" {
		t.Fatal(u, c, p, err)
	}
	// P5b: the public enrollment address (Tailscale Funnel, port 8443).
	u, c, p, err = ParseDeepLink("segap://mgmt/enroll?u=https%3A%2F%2Fsegap.tail1234.ts.net&c=K7Q2-M9XD-4H" +
		"&p=https%3A%2F%2Fsegap.tail1234.ts.net%3A8443%2Fapi%2Fv1%2Fagent%2Fenroll")
	if err != nil || u != "https://segap.tail1234.ts.net" || c != "K7Q2-M9XD-4H" || p != "https://segap.tail1234.ts.net:8443/api/v1/agent/enroll" {
		t.Fatal(u, c, p, err)
	}
	for _, bad := range []string{"segap://mgmt/enroll?u=x", "https://segap/enroll?u=a&c=abcd", "segap://other/enroll?u=a.b&c=abcd",
		"segap://mgmt/enroll?u=a.b&c=ab", "segap://mgmt/enroll?u=a.b&c=abcd&p=ftp://x", "segap://mgmt/enroll?c=abcd"} {
		if _, _, _, err := ParseDeepLink(bad); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
	for in, want := range map[string]string{
		"segap.tail1234.ts.net:8443":                "https://segap.tail1234.ts.net:8443/api/v1/agent/enroll",
		"https://segap.tail1234.ts.net:8443/":       "https://segap.tail1234.ts.net:8443/api/v1/agent/enroll",
		"https://x.ts.net:8443/api/v1/agent/enroll": "https://x.ts.net:8443/api/v1/agent/enroll",
		"http://127.0.0.1:9/agent/v1/enroll?x=1":    "http://127.0.0.1:9/agent/v1/enroll",
		"ftp://x":                                   "",
	} {
		if got := PublicEnrollURL(in); got != want {
			t.Errorf("PublicEnrollURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestStoreAndTheTokenNeverPrinted(t *testing.T) {
	f := system.NewFake()
	st := &Store{Sys: f, File: "/etc/segap/mgmt.json"}
	if st.Load() != nil {
		t.Fatal("enrolled from nothing")
	}
	s := &Settings{ServerURL: "https://x.ts.net", DeviceID: "d1", Token: "SECRET-TOKEN-abcdefghijklmnop", Enabled: true}
	if err := st.Save(s); err != nil {
		t.Fatal(err)
	}
	got := st.Load()
	if got == nil || !reflect.DeepEqual(*got, *s) {
		t.Fatalf("%+v", got)
	}
	for _, out := range []string{fmt.Sprint(s), fmt.Sprintf("%v %+v %#v", *s, *s, *s), s.String()} {
		if strings.Contains(out, "SECRET") {
			t.Fatalf("token printed: %s", out)
		}
	}
	f.Files["/etc/segap/mgmt.json"] = []byte(`{"serverUrl":"https://x","deviceId":"d1"}`)
	if st.Load() != nil {
		t.Fatal("an enrollment without a token")
	}
}

func TestHelloAndEnrollBody(t *testing.T) {
	d := Device{Name: "GL-MT1300", Model: "GL.iNet GL-MT1300", OS: strings.Repeat("o", 200), Arch: "mipsel_24kc"}
	var h map[string]any
	if err := json.Unmarshal(Hello(1765300000000, d, "0.4.0-1", "abc"), &h); err != nil {
		t.Fatal(err)
	}
	dev := h["device"].(map[string]any)
	if h["t"] != "hello" || h["proto"] != 1.0 || h["configRev"] != "abc" || dev["platform"] != "openwrt" ||
		dev["arch"] != "mipsel_24kc" || len(dev["os"].(string)) != 120 || dev["android"] != nil || dev["root"] != nil {
		t.Fatalf("%v", h)
	}
	if app := h["app"].(map[string]any); app["version"] != "0.4.0-1" || app["code"] != 0.0 {
		t.Fatalf("%v", app)
	}
	caps := map[string]bool{}
	for _, c := range h["caps"].([]any) {
		caps[c.(string)] = true
	}
	for _, c := range []string{"config", "watch", "openwrt", "tailscale-nodes", "usb-boards", "uplinks", "node.http", "logs", "diag.ping", "hotspot"} {
		if !caps[c] {
			t.Errorf("cap %s missing", c)
		}
	}
	if err := json.Unmarshal(Hello(1, d, "v", ""), &h); err != nil || h["configRev"] != nil {
		t.Fatalf("configRev %v", h["configRev"])
	}
	var e struct {
		Code   string         `json:"code"`
		Device map[string]any `json:"device"`
	}
	if err := json.Unmarshal(EnrollBody(" K7Q2-M9XD-4H ", d, "0.4.0-1", false), &e); err != nil {
		t.Fatal(err)
	}
	if e.Code != "K7Q2-M9XD-4H" || e.Device["platform"] != "openwrt" || e.Device["appCode"] != 0.0 || e.Device["appVersion"] != "0.4.0-1" ||
		e.Device["model"] != "GL.iNet GL-MT1300" || e.Device["android"] != nil {
		t.Fatalf("%+v", e)
	}
	// needsTailnet (P5b) only when asked for.
	var raw map[string]any
	_ = json.Unmarshal(EnrollBody("K7Q2-M9XD-4H", d, "0.4.0-1", false), &raw)
	if _, ok := raw["needsTailnet"]; ok {
		t.Fatalf("%v", raw)
	}
	_ = json.Unmarshal(EnrollBody("K7Q2-M9XD-4H", d, "0.4.0-1", true), &raw)
	if raw["needsTailnet"] != true || raw["device"].(map[string]any)["platform"] != "openwrt" {
		t.Fatalf("%v", raw)
	}
}

func TestEnrolledWithTailscale(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	e := ParseEnrolled([]byte(`{"deviceId":"d1","token":"t","serverName":"S","tailscale":{"authKey":" tskey-auth-kAbc123-XYZ ",` +
		`"tags":["tag:segap-node"],"expiresAt":"2026-12-22T12:30:00Z","hostname":"ar300m",` +
		`"server":{"name":"segap-mgmt.tail1234.ts.net.","ips":["100.101.102.103","fd7a:115c:a1e0::1","not-an-ip"]}}}`))
	if e == nil || e.Tailscale == nil || e.Tailscale.AuthKey != "tskey-auth-kAbc123-XYZ" || e.Tailscale.Server.Name != "segap-mgmt.tail1234.ts.net" ||
		!reflect.DeepEqual(e.Tailscale.Server.IPs, []string{"100.101.102.103", "fd7a:115c:a1e0::1"}) {
		t.Fatalf("%+v", e)
	}
	if got := e.Tailscale.Expires(now); !got.Equal(now.Add(30 * time.Minute)) {
		t.Fatal(got)
	}
	// Never more than an hour; epoch ms too.
	e.Tailscale.ExpiresAt = json.RawMessage(`"2027-01-01T00:00:00Z"`)
	if got := e.Tailscale.Expires(now); !got.Equal(now.Add(time.Hour)) {
		t.Fatal(got)
	}
	e.Tailscale.ExpiresAt = json.RawMessage(strconv.FormatInt(now.Add(10*time.Minute).UnixMilli(), 10))
	if got := e.Tailscale.Expires(now); !got.Equal(now.Add(10 * time.Minute)) {
		t.Fatal(got)
	}
	// The server can't mint: tailscale null with a reason.
	e = ParseEnrolled([]byte(`{"deviceId":"d1","token":"t","tailscale":null,"tailscaleReason":"no Tailscale API key"}`))
	if e == nil || e.Tailscale != nil || e.Reason != "no Tailscale API key" {
		t.Fatalf("%+v", e)
	}
}

func TestTailnetAddr(t *testing.T) {
	for a, want := range map[string]bool{"100.64.0.1": true, "100.127.255.254": true, "100.128.0.1": false, "100.63.0.1": false,
		"fd7a:115c:a1e0::1": true, "fd7a:115c:a1e1::1": false, "203.0.113.5": false, "x": false} {
		if TailnetAddr(a) != want {
			t.Errorf("%s: %v", a, !want)
		}
	}
}

func TestParseReqWelcomeAndAnswers(t *testing.T) {
	r, ok := ParseReq([]byte(`{"t":"req","id":"r-17","op":"config.get","timeoutMs":30000}`))
	if !ok || r.ID != "r-17" || r.Op != "config.get" || r.TimeoutMs != 30000 || r.Args == nil {
		t.Fatalf("%+v", r)
	}
	r, ok = ParseReq([]byte(`{"t":"req","id":42,"op":"x","args":{"a":1}}`))
	if !ok || r.ID != "42" || r.TimeoutMs != DefaultReqTimeoutMs || string(r.Args["a"]) != "1" {
		t.Fatalf("%+v", r)
	}
	if _, ok := ParseReq([]byte(`{"t":"req","op":"x"}`)); ok {
		t.Fatal("no id")
	}
	w := ParseWelcome([]byte(`{"t":"welcome","name":"Depot router","telemetry":{"intervalS":30,"watchIntervalS":99}}`))
	if w.Name != "Depot router" || w.IntervalS != 30 || w.WatchIntervalS != DefaultWatchIntervalS {
		t.Fatalf("%+v", w)
	}
	var res map[string]any
	_ = json.Unmarshal(ResError("r1", CodeInvalid, strings.Repeat("m", 5000), []string{"a", "b"}), &res)
	e := res["error"].(map[string]any)
	if res["ok"] != false || e["code"] != "invalid" || len(e["message"].(string)) != 4000 || !reflect.DeepEqual(e["details"], []any{"a", "b"}) {
		t.Fatalf("%v", res)
	}
	_ = json.Unmarshal(Res("r2", nil), &res)
	if res["ok"] != true || !reflect.DeepEqual(res["data"], map[string]any{}) {
		t.Fatalf("%v", res)
	}
	if got := string(TelBatchText([][]byte{[]byte(`{"t":"tel","seq":1}`), []byte(`{"t":"tel","seq":2}`)})); got != `{"t":"tel.batch","items":[{"t":"tel","seq":1},{"t":"tel","seq":2}]}` {
		t.Fatal(got)
	}
}

func TestBatchRanges(t *testing.T) {
	if got := BatchRanges([]int{10, 10, 10, 10, 10}, 2, 100); !reflect.DeepEqual(got, [][2]int{{0, 2}, {2, 4}, {4, 5}}) {
		t.Fatal(got)
	}
	// A single item larger than the byte limit still goes (alone).
	if got := BatchRanges([]int{5, 500, 5}, 300, 100); !reflect.DeepEqual(got, [][2]int{{0, 1}, {1, 2}, {2, 3}}) {
		t.Fatal(got)
	}
	if got := BatchRanges(nil, 300, 100); got != nil {
		t.Fatal(got)
	}
}

func TestTelBuffer(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	b := &TelBuffer{Now: func() time.Time { return now }, MaxBytes: 1000}
	at := now.Add(-time.Hour)
	b.Add([]byte(`a`), at.UnixMilli(), 1)
	b.Add([]byte(`b`), at.Add(time.Minute).UnixMilli(), 2) // the same 5-minute window: replaces a
	b.Add([]byte(`c`), at.Add(6*time.Minute).UnixMilli(), 3)
	if got := b.Items(); len(got) != 2 || string(got[0]) != "b" || string(got[1]) != "c" {
		t.Fatalf("%q", got)
	}
	// Older than 24 h: dropped.
	b.Add([]byte(`old`), now.Add(-25*time.Hour).UnixMilli(), 4)
	if b.Len() != 2 {
		t.Fatalf("%d", b.Len())
	}
	// The byte limit drops the oldest.
	b.Add([]byte(strings.Repeat("x", 1000)), now.UnixMilli(), 5)
	if got := b.Items(); len(got) != 1 || len(got[0]) != 1000 {
		t.Fatalf("%d", len(got))
	}
	b.RemoveFirst(5)
	if b.Len() != 0 {
		t.Fatal("not removed")
	}
	// 24 h of windows at most.
	for i := 0; i < 400; i++ {
		b.MaxBytes = 1 << 20
		b.Add([]byte("r"), now.Add(-time.Duration(i)*5*time.Minute).UnixMilli(), int64(i))
	}
	if b.Len() != telMaxItems {
		t.Fatalf("%d", b.Len())
	}
}

func TestSeqCounterWritesRarelyAndNeverGoesBack(t *testing.T) {
	f := system.NewFake()
	s := &SeqCounter{Sys: f, File: "/etc/segap/mgmt-seq"}
	for i := 1; i <= 2500; i++ {
		if n := s.Next(); n != int64(i) {
			t.Fatalf("%d: %d", i, n)
		}
	}
	writes := 0
	for _, c := range f.Calls {
		if strings.HasPrefix(c, "cat > /etc/segap/mgmt-seq") {
			writes++
		}
	}
	if writes != 3 {
		t.Fatalf("%d writes for 2500 reports", writes)
	}
	// segapd restarts: the numbers go on above every number handed out.
	s2 := &SeqCounter{Sys: f, File: "/etc/segap/mgmt-seq"}
	if n := s2.Next(); n <= 2500 {
		t.Fatalf("went back to %d", n)
	}
}

func TestResErrorArrivesWithoutDetailsItCannotEncode(t *testing.T) {
	var m map[string]any
	if err := json.Unmarshal(ResError("7", "conflict", "changed", map[string]any{"config": json.RawMessage("")}), &m); err != nil {
		t.Fatal(err)
	}
	if m["id"] != "7" || m["ok"] != false || m["error"].(map[string]any)["code"] != "conflict" {
		t.Fatalf("%v", m)
	}
}
