package usb

import (
	"encoding/json"
	"sort"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// What the management agent (P5) reads of the USB part: the links with their boards' raw answers (telemetry
// rc32[]), the boards node.http may reach, and the serials on USB (rc32.attached / rc32.detached).

// LinkTelemetry is one configured link as the agent reports it (the app's Telemetry.Rc32Link).
type LinkTelemetry struct {
	ID      string
	Serial  string
	Name    string
	Mode    string
	Enabled bool
	Iface   string
	Peer    string // the board's address on the link
	OwnIP   string // the router's own address on the link
	Up      bool
	Error   string // why it isn't up, or the board API's last error
	// The board's raw /api/status and /api/clients, and when they were read (unix ms; 0: never).
	Status    json.RawMessage
	StatusAt  int64
	Clients   json.RawMessage
	ClientsAt int64
}

// LinkTelemetry lists cfg's links (the running config's, else the file's).
func (m *Manager) LinkTelemetry(cfg *config.Config) []LinkTelemetry {
	m.mu.Lock()
	defer m.mu.Unlock()
	if cfg == nil {
		cfg = m.cfg
	}
	out := []LinkTelemetry{}
	if cfg == nil {
		return out
	}
	for _, l := range cfg.UsbLinks {
		t := LinkTelemetry{ID: l.ID, Serial: l.Serial, Name: l.Name, Mode: l.Mode, Enabled: l.Enabled}
		rt := m.links[l.ID]
		switch {
		case !l.Enabled:
			t.Error = "switched off"
		case !m.active:
			t.Error = "SegAP is stopped"
		case rt == nil:
			t.Error = "not running"
		default:
			t.Iface, t.Peer, t.OwnIP = rt.info.Iface, rt.info.Peer, rt.info.IP
			t.Up = rt.info.Up() && rt.info.Peer != ""
			if !t.Up {
				t.Error = rt.info.State
				if rt.info.Reason != "" {
					t.Error = rt.info.Reason
				}
			}
		}
		if bs := m.boards[l.ID]; bs != nil {
			if bs.err != "" {
				t.Error = bs.err
			}
			if bs.status != nil {
				t.Status, t.StatusAt = bs.status, bs.statusAt.UnixMilli()
			}
			if bs.clientsRaw != nil {
				t.Clients, t.ClientsAt = bs.clientsRaw, bs.clientsAt.UnixMilli()
			}
		}
		out = append(out, t)
	}
	return out
}

// RelayBoard is a board on one of the router's USB links as node.http's allowlist sees it (the app's
// NodeHttp.Board).
type RelayBoard struct {
	LinkID  string
	Serial  string
	Up      bool   // the link is up and the board's address known
	Peer    string // the board's address on the link
	OwnIP   string // the router's own address on the link: never a target
	Subnet  string // the link's own subnet (CIDR)
	Remotes []string
	// Listed are the addresses in the board's last /api/clients (its units and devices).
	Listed []string
}

// RelayBoards are the enabled links' boards.
func (m *Manager) RelayBoards() []RelayBoard {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []RelayBoard
	if m.cfg == nil || !m.active {
		return out
	}
	for _, l := range m.cfg.UsbLinks {
		if !l.Enabled {
			continue
		}
		b := RelayBoard{LinkID: l.ID, Serial: l.Serial, Remotes: append([]string{}, l.RemoteSubnets...)}
		if rt := m.links[l.ID]; rt != nil {
			b.Peer, b.OwnIP, b.Subnet = rt.info.Peer, rt.info.IP, rt.info.Subnet
			b.Up = rt.info.Up() && CanonicalIPv4(rt.info.Peer)
			if len(rt.info.Remotes) > 0 {
				b.Remotes = append([]string{}, rt.info.Remotes...)
			}
		}
		if b.Subnet == "" && l.IsPhoneRouter() {
			b.Subnet = l.CIDR()
		}
		if bs := m.boards[l.ID]; bs != nil && bs.clients != nil {
			seen := map[string]bool{}
			for _, u := range bs.clients.Units {
				if u.IP != "" && !seen[u.IP] {
					seen[u.IP] = true
					b.Listed = append(b.Listed, u.IP)
				}
			}
			for _, d := range bs.clients.Devices {
				if d.IP != "" && !seen[d.IP] {
					seen[d.IP] = true
					b.Listed = append(b.Listed, d.IP)
				}
			}
		}
		out = append(out, b)
	}
	return out
}

// BoardSerials are the serials of the HaLow boards on USB now, sorted.
func (m *Manager) BoardSerials() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []string{}
	for _, b := range m.scan.Boards {
		if b.Serial != "" {
			out = append(out, b.Serial)
		}
	}
	sort.Strings(out)
	return out
}
