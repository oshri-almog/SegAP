package mgmt

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Host is what the server's requests act on: segapd's controller, its USB and Tailscale parts (RouterHost), or a
// fake in the tests. Errors may be *OpError, *apply.RemoteError or *ts.LoginError (they carry the protocol's code);
// any other error is "failed".
type Host interface {
	Device() Device
	// ConfigRev is config.json's revision now ("" when there is none); cheap (the event watcher calls it).
	ConfigRev() string
	Config() (json.RawMessage, string, error)
	PutConfig(cfg json.RawMessage, baseRev string) (*apply.RemoteResult, error)
	SelectProfile(id string) (*apply.RemoteResult, error)
	SetNetworkEnabled(groupID string, on bool) (*apply.RemoteResult, error)
	// Confirm keeps an apply the server made (its rollback is disarmed).
	Confirm(token string) error
	Start() (string, error)
	Stop() (string, error)
	// EngineState is SegAP's state (RUNNING, STOPPED, FAILED) and its error; cheap.
	EngineState() (string, string)
	Snapshot(watch bool) TelBody
	// Watch has the boards polled fast and asked to ping their devices for seconds (0: stop).
	Watch(seconds int)
	AppLog(lines int) []string
	// SystemLog is the router's log for kind radio or usb.
	SystemLog(kind string, lines int) (string, error)
	Ping(target string, count, timeoutS int) (string, error)
	RelayBoards() []usb.RelayBoard
	BoardLogin(serial string) (string, string)
	SetBoardLogin(serial, user, pass string) error
	HTTP(method, host string, port int, path string, headers [][2]string, body []byte, timeout time.Duration) (*usb.Head, []byte, error)
	// TsAuthKey logs network group's node in with key; hostname ("": none) is its machine name from now on.
	TsAuthKey(group, key, hostname string, until time.Time) (string, error)
	// TsLogout signs the node out; it returns the node's Tailscale node ID when known.
	TsLogout(group string, until time.Time) (string, error)
	BoardSerials() []string
	LinkOfSerial(serial string) string
	// PairBoard prepares the board with serial for management over its USB console (usb.pair).
	PairBoard(serial string, plan usb.PairPlan) (*usb.PairOutcome, error)
}

// Upgrader is a Host that can upgrade SegAP from a release (segapd.upgrade, segapd.upgrade.status,
// segapd.releases): RouterHost.
type Upgrader interface {
	SegapdUpgrade(version, base string) (any, error)
	SegapdUpgradeStatus() any
	SegapdReleases(until time.Time) (any, error)
}

// asOpError gives err the protocol's code.
func asOpError(err error) *OpError {
	var oe *OpError
	if errors.As(err, &oe) {
		return oe
	}
	var re *apply.RemoteError
	if errors.As(err, &re) {
		return &OpError{Code: re.Code, Message: re.Message, Details: re.Details}
	}
	var le *ts.LoginError
	if errors.As(err, &le) {
		return &OpError{Code: le.Code, Message: le.Message}
	}
	return &OpError{Code: CodeFailed, Message: err.Error()}
}

func invalid(format string, a ...any) *OpError {
	return &OpError{Code: CodeInvalid, Message: fmt.Sprintf(format, a...)}
}

// ---------------------------------------------------------------- argument readers

func argString(a map[string]json.RawMessage, key string) (string, error) {
	var s string
	if json.Unmarshal(a[key], &s) != nil || strings.TrimSpace(s) == "" {
		return "", invalid("%s is missing", key)
	}
	return s, nil
}

func argBool(a map[string]json.RawMessage, key string) (bool, error) {
	var b bool
	if json.Unmarshal(a[key], &b) != nil {
		return false, invalid("%s must be true or false", key)
	}
	return b, nil
}

