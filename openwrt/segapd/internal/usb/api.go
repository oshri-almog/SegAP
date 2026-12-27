package usb

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// ---------------------------------------------------------------- logins (Rc32Store)

// DefaultLogin is HaLowRouter's factory login (admin / admin).
const DefaultLogin = "admin"

// Login is what SegAP uses for one board. PendingPass: a new admin password SegAP sent that may not be in effect
// yet (the board applies it at its restart, which SegAP may miss): tried when Pass is refused.
type Login struct {
	User        string `json:"user"`
	Pass        string `json:"pass"`
	PendingPass string `json:"pendingPass,omitempty"`
}

// Passwords to try, in order: the one known to work, then the one sent last.
func (l Login) Passwords() []string {
	if l.PendingPass != "" && l.PendingPass != l.Pass {
		return []string{l.Pass, l.PendingPass}
	}
	return []string{l.Pass}
}

// Logins are the boards' logins by serial, in /etc/segap/rc32.json (0600; kept out of the config on purpose: a
// password change on a board must never look like a setting to apply). File "" keeps them in memory only (a
// throwaway store for "test login").
type Logins struct {
	Sys  system.System
	File string

	mu  sync.Mutex
	mem map[string]Login
}

func (s *Logins) read() map[string]Login {
	if s.File == "" {
		if s.mem == nil {
			s.mem = map[string]Login{}
		}
		return s.mem
	}
	out := map[string]Login{}
	if data, err := s.Sys.ReadFile(s.File); err == nil {
		_ = json.Unmarshal(data, &out)
	}
	return out
}

func (s *Logins) write(all map[string]Login) error {
	if s.File == "" {
		s.mem = all
		return nil
	}
	data, _ := json.MarshalIndent(all, "", "  ") // map keys come out sorted
	return s.Sys.WriteFile(s.File, append(data, '\n'))
}

// Get is the board's login (admin/admin when none is saved).
func (s *Logins) Get(serial string) Login {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.read()[serial]
	if !ok {
		return Login{User: DefaultLogin, Pass: DefaultLogin}
	}
	if l.User == "" {
		l.User = DefaultLogin
	}
	return l
}

func (s *Logins) update(serial string, f func(Login) Login) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	all := s.read()
	old, had := all[serial]
	if !had {
		old = Login{User: DefaultLogin, Pass: DefaultLogin}
	}
	n := f(old)
	if had && n == old {
		return nil
	}
	all[serial] = n
	return s.write(all)
}

// Set: the user typed the board's login; it replaces whatever SegAP believed.
func (s *Logins) Set(serial, user, pass string) error {
	user = strings.TrimSpace(user)
	if user == "" {
		user = DefaultLogin
	}
	return s.update(serial, func(Login) Login { return Login{User: user, Pass: pass} })
}

// SetPending is called before posting a new admin password.
func (s *Logins) SetPending(serial, pass string) error {
	return s.update(serial, func(l Login) Login { l.PendingPass = pass; return l })
}

// ClearPending: the board refused the new password.
func (s *Logins) ClearPending(serial string) error {
	return s.update(serial, func(l Login) Login { l.PendingPass = ""; return l })
}

// Confirm: pass worked. The pending one is promoted once the board accepts it.
func (s *Logins) Confirm(serial, pass string) error {
	return s.update(serial, func(l Login) Login {
		switch pass {
		case l.Pass:
		case l.PendingPass:
			l.Pass, l.PendingPass = pass, ""
		default:
			l.Pass = pass
		}
		return l
	})
}

// ---------------------------------------------------------------- the board's API (Rc32Api)

// APIError is why a call to a board's API failed.
type APIError struct {
	Kind string // unauthorized | forbidden | unreachable | http | bad
	Code int
	Msg  string
}

