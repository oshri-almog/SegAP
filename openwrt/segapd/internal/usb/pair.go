package usb

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// usb.pair (server/PROTOCOL.md; the app's Rc32Prepare): prepares a HaLowRouter board on the router's USB for
// management over its console, without its login. HaLowRouter 1.8.x: sys.auto_update on, a new admin password
// (kept as the board's saved login) and a new rescue AP password, in one "config set" (the board restarts).
// HaLowRouter 1.9 (caps.mgmt in its status) and a server public key: first the console's `mgmt pair <pub>`, whose
// JSON answer goes back to the server unchanged (the server derives the key and checks the proof itself).

// PairPlan is what usb.pair changes.
type PairPlan struct {
	ServerPub string // 64 lowercase hex: the server's X25519 public key; "" = no pairing
	SetAdmin  bool   // set a new admin password
	AdminPass string // the password; "" with SetAdmin = a random one
	SetAP     bool   // set a new rescue AP (2.4 GHz Wi-Fi AP) password, on boards with Wi-Fi
	APPass    string // the password; "" with SetAP = a random one
	// AutoUpdate: sys.auto_update to set; nil leaves it.
	AutoUpdate *bool
}

// PairLogin is a board login.
type PairLogin struct {
	User string `json:"user"`
	Pass string `json:"pass"`
}

// PairConfig is the "config set" part of usb.pair.
type PairConfig struct {
	Keys    []string `json:"keys"`    // the dotted keys sent (values never)
	Applied bool     `json:"applied"` // the board confirmed them
	Reboot  bool     `json:"reboot"`  // it restarts to apply them
	Error   *string  `json:"error"`   // why not, when pairing worked but the config didn't
}

// PairOutcome is usb.pair's result (the same shape as the app's).
type PairOutcome struct {
	Serial      string          `json:"serial"`
	Fw          string          `json:"fw"`
	Board       string          `json:"board"`
	Mgmt        bool            `json:"mgmt"`        // the board reports caps.mgmt (signed management)
	Pair        json.RawMessage `json:"pair"`        // the console's answer to `mgmt pair`, unchanged; null when not paired
	PairSkipped *string         `json:"pairSkipped"` // "no_server_pub" | "unsupported" when pair is null
	Config      PairConfig      `json:"config"`
	Login       *PairLogin      `json:"login"`     // the admin login now set (kept as the board's saved login)
	APPass      *string         `json:"apPass"`    // the rescue AP password now set
	APSkipped   *string         `json:"apSkipped"` // "no_wifi" when the board has no Wi-Fi radio
}

// PairError is a refusal with the protocol's code (unavailable, busy, failed).
type PairError struct {
	Code    string
	Message string
}

func (e *PairError) Error() string { return e.Message }

var (
	serverPubRe = regexp.MustCompile(`^[0-9a-f]{64}$`)
	hex64Re     = regexp.MustCompile(`^[0-9a-f]{64}$`)
	hex16Re     = regexp.MustCompile(`^[0-9a-f]{16}$`)
)

// ServerPubOK: 64 lowercase hex digits (the hex goes into the key derivation as it is).
func ServerPubOK(s string) bool { return serverPubRe.MatchString(s) }

// APPassProblem is HaLowRouter's rule for its Wi-Fi AP password: 8-63 printable ASCII characters ("" = fine).
func APPassProblem(pass string) string {
	if len(pass) < 8 || len(pass) > 63 {
		return "8-63 characters"
	}
	if !printable(pass) {
		return "use plain ASCII characters only"
	}
	return ""
}

// pwAlphabet leaves out look-alikes (0 O o, 1 l I): a person may type the rescue AP password at the unit.
const pwAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"

// RandomPassword is n characters from a crypto random source.
func RandomPassword(n int) string {
	b := make([]byte, n)
	max := big.NewInt(int64(len(pwAlphabet)))
	for i := range b {
		k, err := rand.Int(rand.Reader, max)
		if err != nil {
			panic(err) // no randomness: nothing safe to do
		}
		b[i] = pwAlphabet[k.Int64()]
	}
	return string(b)
}

// PasswordLen is the length of the passwords usb.pair makes.
const PasswordLen = 16

