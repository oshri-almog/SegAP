package mgmt

import (
	"bytes"
	"encoding/json"
	"net"
	"strconv"
	"strings"
	"time"
)

// The agent protocol, version 1 (server/PROTOCOL.md, "Routers"): what segapd sends and how it reads what the
// server sends. server/shared/src/protocol.ts is the source of truth; unknown keys are ignored both ways.

// Proto is the protocol version.
const Proto = 1

// Caps are what this agent does (hello): the phone's caps it supports, plus the router's (ROUTER_CAPS). "config"
// makes the server fetch the config at hello, "watch" makes it send watch.set, "tailscale-nodes" ts.authkey and
// ts.logout. "node.sign": node.http passes X-HLR-Auth through and returns the X-HLR-* answer headers (HaLowRouter
// signed management); "usb.pair": prepares and pairs a board over its USB console; "segapd.upgrade": upgrades SegAP
// from a release (segapd.upgrade, segapd.upgrade.status, segapd.releases). HaLowRouter 1.10: "node.tunnel" (node.http
// through a via unit's tunnel), "node.confirm" (pre-signed confirms held and delivered when the server goes silent),
// "node.blob" (firmware images handed over in pieces, uploaded with bodyBlob). "acl": the access policy's share (the
// config key acl) is enforced, and tel carries what was applied (server/ACCESS-POLICY.md). "addressing": the config
// key addressing is kept and new networks take their subnet from its block (server/ADDRESS-PLAN.md). "radio.auto24":
// the 2.4 GHz channel may be 0 (automatic) and its width left as the radio is set (keepWidth24).
var Caps = []string{"config", "hotspot", "rc32", "node.http", "diag.ping", "logs", "location", "watch", "node.sign", "usb.pair",
	"node.tunnel", "node.confirm", "node.blob", "openwrt", "tailscale-nodes", "usb-boards", "uplinks", "segapd.upgrade", "acl",
	"addressing", "radio.auto24"}

// Error codes of a failed res.
const (
	CodeUnknownOp   = "unknown_op"
	CodeInvalid     = "invalid"
	CodeConflict    = "conflict"
	CodeBusy        = "busy"
	CodeUnavailable = "unavailable"
	CodeTimeout     = "timeout"
	CodeFailed      = "failed"
	CodeForbidden   = "forbidden"
)

// OpError is a request's refusal.
type OpError struct {
	Code    string
	Message string
	Details any
}

func (e *OpError) Error() string { return e.Message }

// Device is the router as the server is told at enrollment and in every hello.
type Device struct {
	Name  string // the router's host name
	Model string // the board name ("GL.iNet GL-MT1300")
	OS    string // "OpenWrt 22.03.4 r20123-38ccc47687 / GL 4.3.31"
	Arch  string // "mipsel_24kc"
	// MAC is the router's LAN MAC ("aa:bb:cc:dd:ee:ff", "" unknown): the server names its Tailscale machines with its
	// last four hex digits (server/NODE-NAMING.md).
	MAC string
}

func clip(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	// Not in the middle of a UTF-8 sequence.
	for n > 0 && s[n]&0xC0 == 0x80 {
		n--
	}
	return s[:n]
}

// deviceJSON is the device of the enrollment and of hello: platform openwrt, no android and no root.
func deviceJSON(d Device, version string, withApp bool) map[string]any {
	o := map[string]any{"platform": "openwrt"}
	if v := clip(d.Name, 80); v != "" {
		o["name"] = v
	}
	if v := clip(d.Model, 80); v != "" {
		o["model"] = v
	}
	if v := clip(d.OS, 120); v != "" {
		o["os"] = v
	}
	if v := clip(d.Arch, 40); v != "" {
		o["arch"] = v
	}
	if d.MAC != "" {
		o["mac"] = d.MAC
	}
	if withApp {
		o["appVersion"] = clip(version, 20)
		o["appCode"] = 0
	}
	return o
}

// marshal is JSON without HTML escaping (passwords keep their < > &).
func marshal(v any) []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		data, _ := json.Marshal(map[string]string{"t": "error"})
		return data
	}
	return bytes.TrimRight(b.Bytes(), "\n")
}

// EnrollBody is POST /agent/v1/enroll's body. needsTailnet (P5b): the router has no Tailscale of its own and asks
// for a one-off key to join the server's tailnet with.
func EnrollBody(code string, d Device, version string, needsTailnet bool) []byte {
	o := map[string]any{"code": strings.TrimSpace(code), "device": deviceJSON(d, version, true)}
	if needsTailnet {
		o["needsTailnet"] = true
	}
	return marshal(o)
}