// Error is the message the UIs show (the app's Rc32Error.friendly).
func (e *APIError) Error() string {
	switch e.Kind {
	case "unauthorized":
		return "Wrong board password"
	case "forbidden":
		m := e.Msg
		if strings.TrimSpace(m) == "" {
			m = "access denied"
		}
		return "The board refuses SegAP: " + m
	case "unreachable":
		return "Can't reach the board"
	case "http":
		if strings.TrimSpace(e.Msg) != "" {
			return e.Msg
		}
		return fmt.Sprintf("The board answered with an error (HTTP %d)", e.Code)
	}
	return "The board sent an answer SegAP doesn't understand"
}

// IsUnauthorized reports a refused login.
func IsUnauthorized(err error) bool {
	e, ok := err.(*APIError)
	return ok && e.Kind == "unauthorized"
}

// loginRefused: the login is wrong, or the board no longer listens to this address after too many wrong ones.
func loginRefused(err error) bool {
	e, ok := err.(*APIError)
	return ok && (e.Kind == "unauthorized" || e.Code == 429)
}

// API is one board's HTTP API. Host is only ever the address of the board at the other end of an up link (an
// IPv4 literal from the USB loop), so the login only goes to the board on the router's own USB port.
type API struct {
	Host   string
	Serial string
	Logins *Logins
	HTTP   *HTTP
}

// Get calls GET path and returns the JSON answer.
func (a *API) Get(path string) (json.RawMessage, error) { return a.request("GET", path, nil) }

// Post calls POST path with a JSON body (nil: empty).
func (a *API) Post(path string, body []byte) (json.RawMessage, error) {
	if body == nil {
		body = []byte{}
	}
	return a.request("POST", path, body)
}

// request sends with the saved password; when the board refuses it (401), with the one SegAP sent last. The one
// that works is kept.
func (a *API) request(method, path string, body []byte) (json.RawMessage, error) {
	login := a.Logins.Get(a.Serial)
	for _, pass := range login.Passwords() {
		token := base64.StdEncoding.EncodeToString([]byte(login.User + ":" + pass))
		headers := [][2]string{{"Authorization", "Basic " + token}, {"X-Requested-With", "SegAP"}, {"Cache-Control", "no-cache"}}
		if method == "POST" {
			headers = append(headers, [2]string{"Content-Type", "application/json"})
		}
		code, resp, err := a.HTTP.Do(method, a.Host, path, headers, body)
		if err != nil {
			return nil, &APIError{Kind: "unreachable", Msg: err.Error()}
		}
		switch {
		case code == 401:
			continue
		case code >= 200 && code <= 299:
			_ = a.Logins.Confirm(a.Serial, pass)
			t := strings.TrimSpace(string(resp))
			if !json.Valid([]byte(t)) || !strings.HasPrefix(t, "{") {
				return nil, &APIError{Kind: "bad"}
			}
			return json.RawMessage(t), nil
		case code == 403:
			return nil, &APIError{Kind: "forbidden", Code: code, Msg: clip(strings.TrimSpace(string(resp)), 200)}
		default:
			return nil, &APIError{Kind: "http", Code: code, Msg: errorText(resp)}
		}
	}
	return nil, &APIError{Kind: "unauthorized", Code: 401}
}

// errorText: {"ok":false,"error":"..."} -> the message; a plain-text error as it is.
func errorText(body []byte) string {
	var o struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(body, &o) == nil && strings.TrimSpace(o.Error) != "" {
		return o.Error
	}
	return clip(strings.TrimSpace(string(body)), 200)
}

func clip(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// CanonicalIPv4 reports whether s is an IPv4 literal exactly as it prints (nothing else may reach a URL).
func CanonicalIPv4(s string) bool {
	v, ok := config.ParseIPv4(s)
	return ok && v != 0 && config.FormatIPv4(v) == s
}

var fwVersionRe = regexp.MustCompile(`^[0-9]+(\.[0-9]+){1,3}$`)

// ValidFwVersion: a firmware version for /api/fwup/install ("1.8.2").
func ValidFwVersion(v string) bool { return fwVersionRe.MatchString(v) }