// pairCaps reads sys.caps.mgmt (present: signed management) and sys.caps.wifi (nil: not reported, a board from
// before the flag, which had Wi-Fi) from a status answer.
func pairCaps(raw json.RawMessage) (mgmt bool, wifi *bool) {
	var o struct {
		Sys struct {
			Caps map[string]json.RawMessage `json:"caps"`
		} `json:"sys"`
	}
	if json.Unmarshal(raw, &o) != nil {
		return false, nil
	}
	if m, ok := o.Sys.Caps["mgmt"]; ok && strings.HasPrefix(strings.TrimSpace(string(m)), "{") {
		mgmt = true
	}
	if w, ok := o.Sys.Caps["wifi"]; ok {
		var b bool
		if json.Unmarshal(w, &b) == nil {
			wifi = &b
		}
	}
	return mgmt, wifi
}

// adminUser is sys.admin_user from a config answer ("" if missing).
func adminUser(raw json.RawMessage) string {
	var o struct {
		Sys struct {
			AdminUser string `json:"admin_user"`
		} `json:"sys"`
	}
	_ = json.Unmarshal(raw, &o)
	return strings.TrimSpace(o.Sys.AdminUser)
}

// CheckPairAnswer checks the board's answer to `mgmt pair` (docs/MGMT.md §6): {"ok":true,"pub","kid","fm","proof"},
// fm the board's own serial. The answer itself goes to the server unchanged.
func CheckPairAnswer(r Reply, serial string) error {
	if r.JSON == nil {
		if msg, ok := r.Err(); ok {
			return &PairError{Code: "failed", Message: "the board refused to pair: " + orNoReason(msg)}
		}
		return &PairError{Code: "unavailable", Message: "the board didn't answer `mgmt pair` on its USB console"}
	}
	var a struct {
		OK    *bool  `json:"ok"`
		Error string `json:"error"`
		Pub   string `json:"pub"`
		Kid   string `json:"kid"`
		Fm    string `json:"fm"`
		Proof string `json:"proof"`
	}
	if json.Unmarshal(r.JSON, &a) != nil {
		return &PairError{Code: "failed", Message: "the board's answer to `mgmt pair` isn't readable"}
	}
	if a.OK != nil && !*a.OK {
		return &PairError{Code: "failed", Message: "the board refused to pair: " + orNoReason(a.Error)}
	}
	if !hex64Re.MatchString(a.Pub) || !hex16Re.MatchString(a.Kid) || !hex64Re.MatchString(a.Proof) || config.NormalizeSerial(a.Fm) == "" {
		return &PairError{Code: "failed", Message: "the board's answer to `mgmt pair` lacks its key, kid or proof"}
	}
	if config.NormalizeSerial(a.Fm) != serial {
		return &PairError{Code: "failed", Message: fmt.Sprintf("the board answered for another unit (%s, not %s)", a.Fm, serial)}
	}
	return nil
}

func orNoReason(s string) string {
	if strings.TrimSpace(s) == "" {
		return "no reason given"
	}
	return s
}

// PairSetCommand is the "config set" for plan's settings ("" when there is nothing to set), and the dotted keys.
func PairSetCommand(autoUpdate *bool, adminPass, apPass string) (string, []string) {
	sys := map[string]any{}
	out := map[string]any{}
	var keys []string
	if autoUpdate != nil {
		sys["auto_update"] = *autoUpdate
		keys = append(keys, "sys.auto_update")
	}
	if adminPass != "" {
		sys["admin_pass"] = adminPass
		keys = append(keys, "sys.admin_pass")
	}
	if len(sys) > 0 {
		out["sys"] = sys
	}
	if apPass != "" {
		out["wifi"] = map[string]any{"ap_pass": apPass}
		keys = append(keys, "wifi.ap_pass")
	}
	if len(out) == 0 {
		return "", nil
	}
	return "config set " + marshalNoEscape(out), keys
}

