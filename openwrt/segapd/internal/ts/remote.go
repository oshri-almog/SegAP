package ts

import (
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// The management server's Tailscale requests (P5): ts.authkey logs a network's node in with a one-off key and
// answers only once the login has finished (the server revokes the key as soon as it hears back), ts.logout signs
// it out. The key is never logged, never on a command line, never in an answer or an error.

// LoginError is a refusal with the agent protocol's error code: invalid, unavailable, failed or timeout.
type LoginError struct {
	Code    string
	Message string
}

func (e *LoginError) Error() string { return e.Message }

var keyInText = regexp.MustCompile(`tskey-[A-Za-z0-9_-]+`)

// Redact removes auth keys (and key itself, however it appears) from text.
func Redact(text, key string) string {
	if key = strings.TrimSpace(key); key != "" {
		text = strings.ReplaceAll(text, key, "tskey-…")
	}
	return keyInText.ReplaceAllString(text, "tskey-…")
}

// loginWait is how often the key login's progress is looked at.
const loginWait = time.Second

// AuthKeyLogin signs group id's node in with key and waits until the login has finished: the node's state then
// (Running, or NeedsMachineAuth when the tailnet wants an admin's approval). A node signed in already answers its
// state at once without using the key. An interactive login waiting for its link is replaced. Gives up at until.
// hostname (the server's machine name, server/NODE-NAMING.md; "" or not valid: none) becomes the node's name from now
// on: the login uses it, and a node signed in already takes it with its next settings.
func (m *Manager) AuthKeyLogin(id, key, hostname string, until time.Time) (string, error) {
	key = strings.TrimSpace(key)
	if !authKeyRe.MatchString(key) {
		return "", &LoginError{"invalid", "that is not a Tailscale auth key (tskey-...)"}
	}
	m.mu.Lock()
	n := m.nodes[id]
	var problem string
	switch {
	case !m.active:
		problem = "SegAP is stopped: the network's Tailscale node isn't running"
	case m.bin == nil:
		problem = "Tailscale isn't installed on the " + config.DeviceWord + " (install it to SegAP storage, or the " + config.DeviceWord + "'s tailscale package)"
	case n == nil:
		problem = "this network's Tailscale node isn't running yet"
	case n.logout:
		problem = "this network's Tailscale node is being signed out"
	case n.refused != "":
		problem = n.refused
	case m.usableBin() == nil:
		problem = "the Tailscale binary can't be used yet"
		if m.bin.Error != "" {
			problem = m.bin.Error
		}
	case n.pid == 0 || !isNode(m.Sys, n.pid, m.Paths.daemonSocket(n.id)):
		problem = "this network's Tailscale node isn't running yet"
	}
	if problem != "" {
		m.mu.Unlock()
		return "", &LoginError{"unavailable", problem}
	}
	if err := m.keepHostnameLocked(id, hostname); err != nil {
		m.Logf("tailscale %s: can't keep its name %s: %v", id, hostname, err)
	}
	if st := n.st; st != nil && m.Now().Sub(n.stAt) < StaleAfter && (st.BackendState == "Running" || st.BackendState == "NeedsMachineAuth") {
		m.mu.Unlock()
		return st.BackendState, nil
	}
	m.mu.Unlock()

	if err := m.AuthKey(id, key); err != nil {
		code := "failed"
		if errors.Is(err, errNoNode) || strings.Contains(err.Error(), "isn't running yet") {
			code = "unavailable"
		}
		return "", &LoginError{code, Redact(err.Error(), key)}
	}
	m.mu.Lock()
	upPid, sock, out := n.upPid, n.spec.Socket, n.spec.RunDir+"/up.json"
	m.mu.Unlock()

	ended := 0
	for {
		state := ""
		if data, err := m.Local.Get(sock, "/localapi/v0/status?peers=false"); err == nil {
			if st, err := ParseStatus(data); err == nil {
				state = st.BackendState
				if state == "Running" || state == "NeedsMachineAuth" {
					m.mu.Lock()
					if m.nodes[id] == n {
						n.st, n.stAt, n.probeErr = st, m.Now(), ""
						if st.Self != nil && st.Self.ID != "" {
							n.nodeID = st.Self.ID
						}
						n.probeAt = time.Time{} // the next pass reads the prefs and sets the node up
					}
					m.mu.Unlock()
					m.Logf("tailscale %s: signed in with the auth key (%s)", id, state)
					return state, nil
				}
			}
		}
		m.mu.Lock()
		current := m.nodes[id] == n && !n.logout && n.upPid == upPid
		alive := current && upPid > 0 && isNode(m.Sys, upPid, sock)
		m.mu.Unlock()
		if !current {
			return "", &LoginError{"failed", "the node restarted while it was signing in: try again"}
		}
		if !alive {
			// `tailscale up` has ended: the state is looked at once more, a second later.
			if ended++; ended > 1 {
				msg := loginFailure(m.readText(out), key, state)
				m.Logf("tailscale %s: the key login failed: %s", id, msg)
				return "", &LoginError{"failed", msg}
			}
		}
		if !m.Now().Before(until) {
			return "", &LoginError{"timeout", "the Tailscale login did not finish in time (the node is " + orUnknown(state) + ")"}
		}
		m.sleep(loginWait)
	}
}

func orUnknown(s string) string {
	if s == "" {
		return "not answering"
	}
	return s
}

func (m *Manager) readText(path string) string {
	data, err := m.Sys.ReadFile(path)
	if err != nil {
		return ""
	}
	if len(data) > 4096 {
		data = data[len(data)-4096:]
	}
	return string(data)
}

// loginFailure is why `tailscale up --auth-key` didn't sign the node in: its last lines (keys removed).
func loginFailure(out, key, state string) string {
	var lines []string
	for _, l := range strings.Split(strings.TrimSpace(out), "\n") {
		if l = strings.TrimSpace(l); l != "" {
			lines = append(lines, l)
		}
	}
	if len(lines) > 3 {
		lines = lines[len(lines)-3:]
	}
	msg := Redact(strings.Join(lines, "; "), key)
	if len(msg) > 300 {
		msg = msg[:300]
	}
	if msg == "" {
		return "Tailscale did not sign the node in (it is " + orUnknown(state) + ")"
	}
	return "Tailscale refused the login: " + msg
}

// LogoutWait signs group id's node out (Logout) and waits, until at the latest, for the sign-out to finish (the
// node and its state are gone; a network that still wants a node gets a new one, needing a login). It returns the
// node's Tailscale node ID when it was known, for the server to delete the device from the tailnet.
func (m *Manager) LogoutWait(id string, until time.Time) (string, error) {
	m.mu.Lock()
	var nodeID string
	if n := m.nodes[id]; n != nil {
		nodeID = n.nodeID
	}
	m.mu.Unlock()
	if err := m.Logout(id); err != nil {
		return nodeID, err
	}
	m.mu.Lock()
	n := m.nodes[id]
	m.mu.Unlock()
	for m.Now().Before(until) {
		m.mu.Lock()
		done := m.nodes[id] != n
		m.mu.Unlock()
		if done {
			break
		}
		m.sleep(500 * time.Millisecond)
	}
	return nodeID, nil
}

// ErrNoNode reports a network without a node to sign out.
func ErrNoNode(err error) bool { return errors.Is(err, errNoNode) }
