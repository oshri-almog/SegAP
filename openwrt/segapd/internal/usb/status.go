package usb

import (
	"encoding/json"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// Status is the USB part of `segapd ctl status` and all of `usb_status`.
type Status struct {
	Running   bool           `json:"running"`
	Links     []LinkStatus   `json:"links"`
	Boards    []BoardInfo    `json:"boards"`
	Devices   []RemoteDevice `json:"devices"` // "via HaLow": the HaLow networks' devices, each once
	Tethering *TetherInfo    `json:"tethering,omitempty"`
	Watching  bool           `json:"watching"`
}

// LinkStatus is one configured link (the app's USBLINK line, plus its board).
type LinkStatus struct {
	ID      string     `json:"id"`
	Name    string     `json:"name"`
	Serial  string     `json:"serial"`
	Mode    string     `json:"mode"`
	Enabled bool       `json:"enabled"`
	State   string     `json:"state"` // stopped, absent, starting, up, noaddr, error
	Reason  string     `json:"reason,omitempty"`
	Iface   string     `json:"iface,omitempty"`
	IP      string     `json:"ip,omitempty"`
	Prefix  int        `json:"prefix,omitempty"`
	Peer    string     `json:"peer,omitempty"`
	Subnet  string     `json:"subnet,omitempty"`
	Remotes []string   `json:"remotes,omitempty"`
	Skipped []string   `json:"skippedRemotes,omitempty"`
	Inet    *bool      `json:"inet"` // an internet source: the board reaches the internet; null: not one
	Table   int        `json:"table,omitempty"`
	Fw      string     `json:"fw,omitempty"`
	Board   *BoardView `json:"board,omitempty"`
	Op      string     `json:"op,omitempty"`
	OpError string     `json:"opError,omitempty"`
}

// BoardView is what SegAP last heard from a link's board over its API.
type BoardView struct {
	Summary       *Summary        `json:"summary,omitempty"`
	Status        json.RawMessage `json:"status,omitempty"` // /api/status as the board sent it
	Units         []Unit          `json:"units,omitempty"`  // the HaLow units it sees (itself first)
	Devices       int             `json:"devices"`
	Error         string          `json:"error,omitempty"` // the last call failed
	WrongPassword bool            `json:"wrongPassword,omitempty"`
	StatusAt      int64           `json:"statusAt,omitempty"` // unix seconds
	ClientsAt     int64           `json:"clientsAt,omitempty"`
	LastOK        int64           `json:"lastOk,omitempty"`
}

// BoardInfo is a board on USB.
type BoardInfo struct {
	Board
	Networking bool       `json:"networking"`
	LinkID     string     `json:"linkId,omitempty"`
	Probe      *ProbeView `json:"probe,omitempty"`
	Op         string     `json:"op,omitempty"`
	OpError    string     `json:"opError,omitempty"`
}

// ProbeView is a board's status read over its console (boards without a link, or without USB networking).
type ProbeView struct {
	Summary *Summary        `json:"summary,omitempty"`
	Status  json.RawMessage `json:"status,omitempty"`
	Error   string          `json:"error,omitempty"`
	Busy    bool            `json:"busy,omitempty"`
}

// TetherInfo is GL's USB tethering as SegAP last saw it.
type TetherInfo struct {
	Ifname   string `json:"ifname"`
	Disabled bool   `json:"disabled"`
	BySegap  bool   `json:"bySegap"` // SegAP turned it off
}

func unix(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.Unix()
}

// Status is the USB part's state for cfg (the config in the file: links show even while SegAP is stopped).
func (m *Manager) Status(cfg *config.Config) Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	st := Status{Running: m.active, Links: []LinkStatus{}, Boards: []BoardInfo{}, Devices: []RemoteDevice{},
		Watching: m.Now().Before(m.watchUntil)}
	if cfg == nil {
		cfg = m.cfg
	}
	opOf := func(key string) (string, string) {
		if o := m.ops[key]; o != nil {
			if o.Busy {
				return o.Message, ""
			}
			return "", o.Err
		}
		return "", ""
	}
	var perLink []struct {
		ID      string
		Clients *Clients
	}
	if cfg != nil {
		for _, l := range cfg.UsbLinks {
			ls := LinkStatus{ID: l.ID, Name: l.Name, Serial: l.Serial, Mode: l.Mode, Enabled: l.Enabled, State: "stopped"}
			if rt := m.links[l.ID]; m.active && rt != nil {
				i := rt.info
				ls.State, ls.Reason, ls.Iface, ls.IP, ls.Prefix, ls.Peer = i.State, i.Reason, i.Iface, i.IP, i.Prefix, i.Peer
				ls.Subnet, ls.Remotes, ls.Skipped, ls.Table = i.Subnet, i.Remotes, rt.skipped, i.Table
				if l.Mode == config.ModeRC32Router && l.InternetSource && l.Enabled {
					inet := i.Inet
					ls.Inet = &inet
				}
			}
			if b := m.scan.Board(l.Serial); b != nil {
				ls.Fw = b.Fw
			}
			if bs := m.boards[l.ID]; bs != nil {
				v := &BoardView{Summary: bs.summary, Status: bs.status, Error: bs.err, WrongPassword: bs.wrongPass,
					StatusAt: unix(bs.statusAt), ClientsAt: unix(bs.clientsAt), LastOK: unix(bs.lastOK)}
				if bs.clients != nil {
					v.Units, v.Devices = bs.clients.Units, len(bs.clients.Devices)
					perLink = append(perLink, struct {
						ID      string
						Clients *Clients
					}{l.ID, bs.clients})
				}
				ls.Board = v
			}
			ls.Op, ls.OpError = opOf(l.ID)
			st.Links = append(st.Links, ls)
		}
	}
	var hostMACs []string
	for _, b := range m.scan.Boards {
		bi := BoardInfo{Board: b, Networking: b.Networking()}
		if cfg != nil {
			if l := cfg.UsbLinkBySerial(b.Serial); l != nil {
				bi.LinkID = l.ID
			}
		}
		if p := m.probes[b.Serial]; p != nil {
			bi.Probe = &ProbeView{Summary: p.status.Summarize(), Status: p.raw, Error: p.err, Busy: p.inFlight}
		}
		bi.Op, bi.OpError = opOf(b.Serial)
		if b.MAC != "" {
			hostMACs = append(hostMACs, b.MAC)
		}
		st.Boards = append(st.Boards, bi)
	}
	st.Devices = MergeDevices(perLink, hostMACs)
	if t := m.lastTether; t != nil {
		st.Tethering = &TetherInfo{Ifname: t.Ifname, Disabled: t.Disabled, BySegap: t.Marker}
	}
	return st
}

// OfflineStatus is the status without the daemon: the boards on USB, every link stopped.
func OfflineStatus(s system.System, cfg *config.Config) Status {
	return New(s, DefaultPaths(), nil).Offline(cfg)
}

// Offline is OfflineStatus for a manager made without a daemon.
func (m *Manager) Offline(cfg *config.Config) Status {
	m.scan = m.scanUSB()
	return m.Status(cfg)
}