// RunPair is usb.pair over an open console (talk) of the board with serial; logins keeps the new admin login.
func RunPair(talk talkFunc, serial string, plan PairPlan, logins *Logins) (*PairOutcome, error) {
	st, raw, err := readStatus(talk)
	if err != nil {
		return nil, &PairError{Code: "unavailable", Message: err.Error()}
	}
	if st.Paused() {
		return nil, &PairError{Code: "unavailable", Message: "the board is in flashing/safe mode - unplug it and plug it in again, then try again"}
	}
	mgmt, wifi := pairCaps(raw)
	out := &PairOutcome{Serial: serial, Fw: st.Fw, Board: st.Board, Mgmt: mgmt, Config: PairConfig{Keys: []string{}}}
	cfg, err := talk("config", true)
	if err != nil {
		return nil, &PairError{Code: "unavailable", Message: err.Error()}
	}
	user := adminUser(cfg.JSON)
	if user == "" {
		user = logins.Get(serial).User
	}

	skip := func(s string) *string { return &s }
	switch {
	case plan.ServerPub == "":
		out.PairSkipped = skip("no_server_pub")
	case !mgmt:
		out.PairSkipped = skip("unsupported")
	default:
		r, err := talk("mgmt pair "+plan.ServerPub, true)
		if err != nil {
			return nil, &PairError{Code: "unavailable", Message: err.Error()}
		}
		if err := CheckPairAnswer(r, serial); err != nil {
			return nil, err
		}
		out.Pair = r.JSON
	}

	adminPass, apPass := "", ""
	if plan.SetAdmin {
		if adminPass = plan.AdminPass; adminPass == "" {
			adminPass = RandomPassword(PasswordLen)
		}
	}
	if plan.SetAP {
		if wifi != nil && !*wifi {
			out.APSkipped = skip("no_wifi")
		} else if apPass = plan.APPass; apPass == "" {
			apPass = RandomPassword(PasswordLen)
		}
	}
	line, keys := PairSetCommand(plan.AutoUpdate, adminPass, apPass)
	if line == "" {
		return out, nil
	}
	out.Config.Keys = keys
	if adminPass != "" {
		// Kept before sending: if the answer is lost, SegAP still knows what to try.
		if err := logins.SetPending(serial, adminPass); err != nil {
			return nil, &PairError{Code: "failed", Message: err.Error()}
		}
	}
	r, err := talk(line, false)
	if err == nil {
		err = confirmed(r)
	}
	if err != nil {
		if _, refused := r.Err(); refused && adminPass != "" {
			_ = logins.ClearPending(serial)
		}
		if out.Pair == nil {
			return nil, &PairError{Code: "failed", Message: err.Error()}
		}
		// Paired: the server must get the answer whatever happened next.
		msg := err.Error()
		out.Config.Error = &msg
		return out, nil
	}
	out.Config.Applied = true
	out.Config.Reboot = r.Result != "OK saved, applied"
	if adminPass != "" {
		if err := logins.Set(serial, user, adminPass); err != nil {
			return nil, &PairError{Code: "failed", Message: err.Error()}
		}
		out.Login = &PairLogin{User: user, Pass: adminPass}
	}
	if apPass != "" {
		out.APPass = &apPass
	}
	return out, nil
}

// Pair runs usb.pair on the board with serial (any USB mode: only its console is used), as an operation of the
// board (shown busy meanwhile; tracked until it is back after its restart). The caller waits for the result.
func (m *Manager) Pair(serial string, plan PairPlan) (*PairOutcome, error) {
	s := config.NormalizeSerial(serial)
	if s == "" {
		return nil, &PairError{Code: "invalid", Message: fmt.Sprintf("'%s' is not a board serial number", serial)}
	}
	m.mu.Lock()
	if m.scan.Board(s) == nil {
		m.scan = m.scanUSB()
	}
	b := m.scan.Board(s)
	key := s
	if m.cfg != nil {
		if l := m.cfg.UsbLinkBySerial(s); l != nil {
			key = l.ID
		}
	}
	m.mu.Unlock()
	if b == nil || b.Tty == "" {
		return nil, &PairError{Code: "unavailable", Message: "no board " + s + " with a USB console on this " + config.DeviceWord}
	}
	var out *PairOutcome
	err := m.runOp(key, "Preparing the board for management... (it restarts, about 15 s)", func() error {
		var res error
		if err := m.withConsole(s, func(talk talkFunc) error {
			out, res = RunPair(talk, s, plan, m.Logins)
			return nil
		}); err != nil {
			return &PairError{Code: "unavailable", Message: err.Error()}
		}
		if res != nil {
			return res
		}
		if !out.Config.Applied {
			return errOpDone // nothing restarts
		}
		return nil
	})
	if err != nil {
		var pe *PairError
		if errors.As(err, &pe) {
			return nil, pe
		}
		return nil, &PairError{Code: "failed", Message: err.Error()}
	}
	switch {
	case out.Config.Applied && out.Pair != nil:
		m.Logf("usb %s: paired and prepared for management (%s)", key, strings.Join(out.Config.Keys, ", "))
	case out.Config.Applied:
		m.Logf("usb %s: prepared for management (%s)", key, strings.Join(out.Config.Keys, ", "))
	case out.Pair != nil:
		m.Logf("usb %s: paired for management", key)
	default:
		m.Logf("usb %s: nothing to prepare", key)
	}
	return out, nil
}
