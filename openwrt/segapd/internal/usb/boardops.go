package usb

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// "Manage board" (Rc32Screen): the board's settings SegAP changes over its API with the stored login, its
// restart and firmware update. A password reset goes over the console (ResetPassword).

// Plugged reports whether the board with serial is on USB (in any mode).
func (m *Manager) Plugged(serial string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.scan.Board(serial) != nil
}

// BoardGetResult is board_get's answer: the board's JSON, and the login SegAP uses for it.
type BoardGetResult struct {
	Data            json.RawMessage `json:"data"`
	User            string          `json:"user"`
	PendingPassword bool            `json:"pendingPassword"`
}

// BoardGet reads what (status | config | fwup | clients) from link id's board. The board blanks its admin
// password in its config.
func (m *Manager) BoardGet(id, what string) (*BoardGetResult, error) {
	paths := map[string]string{"status": "/api/status", "config": "/api/config", "fwup": "/api/fwup", "clients": "/api/clients"}
	p, ok := paths[what]
	if !ok {
		return nil, errors.New("what must be status, config, fwup or clients")
	}
	api, err := m.BoardAPI(id)
	if err != nil {
		return nil, err
	}
	data, err := api.Get(p)
	if err != nil {
		return nil, err
	}
	l := m.Logins.Get(api.Serial)
	return &BoardGetResult{Data: data, User: l.User, PendingPassword: l.PendingPass != ""}, nil
}

var hostnameRe = regexp.MustCompile(`^[A-Za-z0-9-]{1,31}$`)
var regionRe = regexp.MustCompile(`^[A-Z]{2,3}$`)

func printable(s string) bool {
	for _, c := range s {
		if c < 32 || c > 126 {
			return false
		}
	}
	return true
}

// boardSettable are the settings "Manage board" may change, with their checks ("" = fine).
var boardSettable = map[string]map[string]func(v string) string{
	"sys": {
		"hostname": func(v string) string {
			if !hostnameRe.MatchString(v) {
				return "the name must be 1-31 letters, digits or '-'"
			}
			return ""
		},
		"admin_pass": AdminPassProblem,
	},
	"halow": {
		"mode":   oneOfCheck("off", "ap", "sta", "mesh_gw", "mesh_point"),
		"ssid":   ssidCheck,
		"pass":   wpaCheck,
		"region": regionCheck,
	},
	"wifi": {
		"mode":    oneOfCheck("off", "ap", "sta", "apsta"),
		"ap_ssid": ssidCheck,
		"ap_pass": wpaCheck,
	},
}

func oneOfCheck(values ...string) func(string) string {
	return func(v string) string {
		if contains(values, v) {
			return ""
		}
		return "must be one of " + strings.Join(values, ", ")
	}
}

func regionCheck(v string) string {
	if !regionRe.MatchString(v) {
		return "a region is 2-3 capital letters (US, EU, JP...)"
	}
	return ""
}

func ssidCheck(v string) string {
	if len(v) > 32 {
		return "a network name is at most 32 bytes"
	}
	if strings.ContainsAny(v, "\x00\n\r\t") {
		return "a network name can't contain control characters"
	}
	return ""
}

// wpaCheck: 8-63 plain ASCII characters, or empty for an open network (as the app's Manage RC32).
func wpaCheck(v string) string {
	if v != "" && (len(v) < 8 || len(v) > 63 || !printable(v)) {
		return "a password is 8-63 plain ASCII characters (empty: an open network)"
	}
	return ""
}