// argInt is a whole number in [lo, hi]; def when absent (or null); def < 0: required.
func argInt(a map[string]json.RawMessage, key string, lo, hi, def int) (int, error) {
	raw, ok := a[key]
	if !ok || strings.TrimSpace(string(raw)) == "null" {
		if def < 0 {
			return 0, invalid("%s is missing", key)
		}
		return def, nil
	}
	var f float64
	if json.Unmarshal(raw, &f) != nil {
		return 0, invalid("%s must be a number", key)
	}
	if f != math.Floor(f) || f < float64(lo) || f > float64(hi) {
		return 0, invalid("%s must be %d-%d", key, lo, hi)
	}
	return int(f), nil
}

// ---------------------------------------------------------------- results

// changeResult is what a config change answers: the saved config and its revision (config.put adds applied).
func changeResult(r *apply.RemoteResult, withApplied bool) map[string]any {
	out := map[string]any{"rev": r.Rev, "config": json.RawMessage(r.Config)}
	if withApplied {
		out["applied"] = r.Applied
	}
	return out
}

// ---------------------------------------------------------------- logs, ping

// Log limits (the app's).
const (
	MaxLogLines     = 2000
	DefaultLogLines = 500
	maxPingOutput   = 16000
)

var hostNameRe = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$`)

// PingTargetOK: an IPv4 literal or a DNS name, never anything ping could take as an option.
func PingTargetOK(t string) bool {
	return usb.CanonicalIPv4(t) || len(t) <= 253 && hostNameRe.MatchString(t)
}

var (
	pingSummaryRe = regexp.MustCompile(`(\d+) packets transmitted, (\d+) (?:packets )?received`)
	pingRttRe     = regexp.MustCompile(`(?:round-trip|rtt) min/avg/max(?:/mdev)? = ([0-9.]+)/([0-9.]+)/([0-9.]+)`)
	pingReplyRe   = regexp.MustCompile(`(?m)bytes from .*time[=<]([0-9.]+) ?ms`)
)

// PingResult is diag.ping's answer from ping's output (BusyBox's or iputils'), for count echoes asked.
func PingResult(out string, count int) map[string]any {
	sent, received := 0, 0
	if m := pingSummaryRe.FindStringSubmatch(out); m != nil {
		sent, _ = strconv.Atoi(m[1])
		received, _ = strconv.Atoi(m[2])
	} else if replies := pingReplyRe.FindAllString(out, -1); len(replies) > 0 {
		received = len(replies)
		sent = count
		if received > sent {
			sent = received
		}
	}
	var min, avg, max any
	if m := pingRttRe.FindStringSubmatch(out); m != nil {
		min, avg, max = ms(m[1]), ms(m[2]), ms(m[3])
	}
	loss := 100.0
	if sent > 0 {
		lost := sent - received
		if lost < 0 {
			lost = 0
		}
		loss = math.Round(float64(lost)*1000/float64(sent)) / 10
	}
	if len(out) > maxPingOutput {
		out = out[len(out)-maxPingOutput:]
	}
	return map[string]any{"sent": sent, "received": received, "lossPct": loss, "rttMinMs": min, "rttAvgMs": avg, "rttMaxMs": max,
		"output": out}
}

func ms(s string) any {
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return nil
	}
	return math.Round(f*1000) / 1000
}

// ---------------------------------------------------------------- node.http (the app's NodeHttp)

// node.http limits.
const (
	MaxRelayBody        = 256 * 1024
	maxRelayTimeout     = 60 * time.Second
	defRelayTimeout     = 10 * time.Second
	maxRelayQuery       = 32
	maxRelayPathLen     = 200
	maxRelayCTypeLen    = 100
	maxRelayHeaderValue = 512
	maxReplyHeaders     = 16
	maxReplyHeaderValue = 1024
)

// AuthHeader is HaLowRouter's signed-management header (docs/MGMT.md §3 in the firmware repo): the only request
// header the server may pass through node.http.
const AuthHeader = "X-HLR-Auth"

// dangerousPaths wipe or strand a unit (factory reset, USB flashing mode, forgetting its management key): relayed
// only when the server marks the call dangerous (docs/MGMT.md §11).
var dangerousPaths = map[string]bool{"/api/factory": true, "/api/usb/flashmode": true, "/api/mgmt/unpair": true}

// IsDangerousPath: one of dangerousPaths, in any case, with or without trailing slashes.
func IsDangerousPath(p string) bool {
	return dangerousPaths[strings.ToLower(strings.TrimRight(p, "/"))]
}

var relayPathRe = regexp.MustCompile(`^/api/[A-Za-z0-9._~\-/]*$`)

// RelayPathOK: an /api/ path of plain segments (no "." or ".." segment, no empty one inside, no escapes, no query).
func RelayPathOK(p string) bool {
	if !strings.HasPrefix(p, "/api/") || len(p) > maxRelayPathLen || !relayPathRe.MatchString(p) {
		return false
	}
	seg := strings.Split(strings.TrimPrefix(p, "/"), "/")
	for i, s := range seg {
		if s == "." || s == ".." || (s == "" && i < len(seg)-1) {
			return false
		}
	}
	return true
}

type relayReq struct {
	serial string
	ip     string
	port   int
	// via: through a via unit's tunnel to ip:port (cap node.tunnel); nil: directly.
	via *tunnelVia
	// blob: the body is a firmware image held for the server (bodyBlob, cap node.blob); nil: body.
	blob        *blobRef
	method      string
	path        string
	query       string
	body        []byte
	contentType string
	auth        *[2]string
	timeout     time.Duration
	// authHeader is the server's X-HLR-Auth ("" for an unsigned request): never with Basic auth.
	authHeader string
	dangerous  bool
}

// EncodeQuery is the query as segapd sends it (the app does the same): keys in ascending byte order, each key and
// value percent-encoded with %20 for a space. A signed request's canonical arguments are in the order sent
// (docs/MGMT.md §3), so the server signs them sorted by key.
func EncodeQuery(q map[string]string) string {
	keys := make([]string, 0, len(q))
	for k := range q {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for i, k := range keys {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(queryEscape(k))
		b.WriteByte('=')
		b.WriteString(queryEscape(q[k]))
	}
	return b.String()
}

// queryEscape is url.QueryEscape with %20 for a space (a literal "+" is %2B already).
func queryEscape(s string) string {
	return strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
}

func parseRelay(a map[string]json.RawMessage, reqTimeout time.Duration) (*relayReq, error) {
	var t map[string]json.RawMessage
	if json.Unmarshal(a["target"], &t) != nil || t == nil {
		return nil, invalid("target is missing")
	}
	r := &relayReq{port: 80}
	if raw, ok := t["via"]; ok && strings.TrimSpace(string(raw)) != "null" {
		// A tunnel (PROTOCOL.md "Tunnels"): the via unit decides what it reaches, so the routed-set rule doesn't apply.
		var v map[string]any
		if json.Unmarshal(raw, &v) != nil || v == nil {
			return nil, invalid("target.via must be {serial, port, token}")
		}
		via, err := parseVia(v)
		if err != nil {
			return nil, err
		}
		r.via = &via
		if json.Unmarshal(t["ip"], &r.ip) != nil || !usb.CanonicalIPv4(r.ip) || !isPrivate(net.ParseIP(r.ip)) {
			return nil, invalid("target.ip must be a private IPv4 address")
		}
		if p, ok := t["port"]; ok && strings.TrimSpace(string(p)) != "null" {
			var f float64
			if json.Unmarshal(p, &f) != nil || f != 80 {
				return nil, invalid("target.port must be 80 through a tunnel")
			}
		}
	} else if raw, ok := t["serial"]; ok {
		var s string
		_ = json.Unmarshal(raw, &s)
		if r.serial = config.NormalizeSerial(s); r.serial == "" {
			return nil, invalid("target.serial is not an RC32 serial number")
		}
	} else if raw, ok := t["ip"]; ok {
		_ = json.Unmarshal(raw, &r.ip)
		if !usb.CanonicalIPv4(r.ip) {
			return nil, invalid("target.ip must be an IPv4 address")
		}
		if p, ok := t["port"]; ok && strings.TrimSpace(string(p)) != "null" {
			var f float64
			if json.Unmarshal(p, &f) != nil || f != math.Floor(f) || f < 1 || f > 65535 {
				return nil, invalid("target.port must be 1-65535")
			}
			r.port = int(f)
		}
	} else {
		return nil, invalid("target needs serial or ip")
	}
	r.method = "GET"
	if raw, ok := a["method"]; ok {
		var m string
		_ = json.Unmarshal(raw, &m)
		r.method = strings.ToUpper(m)
	}
	if r.method != "GET" && r.method != "POST" {
		return nil, invalid("method must be GET or POST")
	}
	_ = json.Unmarshal(a["path"], &r.path)
	if !RelayPathOK(r.path) {
		return nil, invalid("path must be an /api/ path")
	}
	if raw, ok := a["query"]; ok && strings.TrimSpace(string(raw)) != "null" {
		var q map[string]any
		if json.Unmarshal(raw, &q) != nil {
			return nil, invalid("query must be an object")
		}
		if len(q) > maxRelayQuery {
			return nil, invalid("at most %d query parameters", maxRelayQuery)
		}
		v := map[string]string{}
		for k, x := range q {
			var s string
			switch y := x.(type) {
			case string:
				s = y
			case float64:
				s = strconv.FormatFloat(y, 'f', -1, 64)
			case bool:
				s = strconv.FormatBool(y)
			default:
				return nil, invalid("query.%s must be a string", k)
			}
			if k == "" || len(k) > 64 || len(s) > 1024 {
				return nil, invalid("query parameter too long")
			}
			v[k] = s
		}
		r.query = EncodeQuery(v)
	}
	if raw, ok := a["bodyBlob"]; ok && strings.TrimSpace(string(raw)) != "null" {
		ref, err := parseBlobRef(raw)
		if err != nil {
			return nil, err
		}
		if r.method != "POST" || r.path != "/api/ota" {
			return nil, invalid("bodyBlob goes only with POST /api/ota")
		}
		if b, ok := a["body"]; ok && strings.TrimSpace(string(b)) != "null" {
			return nil, invalid("bodyBlob goes instead of body")
		}
		r.blob = ref
	}
	if raw, ok := a["body"]; ok && strings.TrimSpace(string(raw)) != "null" {
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return nil, invalid("body must be a string")
		}
		if len(s) > MaxRelayBody {
			return nil, invalid("body is larger than 256 KB")
		}
		r.body = []byte(s)
	}
	if raw, ok := a["contentType"]; ok && strings.TrimSpace(string(raw)) != "null" {
		_ = json.Unmarshal(raw, &r.contentType)
		if len(r.contentType) > maxRelayCTypeLen || strings.ContainsFunc(r.contentType, func(c rune) bool { return c < ' ' }) {
			return nil, invalid("contentType is not valid")
		}
	}
	if raw, ok := a["auth"]; ok && strings.TrimSpace(string(raw)) != "null" {
		var au struct {
			User string `json:"user"`
			Pass string `json:"pass"`
		}
		if json.Unmarshal(raw, &au) != nil || strings.Contains(au.User, ":") || len(au.User) > 64 || len(au.Pass) > 128 ||
			strings.ContainsFunc(au.User+au.Pass, func(c rune) bool { return c < ' ' }) {
			return nil, invalid("auth is not valid")
		}
		r.auth = &[2]string{au.User, au.Pass}
	}
	r.timeout = defRelayTimeout
	if raw, ok := a["timeoutMs"]; ok {
		var f float64
		if json.Unmarshal(raw, &f) != nil || f <= 0 {
			return nil, invalid("timeoutMs must be positive")
		}
		r.timeout = time.Duration(f) * time.Millisecond
	}
	limit := maxRelayTimeout
	if r.blob != nil {
		limit = maxBlobTimeout // an image upload (PROTOCOL.md: up to 300 s)
	}
	if r.timeout > limit {
		r.timeout = limit
	}
	if lim := reqTimeout - time.Second; r.timeout > lim {
		r.timeout = lim
	}
	if r.timeout < time.Second {
		r.timeout = time.Second
	}
	if err := parseRelayHeaders(a, r); err != nil {
		return nil, err
	}
	if r.via != nil && r.authHeader == "" {
		return nil, invalid("a request through a tunnel must carry %s", AuthHeader)
	}
	if r.blob != nil && r.authHeader == "" {
		return nil, invalid("an upload with bodyBlob must carry %s", AuthHeader)
	}
	if r.authHeader != "" && r.auth != nil {
		return nil, invalid("auth (Basic) can't go with a signed request (%s)", AuthHeader)
	}
	if raw, ok := a["dangerous"]; ok && strings.TrimSpace(string(raw)) != "null" {
		if json.Unmarshal(raw, &r.dangerous) != nil {
			return nil, invalid("dangerous must be true or false")
		}
	}
	if IsDangerousPath(r.path) && !r.dangerous {
		return nil, &OpError{Code: CodeForbidden, Message: r.path + " is refused unless the server marks the call dangerous"}
	}
	return r, nil
}

// parseRelayHeaders reads headers: only X-HLR-Auth (any case), a printable ASCII value; anything else is refused.
func parseRelayHeaders(a map[string]json.RawMessage, r *relayReq) error {
	raw, ok := a["headers"]
	if !ok || strings.TrimSpace(string(raw)) == "null" {
		return nil
	}
	var h map[string]json.RawMessage
	if json.Unmarshal(raw, &h) != nil || h == nil {
		return invalid("headers must be an object")
	}
	// Duplicate names differing in case only: Go's decoder keeps one, so count them in the raw text too.
	seen := 0
	for k, v := range h {
		if !strings.EqualFold(k, AuthHeader) {
			return invalid("headers.%s isn't passed on (only %s)", clip(k, 64), AuthHeader)
		}
		seen++
		var s string
		if json.Unmarshal(v, &s) != nil {
			return invalid("headers.%s must be a string", AuthHeader)
		}
		if s == "" || len(s) > maxRelayHeaderValue || strings.ContainsFunc(s, func(c rune) bool { return c < ' ' || c > '~' }) {
			return invalid("headers.%s is not valid", AuthHeader)
		}
		r.authHeader = s
	}
	if seen > 1 || countKeys(raw) > seen {
		return invalid("headers.%s is given twice", AuthHeader)
	}
	return nil
}

// countKeys is the number of members in a JSON object's text (duplicates included); -1 if it isn't one.
func countKeys(raw json.RawMessage) int {
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return -1
	}
	n := 0
	for dec.More() {
		if _, err := dec.Token(); err != nil {
			return -1
		}
		var v json.RawMessage
		if dec.Decode(&v) != nil {
			return -1
		}
		n++
	}
	return n
}

// ReplyHeaders are the answer's X-HLR-* headers, the only ones passed back: X-HLR-RSig and X-HLR-Next under those
// names (docs/MGMT.md §5), any other X-HLR-* header in lower case. At most 16; values that aren't printable ASCII
// (or are longer than 1024) are left out. head's names are in lower case already (usb.ReadHead).
func ReplyHeaders(header map[string]string) map[string]string {
	names := make([]string, 0, len(header))
	for k := range header {
		names = append(names, k)
	}
	sort.Strings(names)
	out := map[string]string{}
	for _, k := range names {
		lower := strings.ToLower(strings.TrimSpace(k))
		if !strings.HasPrefix(lower, "x-hlr-") || len(out) >= maxReplyHeaders {
			continue
		}
		v := strings.TrimSpace(header[k])
		if len(v) > maxReplyHeaderValue || strings.ContainsFunc(v, func(c rune) bool { return c < ' ' || c > '~' }) {
			continue
		}
		switch lower {
		case "x-hlr-rsig":
			lower = "X-HLR-RSig"
		case "x-hlr-next":
			lower = "X-HLR-Next"
		}
		out[lower] = v
	}
	return out
}

func isPrivate(ip net.IP) bool {
	ip = ip.To4()
	return ip != nil && (ip[0] == 10 || ip[0] == 172 && ip[1]&0xF0 == 16 || ip[0] == 192 && ip[1] == 168)
}

func inCIDR(ip net.IP, cidr string) bool {
	_, n, err := net.ParseCIDR(strings.TrimSpace(cidr))
	return err == nil && n.Contains(ip)
}

// resolveRelay is where a call may go, and whose saved login it may use ("" none): a serial is the board of an up
// link (its saved login); an IP must be a private address inside a link's own subnet or a network segapd routes
// behind the board now (never with a saved login), or the board's own address on the link (its saved login on port
// 80 only). What a board merely lists in its /api/clients, or a link's settings list without segapd routing it, is
// no target.
func resolveRelay(r *relayReq, boards []usb.RelayBoard) (host string, port int, loginSerial string, err error) {
	if r.serial != "" {
		for _, b := range boards {
			if b.Serial != r.serial {
				continue
			}
			if !b.Up || !usb.CanonicalIPv4(b.Peer) {
				return "", 0, "", &OpError{Code: CodeUnavailable, Message: "The board " + r.serial + " isn't up on its USB link (not plugged in, or not answering)"}
			}
			return b.Peer, 80, b.Serial, nil
		}
		return "", 0, "", &OpError{Code: CodeUnavailable, Message: "No USB link on this " + config.DeviceWord + " has the board " + r.serial}
	}
	ip := net.ParseIP(r.ip)
	if !isPrivate(ip) {
		return "", 0, "", &OpError{Code: CodeForbidden, Message: r.ip + " is not a private address"}
	}
	var up []usb.RelayBoard
	for _, b := range boards {
		if b.Up {
			up = append(up, b)
		}
	}
	for _, b := range up {
		if b.OwnIP == r.ip {
			return "", 0, "", &OpError{Code: CodeForbidden, Message: r.ip + " is this " + config.DeviceWord}
		}
	}
	for _, b := range up {
		if b.Peer == r.ip {
			if r.port != 80 {
				return r.ip, r.port, "", nil
			}
			return r.ip, r.port, b.Serial, nil
		}
	}
	for _, b := range up {
		ok := inCIDR(ip, b.Subnet)
		for _, s := range b.Remotes {
			ok = ok || inCIDR(ip, s)
		}
		if ok {
			return r.ip, r.port, "", nil
		}
	}
	return "", 0, "", &OpError{Code: CodeForbidden, Message: r.ip + " isn't on one of this " + config.DeviceWord + "'s board links or the networks routed behind them"}
}

// relayDest is where a call goes: host:port directly (loginSerial: whose saved login it may use), or through the
// tunnel of the via unit at peer.
type relayDest struct {
	host        string
	port        int
	loginSerial string
	via         *tunnelVia
	peer        string
}

// resolveTarget is resolveRelay with tunnel targets: the via board must be on one of the router's USB links (else
// invalid) and up (else unavailable, details.tunnel "via").
func resolveTarget(r *relayReq, boards []usb.RelayBoard) (*relayDest, error) {
	if r.via == nil {
		host, port, login, err := resolveRelay(r, boards)
		if err != nil {
			return nil, err
		}
		return &relayDest{host: host, port: port, loginSerial: login}, nil
	}
	for _, b := range boards {
		if b.Serial != r.via.serial {
			continue
		}
		if !b.Up || !usb.CanonicalIPv4(b.Peer) {
			return nil, &OpError{Code: CodeUnavailable, Message: "The tunnel unit " + r.via.serial + " isn't up on its USB link (not plugged in, or not answering)",
				Details: map[string]any{"tunnel": "via"}}
		}
		return &relayDest{host: r.ip, port: r.port, via: r.via, peer: b.Peer}, nil
	}
	return nil, invalid("target.via.serial: no USB link on this "+config.DeviceWord+" has the board %s", r.via.serial)
}

// ---------------------------------------------------------------- usb.pair (the app's AgentOps.usbPair)

// MinPairTimeout is the least request timeout usb.pair accepts (PROTOCOL.md asks for 60 s).
const MinPairTimeout = 30 * time.Second

// ParsePairArgs reads usb.pair's args: serial (required), serverPub (64 lowercase hex), adminPass / apPass (the
// passwords to set, else random ones), setAdminPass / setApPass (default true), autoUpdate (default true; null
// leaves sys.auto_update as it is).
func ParsePairArgs(a map[string]json.RawMessage) (usb.PairPlan, string, error) {
	var plan usb.PairPlan
	s, _ := argString(a, "serial")
	serial := config.NormalizeSerial(s)
	if serial == "" {
		return plan, "", invalid("serial is not an RC32 serial number")
	}
	optString := func(key string) (string, bool, error) {
		raw, ok := a[key]
		if !ok || strings.TrimSpace(string(raw)) == "null" {
			return "", false, nil
		}
		var v string
		if json.Unmarshal(raw, &v) != nil {
			return "", false, invalid("%s must be a string", key)
		}
		return v, true, nil
	}
	optBool := func(key string, def bool) (bool, error) {
		raw, ok := a[key]
		if !ok {
			return def, nil
		}
		var b bool
		if json.Unmarshal(raw, &b) != nil {
			return false, invalid("%s must be true or false", key)
		}
		return b, nil
	}
	pub, hasPub, err := optString("serverPub")
	if err != nil {
		return plan, "", err
	}
	if hasPub && !usb.ServerPubOK(pub) {
		return plan, "", invalid("serverPub must be 64 lowercase hex digits (an X25519 public key)")
	}
	plan.ServerPub = pub
	if plan.SetAdmin, err = optBool("setAdminPass", true); err != nil {
		return plan, "", err
	}
	if plan.SetAP, err = optBool("setApPass", true); err != nil {
		return plan, "", err
	}
	admin, hasAdmin, err := optString("adminPass")
	if err != nil {
		return plan, "", err
	}
	if hasAdmin {
		if !plan.SetAdmin {
			return plan, "", invalid("adminPass with setAdminPass false")
		}
		if p := usb.AdminPassProblem(admin); p != "" {
			return plan, "", invalid("adminPass: %s", strings.ToLower(p))
		}
		plan.AdminPass = admin
	}
	ap, hasAP, err := optString("apPass")
	if err != nil {
		return plan, "", err
	}
	if hasAP {
		if !plan.SetAP {
			return plan, "", invalid("apPass with setApPass false")
		}
		if p := usb.APPassProblem(ap); p != "" {
			return plan, "", invalid("apPass: %s", p)
		}
		plan.APPass = ap
	}
	on := true
	plan.AutoUpdate = &on
	if raw, ok := a["autoUpdate"]; ok {
		if strings.TrimSpace(string(raw)) == "null" {
			plan.AutoUpdate = nil
		} else if json.Unmarshal(raw, &on) != nil {
			return plan, "", invalid("autoUpdate must be true, false or null")
		}
	}
	return plan, serial, nil
}

// isText: a textual type (or none) and valid UTF-8 without NUL bytes.
func isText(contentType string, body []byte) bool {
	t := strings.ToLower(strings.TrimSpace(strings.SplitN(contentType, ";", 2)[0]))
	textual := t == "" || strings.HasPrefix(t, "text/") || t == "application/json" || strings.HasSuffix(t, "+json") ||
		t == "application/xml" || strings.HasSuffix(t, "+xml") || t == "application/javascript" || t == "application/x-www-form-urlencoded"
	return textual && utf8.Valid(body) && !strings.ContainsRune(string(body), 0)
}

func relayResult(status int, contentType string, body []byte, header map[string]string) map[string]any {
	out := map[string]any{"status": status, "contentType": nil, "headers": ReplyHeaders(header)}
	if contentType != "" {
		out["contentType"] = contentType
	}
	if isText(contentType, body) {
		out["body"] = string(body)
	} else {
		out["bodyB64"] = base64.StdEncoding.EncodeToString(body)
	}
	return out
}