// Enrolled is the enrollment's 200 answer.
type Enrolled struct {
	DeviceID   string `json:"deviceId"`
	Token      string `json:"token"`
	ServerName string `json:"serverName"`
	// Tailscale is the answer to needsTailnet: a single-use key and the server's tailnet name and addresses (nil
	// when not asked for, or when the server can't mint one: Reason, the answer's tailscaleReason, says why).
	Tailscale *EnrollTailscale `json:"tailscale"`
	Reason    string           `json:"tailscaleReason"`
}

// EnrollTailscale is the enrollment's Tailscale part. AuthKey is never logged or saved.
type EnrollTailscale struct {
	AuthKey   string          `json:"authKey"`
	Tags      []string        `json:"tags"`
	ExpiresAt json.RawMessage `json:"expiresAt"`
	Hostname  string          `json:"hostname"`
	Server    struct {
		Name string   `json:"name"`
		IPs  []string `json:"ips"`
	} `json:"server"`
}

// Expires is when the key expires: expiresAt (an ISO time or epoch ms), at most an hour after now.
func (t *EnrollTailscale) Expires(now time.Time) time.Time {
	limit := now.Add(time.Hour)
	var s string
	var ms float64
	switch {
	case json.Unmarshal(t.ExpiresAt, &s) == nil:
		if at, err := time.Parse(time.RFC3339, s); err == nil && at.Before(limit) {
			return at
		}
	case json.Unmarshal(t.ExpiresAt, &ms) == nil && ms > 0:
		if at := time.UnixMilli(int64(ms)); at.Before(limit) {
			return at
		}
	}
	return limit
}

// ParseEnrolled reads it; nil without a device id or token.
func ParseEnrolled(data []byte) *Enrolled {
	var e Enrolled
	if json.Unmarshal(data, &e) != nil {
		return nil
	}
	e.DeviceID, e.Token, e.ServerName = strings.TrimSpace(e.DeviceID), strings.TrimSpace(e.Token), strings.TrimSpace(e.ServerName)
	if e.DeviceID == "" || e.Token == "" {
		return nil
	}
	if t := e.Tailscale; t != nil {
		t.AuthKey, t.Server.Name = strings.TrimSpace(t.AuthKey), strings.TrimSpace(strings.TrimSuffix(t.Server.Name, "."))
		var ips []string
		for _, ip := range t.Server.IPs {
			if p := net.ParseIP(strings.TrimSpace(ip)); p != nil {
				ips = append(ips, p.String())
			}
		}
		t.Server.IPs = ips
	}
	return &e
}

// EnrollError is why an enrollment failed, from the HTTP status (and the server's message).
func EnrollError(code int, body []byte) string {
	var o struct {
		Message string `json:"message"`
		Error   string `json:"error"`
	}
	msg := ""
	if json.Unmarshal(body, &o) == nil {
		msg = strings.TrimSpace(o.Message)
		if msg == "" {
			msg = strings.TrimSpace(o.Error)
		}
	}
	msg = clip(msg, 200)
	switch code {
	case 403:
		return "The server doesn't accept this code: it is unknown, already used or expired. Create a new one on the server."
	case 429:
		return "Too many attempts. Wait a few minutes, then try again."
	case 400:
		if msg != "" {
			return "The server refused the request: " + msg
		}
		return "The server refused the request (HTTP 400)"
	case 404:
		return "No SegAP management server at this address (HTTP 404)"
	}
	if msg != "" {
		return "The server answered HTTP " + strconv.Itoa(code) + ": " + msg
	}
	return "The server answered HTTP " + strconv.Itoa(code)
}

// Hello is the first message of a connection.
func Hello(time int64, d Device, version, configRev string) []byte {
	return hello(time, d, version, configRev, Caps)
}

func hello(time int64, d Device, version, configRev string, caps []string) []byte {
	var rev any
	if configRev != "" {
		rev = configRev
	}
	return marshal(map[string]any{
		"t": "hello", "proto": Proto, "time": time,
		"app":    map[string]any{"version": clip(version, 20), "code": 0},
		"device": deviceJSON(d, version, false),
		"caps":   caps, "configRev": rev,
	})
}

// Welcome is the server's answer to hello.
type Welcome struct {
	DeviceID       string
	Name           string
	IntervalS      int
	WatchIntervalS int
}

// Default telemetry intervals (the protocol's).
const (
	DefaultIntervalS      = 60
	DefaultWatchIntervalS = 5
)