// CheckBoardChanges checks a partial board config (only the settable keys, as strings) and returns it
// re-encoded, with the new admin password if it sets one.
func CheckBoardChanges(changes json.RawMessage) ([]byte, string, error) {
	var in map[string]map[string]json.RawMessage
	if err := json.Unmarshal(changes, &in); err != nil || len(in) == 0 {
		return nil, "", errors.New(`changes must look like {"sys":{"hostname":"..."}}`)
	}
	out := map[string]map[string]string{}
	var probs []string
	adminPass := ""
	var sections []string
	for sec := range in {
		sections = append(sections, sec)
	}
	sort.Strings(sections)
	for _, sec := range sections {
		keys := boardSettable[sec]
		for k, raw := range in[sec] {
			check, ok := keys[k]
			if !ok {
				probs = append(probs, fmt.Sprintf("SegAP can't change %s.%s on the board", sec, k))
				continue
			}
			var v string
			if json.Unmarshal(raw, &v) != nil {
				probs = append(probs, fmt.Sprintf("%s.%s must be text", sec, k))
				continue
			}
			if p := check(v); p != "" {
				probs = append(probs, sec+"."+k+": "+p)
				continue
			}
			if out[sec] == nil {
				out[sec] = map[string]string{}
			}
			out[sec][k] = v
			if sec == "sys" && k == "admin_pass" {
				adminPass = v
			}
		}
	}
	sort.Strings(probs)
	if len(probs) > 0 {
		return nil, "", errors.New(strings.Join(probs, "; "))
	}
	return []byte(marshalNoEscape(out)), adminPass, nil
}

// BoardSet changes link id's board settings (POST /api/config merges them; most changes restart the board about
// 1.5 s later). A new admin password is kept as pending first: if SegAP misses the restart, it still knows what to
// try.
func (m *Manager) BoardSet(id string, changes json.RawMessage) (json.RawMessage, error) {
	body, adminPass, err := CheckBoardChanges(changes)
	if err != nil {
		return nil, err
	}
	api, err := m.BoardAPI(id)
	if err != nil {
		return nil, err
	}
	if adminPass != "" {
		if err := m.Logins.SetPending(api.Serial, adminPass); err != nil {
			return nil, err
		}
	}
	out, err := api.Post("/api/config", body)
	if err != nil {
		if adminPass != "" {
			_ = m.Logins.ClearPending(api.Serial)
		}
		return nil, err
	}
	m.Logf("usb %s: board settings changed (%s)", id, strings.Join(changedKeys(body), ", "))
	m.RefreshNow(id)
	return out, nil
}

func changedKeys(body []byte) []string {
	var o map[string]map[string]any
	_ = json.Unmarshal(body, &o)
	var out []string
	for sec, kv := range o {
		for k := range kv {
			out = append(out, sec+"."+k)
		}
	}
	sort.Strings(out)
	return out
}

// BoardReboot restarts link id's board.
func (m *Manager) BoardReboot(id string) (json.RawMessage, error) {
	api, err := m.BoardAPI(id)
	if err != nil {
		return nil, err
	}
	m.Logf("usb %s: restarting the board", id)
	return api.Post("/api/reboot", nil)
}

// BoardFw is the board's online update: status, check (for a newer release; poll status for the outcome), or
// install a version (the board downloads it and restarts).
func (m *Manager) BoardFw(id, action, version string) (json.RawMessage, error) {
	api, err := m.BoardAPI(id)
	if err != nil {
		return nil, err
	}
	switch action {
	case "", "status":
		return api.Get("/api/fwup")
	case "check":
		return api.Post("/api/fwup/check", nil)
	case "install":
		if !ValidFwVersion(version) {
			return nil, fmt.Errorf("'%s' is not a firmware version", version)
		}
		m.Logf("usb %s: installing firmware %s on the board", id, version)
		return api.Post("/api/fwup/install?version="+version, nil)
	}
	return nil, errors.New("action must be status, check or install")
}

// BoardLogin saves the login the user typed for a board. test: try it first on the board's API (a throwaway
// store, so a wrong password changes nothing).
func (m *Manager) BoardLogin(linkID, serial, user, pass string, test bool) error {
	if strings.TrimSpace(pass) == "" {
		return errors.New("the password is empty")
	}
	if test {
		api, err := m.BoardAPI(linkID)
		if err != nil {
			return err
		}
		tmp := &Logins{}
		_ = tmp.Set(api.Serial, user, pass)
		probe := &API{Host: api.Host, Serial: api.Serial, Logins: tmp, HTTP: api.HTTP}
		if _, err := probe.Get("/api/status"); err != nil {
			return err
		}
	}
	if err := m.Logins.Set(serial, user, pass); err != nil {
		return err
	}
	m.RefreshNow(linkID)
	return nil
}
