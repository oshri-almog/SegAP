package ts

import (
	"regexp"
	"strings"
)

// The network nodes' machine names (server/NODE-NAMING.md): ts.authkey may carry the name the server wants
// ("segap-gl-mt1300-7c33-home"). The node logs in with it and keeps it, in a file beside its slot
// (/etc/segap/ts/<id>/hostname), for its later logins and settings, so a restart doesn't go back to the name the
// config makes (segap-<network>). It goes with the node's state (a sign-out, gc).

var hostnameRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

// ValidHostname reports whether h can be a node's name: a-z, 0-9 and '-', 1-63 characters, no '-' first or last.
func ValidHostname(h string) bool { return hostnameRe.MatchString(h) }

func (m *Manager) hostnameFile(id string) string { return m.Paths.FlashDir + "/" + id + "/hostname" }

// nodeHostname is the name network id's node keeps ("": the config's). Read from flash once. Locked.
func (m *Manager) nodeHostname(id string) string {
	if h, ok := m.hostnames[id]; ok {
		return h
	}
	h := ""
	if data, err := m.Sys.ReadFile(m.hostnameFile(id)); err == nil && ValidHostname(strings.TrimSpace(string(data))) {
		h = strings.TrimSpace(string(data))
	}
	if m.hostnames == nil {
		m.hostnames = map[string]string{}
	}
	m.hostnames[id] = h
	return h
}

// keepHostnameLocked makes h network id's node name from now on (a name that isn't valid: nothing). Locked.
func (m *Manager) keepHostnameLocked(id, h string) error {
	if !ValidHostname(h) || m.nodeHostname(id) == h {
		return nil
	}
	if err := m.Sys.WriteFile(m.hostnameFile(id), []byte(h+"\n")); err != nil {
		return err
	}
	m.hostnames[id] = h
	if n := m.nodes[id]; n != nil {
		n.spec.Hostname = h
	}
	m.Logf("tailscale %s: its node is named %s (the management server's name)", id, h)
	return nil
}