// ParseWelcome reads a welcome; intervals left out (or absurd) fall back to 60 s / 5 s.
func ParseWelcome(data []byte) Welcome {
	var o struct {
		DeviceID  string `json:"deviceId"`
		Name      string `json:"name"`
		Telemetry struct {
			IntervalS      *float64 `json:"intervalS"`
			WatchIntervalS *float64 `json:"watchIntervalS"`
		} `json:"telemetry"`
	}
	_ = json.Unmarshal(data, &o)
	w := Welcome{DeviceID: o.DeviceID, Name: o.Name, IntervalS: DefaultIntervalS, WatchIntervalS: DefaultWatchIntervalS}
	if v := o.Telemetry.IntervalS; v != nil && *v >= 5 && *v <= 3600 {
		w.IntervalS = int(*v)
	}
	if v := o.Telemetry.WatchIntervalS; v != nil && *v >= 1 && *v <= 60 {
		w.WatchIntervalS = int(*v)
	}
	return w
}

// Req is a request from the server; Args is never nil.
type Req struct {
	ID        string
	Op        string
	Args      map[string]json.RawMessage
	TimeoutMs int64
}

// DefaultReqTimeoutMs is a request's timeout when the server leaves it out.
const DefaultReqTimeoutMs = 15000

// ParseReq reads a req; ok is false when it can't be answered (no id).
func ParseReq(data []byte) (Req, bool) {
	var o struct {
		ID        json.RawMessage            `json:"id"`
		Op        string                     `json:"op"`
		Args      map[string]json.RawMessage `json:"args"`
		TimeoutMs *float64                   `json:"timeoutMs"`
	}
	if json.Unmarshal(data, &o) != nil {
		return Req{}, false
	}
	var id string
	var s string
	var n float64
	switch {
	case json.Unmarshal(o.ID, &s) == nil:
		id = s
	case json.Unmarshal(o.ID, &n) == nil:
		id = strconv.FormatFloat(n, 'f', -1, 64)
	}
	if id == "" || len(id) > 64 {
		return Req{}, false
	}
	r := Req{ID: id, Op: o.Op, Args: o.Args, TimeoutMs: DefaultReqTimeoutMs}
	if r.Args == nil {
		r.Args = map[string]json.RawMessage{}
	}
	if o.TimeoutMs != nil && *o.TimeoutMs > 0 {
		r.TimeoutMs = int64(*o.TimeoutMs)
	}
	return r, true
}

// Res is a successful answer.
func Res(id string, data any) []byte {
	if data == nil {
		data = map[string]any{}
	}
	return marshal(map[string]any{"t": "res", "id": id, "ok": true, "data": data})
}

// ResError is a refusal.
func ResError(id, code, message string, details any) []byte {
	e := map[string]any{"code": code, "message": clip(message, 4000)}
	if details != nil {
		e["details"] = details
	}
	if _, err := json.Marshal(details); err != nil {
		// the refusal itself must arrive: without it the server waits for the answer until its limit
		delete(e, "details")
	}
	return marshal(map[string]any{"t": "res", "id": id, "ok": false, "error": e})
}

// Evt is an event (config.changed, hotspot.state, rc32.attached, rc32.detached).
func Evt(time int64, kind string, data map[string]any) []byte {
	return marshal(map[string]any{"t": "evt", "time": time, "kind": kind, "data": data})
}

// TelBatchText is a tel.batch of reports already serialized (oldest first).
func TelBatchText(items [][]byte) []byte {
	var b bytes.Buffer
	b.WriteString(`{"t":"tel.batch","items":[`)
	for i, it := range items {
		if i > 0 {
			b.WriteByte(',')
		}
		b.Write(it)
	}
	b.WriteString("]}")
	return b.Bytes()
}

// Batch limits: at most 300 items per tel.batch, and (past its first item) about 1 MB.
const (
	MaxBatchItems = 300
	MaxBatchBytes = 1_000_000
)

// BatchRanges splits reports of sizes (oldest first) into tel.batch messages: [start, end) index pairs.
func BatchRanges(sizes []int, maxItems, maxBytes int) [][2]int {
	var out [][2]int
	start, bytes := 0, 0
	for i, sz := range sizes {
		n := i - start
		if n > 0 && (n >= maxItems || bytes+sz > maxBytes) {
			out = append(out, [2]int{start, i})
			start, bytes = i, 0
		}
		bytes += sz
	}
	if start < len(sizes) {
		out = append(out, [2]int{start, len(sizes)})
	}
	return out
}
