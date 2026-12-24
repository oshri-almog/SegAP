package mgmt

import (
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// Settings are the router's enrollment with a management server, in /etc/segap/mgmt.json (0600, kept across
// upgrades with /etc/segap). Token is the router's password on the server: never logged, never in a status (String
// and the status view leave it out).
type Settings struct {
	ServerURL  string `json:"serverUrl"`
	DeviceID   string `json:"deviceId"`
	Token      string `json:"token"`
	ServerName string `json:"serverName,omitempty"`
	// DeviceName is the router's name on the server (from its welcome).
	DeviceName string `json:"deviceName,omitempty"`
	// Enabled: keep the connection (off: the server shows the router offline; the enrollment stays).
	Enabled bool `json:"enabled"`
	// Removed: the server refused the token (removed or revoked): no reconnecting until enrolled again.
	Removed bool `json:"removed,omitempty"`
	// RouterNode: the router enrolled through the server's public address and reaches the server over SegAP's
	// router-level Tailscale node (P5b), started at boot.
	RouterNode bool `json:"routerNode,omitempty"`
	// ServerIPs are the server's tailnet addresses (from that enrollment): dialled, with the server's name for TLS and
	// Host, when the router's DNS doesn't give a tailnet address for the name.
	ServerIPs []string `json:"serverIps,omitempty"`
	// RouterHostname is the router node's tailnet host name (the enrollment's), so a restart keeps it.
	RouterHostname string `json:"routerHostname,omitempty"`
	// RouterKey is the enrollment's Tailscale auth key, kept (in this root-only file, as the token) only until the
	// router node has reached the server, so a restart before that still signs it in; RouterKeyUntil is its expiry.
	RouterKey      string    `json:"routerKey,omitempty"`
	RouterKeyUntil time.Time `json:"routerKeyUntil,omitempty"`
}

// String leaves the token out.
func (s Settings) String() string {
	return "Settings{serverUrl=" + s.ServerURL + " deviceId=" + s.DeviceID + " token=<hidden> enabled=" +
		strconv.FormatBool(s.Enabled) + " removed=" + strconv.FormatBool(s.Removed) + " routerNode=" + strconv.FormatBool(s.RouterNode) + "}"
}

// GoString leaves the token out too (%#v).
func (s Settings) GoString() string { return s.String() }

// DisplayName is what the router calls the server: its name, else its host.
func (s *Settings) DisplayName() string {
	if strings.TrimSpace(s.ServerName) != "" {
		return s.ServerName
	}
	return HostOf(s.ServerURL)
}

// Store reads and writes the settings file.
type Store struct {
	Sys  system.System
	File string
}

// Load is the saved enrollment; nil when there is none (or it lacks the URL, id or token).
func (st *Store) Load() *Settings {
	data, err := st.Sys.ReadFile(st.File)
	if err != nil {
		return nil
	}
	s := Settings{Enabled: true}
	if json.Unmarshal(data, &s) != nil || strings.TrimSpace(s.ServerURL) == "" || strings.TrimSpace(s.DeviceID) == "" ||
		strings.TrimSpace(s.Token) == "" {
		return nil
	}
	return &s
}

// Save writes s (atomically: System.WriteFile renames).
func (st *Store) Save(s *Settings) error {
	data, _ := json.MarshalIndent(s, "", "  ")
	return st.Sys.WriteFile(st.File, append(data, '\n'))
}

// Clear deletes the enrollment.
func (st *Store) Clear() error { return st.Sys.Remove(st.File) }

// ---------------------------------------------------------------- addresses (the app's MgmtUrls)

var schemeRe = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.-]*://`)

// NormalizeURL is what the user typed as the server's address ("segap-mgmt.example.ts.net",
// "https://100.101.102.103:8443/", "http://..."): https:// is assumed without a scheme; query, fragment and a trailing
// slash are dropped, a path is kept (a server under a prefix). "" when it isn't an http(s) address, or it has a user
// name or password in it.
func NormalizeURL(input string) string {
	t := strings.TrimSpace(input)
	if t == "" || strings.ContainsAny(t, " \t\r\n") {
		return ""
	}
	if !schemeRe.MatchString(t) {
		t = "https://" + t
	}
	u, err := url.Parse(t)
	if err != nil || u.User != nil || u.Host == "" || u.Hostname() == "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return ""
		}
		if !(scheme == "https" && n == 443 || scheme == "http" && n == 80) {
			host += ":" + strconv.Itoa(n)
		}
	}
	return scheme + "://" + host + strings.TrimRight(u.EscapedPath(), "/")
}

// HostOf is the host of a server URL (the URL itself if it can't be read).
func HostOf(base string) string {
	u, err := url.Parse(base)
	if err != nil || u.Hostname() == "" {
		return base
	}
	return u.Hostname()
}

// EnrollURL and WebSocketURL are the agent's endpoints under the server's base URL.
func EnrollURL(base string) string    { return base + "/agent/v1/enroll" }
func WebSocketURL(base string) string { return base + "/agent/v1/ws" }

// PublicEnrollPath is the enrollment's path on the server's public address (Tailscale Funnel, port 8443).
const PublicEnrollPath = "/api/v1/agent/enroll"

// PublicEnrollURL is the URL to post a public enrollment to: the public enrollment URL as given (https assumed), or
// PublicEnrollPath under it when it doesn't end with /enroll. "" when it isn't an http(s) address.
func PublicEnrollURL(input string) string {
	u := NormalizeURL(input)
	if u != "" && !strings.HasSuffix(u, "/enroll") {
		u += PublicEnrollPath
	}
	return u
}

// ParseDeepLink reads the enrollment link segap://mgmt/enroll?u=<server URL>&c=<code>[&p=<public enrollment URL>]
// (p: the server's enrollment published with Tailscale Funnel, for a router without Tailscale).
func ParseDeepLink(link string) (serverURL, code, publicURL string, err error) {
	u, perr := url.Parse(strings.TrimSpace(link))
	if perr != nil || !strings.EqualFold(u.Scheme, "segap") || !strings.EqualFold(u.Host, "mgmt") || strings.TrimRight(u.Path, "/") != "/enroll" {
		return "", "", "", errors.New("that is not a SegAP enrollment link (segap://mgmt/enroll?u=...&c=...)")
	}
	q := u.Query()
	serverURL = NormalizeURL(q.Get("u"))
	code = strings.TrimSpace(q.Get("c"))
	if p := strings.TrimSpace(q.Get("p")); p != "" {
		if publicURL = PublicEnrollURL(p); publicURL == "" {
			return "", "", "", errors.New("the enrollment link's public address (p=) is not an https address")
		}
	}
	if (serverURL == "" && publicURL == "") || len(code) < 4 || len(code) > 64 {
		return "", "", "", errors.New("the enrollment link lacks the server's address or the code")
	}
	return serverURL, code, publicURL, nil
}
