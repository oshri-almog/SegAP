package usb

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// Polling the boards' API (Rc32Manager): per up link, the devices every 5 s and the status every 15 s (5 s while
// someone watches: LuCI's map, later the agent); one call in flight per link. Only while watched does SegAP ask
// the boards to ping their devices (?watch=1): polling in the background must not keep the HaLow network probing.

type boardState struct {
	peer         string
	inFlight     bool
	askedStatus  time.Time
	askedClients time.Time
	status       json.RawMessage
	summary      *Summary
	clients      *Clients
	clientsRaw   json.RawMessage // /api/clients as the board sent it (the agent's telemetry)
	statusAt     time.Time
	clientsAt    time.Time
	lastOK       time.Time
	err          string
	wrongPass    bool
	refusedAt    time.Time // when the board last refused SegAP's login
	refusedPass  string    // the login it refused then
}

// loginRetry is the pause after a refused login, unless SegAP gets another one: a board blocks an address after 5
// refused logins, for longer each time. Its status comes from its USB console meanwhile, which needs no login.
const loginRetry = 5 * time.Minute

func (m *Manager) api(host, serial string) *API {
	return &API{Host: host, Serial: serial, Logins: m.Logins, HTTP: m.HTTP}
}

// pollable: an up link whose board answers at an address (not a router-is-the-router board that hasn't
// answered yet: every call would only wait for its time-out).
func pollable(rt *link) bool {
	return rt != nil && rt.info.Up() && rt.info.Peer != "" && CanonicalIPv4(rt.info.Peer) &&
		!strings.HasPrefix(rt.info.Reason, "no_peer")
}

func (m *Manager) poll(now time.Time) {
	want := map[string]bool{}
	for _, l := range m.cfg.UsbLinks {
		rt := m.links[l.ID]
		if !l.Enabled || !pollable(rt) {
			continue
		}
		want[l.ID] = true
		bs := m.boards[l.ID]
		if bs == nil || bs.peer != rt.info.Peer {
			bs = &boardState{peer: rt.info.Peer}
			m.boards[l.ID] = bs
		}
		if bs.inFlight {
			continue
		}
		fast := now.Before(m.watchUntil)
		every := statusEvery
		if fast {
			every = statusFast
		}
		login := m.Logins.Get(l.Serial)
		refused := !bs.refusedAt.IsZero() && now.Sub(bs.refusedAt) < loginRetry && login.User+":"+login.Pass == bs.refusedPass
		wantStatus := bs.askedStatus.IsZero() || now.Sub(bs.askedStatus) >= every-pollSlack
		wantClients := !refused && (bs.askedClients.IsZero() || now.Sub(bs.askedClients) >= clientsEvery-pollSlack)
		if !wantStatus && !wantClients {
			continue
		}
		if wantStatus {
			bs.askedStatus = now
		}
		if wantClients {
			bs.askedClients = now
		}
		bs.inFlight = true
		api, id, watch, serial := m.api(rt.info.Peer, l.Serial), l.ID, wantClients && fast, l.Serial
		m.Go(func() {
			var st, cl json.RawMessage
			var errS, errC error
			if wantStatus && !refused {
				st, errS = api.Get("/api/status")
			}
			var con json.RawMessage
			var conAt time.Time
			if wantStatus && (refused || loginRefused(errS)) {
				_ = m.withConsole(serial, func(talk talkFunc) error {
					_, raw, err := readStatus(talk)
					if err == nil {
						con, conAt = raw, m.Now()
					}
					return err
				})
			}
			if wantClients && !loginRefused(errS) {
				path := "/api/clients"
				if watch {
					path += "?watch=1"
				}
				cl, errC = api.Get(path)
			}
			m.mu.Lock()
			defer m.mu.Unlock()
			if m.boards[id] != bs {
				return // the link went down meanwhile: don't bring back what was forgotten
			}
			bs.inFlight = false
			at := m.Now()
			note := func(err error) {
				if err == nil {
					bs.err, bs.wrongPass, bs.lastOK = "", false, at
				} else {
					bs.err, bs.wrongPass = err.Error(), IsUnauthorized(err)
				}
			}
			if con != nil {
				bs.status, bs.statusAt, bs.summary = con, conAt, ParseBoardStatus(con).Summarize()
			}
			if loginRefused(errS) || loginRefused(errC) {
				bs.refusedAt, bs.refusedPass = at, login.User+":"+login.Pass
			}
			if wantStatus && !refused {
				note(errS)
				if errS == nil {
					bs.refusedAt = time.Time{}
					bs.status, bs.statusAt, bs.summary = st, at, ParseBoardStatus(st).Summarize()
				}
			}
			if wantClients && !loginRefused(errS) {
				note(errC)
				if errC == nil {
					if c := ParseClients(cl); c != nil {
						bs.clients, bs.clientsRaw, bs.clientsAt = c, cl, at
					}
				}
			}
		})
	}
	for id := range m.boards {
		if !want[id] {
			delete(m.boards, id)
		}
	}
}

// Watch holds fast status and ?watch=1 for seconds (on), or ends it.
func (m *Manager) Watch(on bool, seconds int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.Now()
	if !on {
		m.watchUntil = time.Time{}
		return
	}
	if seconds <= 0 {
		seconds = 60
	}
	if seconds > 600 {
		seconds = 600
	}
	if !now.Before(m.watchUntil) {
		// The first watch fetches both at the next pass, so the boards' pings start and the readings are fresh.
		for _, bs := range m.boards {
			bs.askedStatus, bs.askedClients = time.Time{}, time.Time{}
		}
	}
	if until := now.Add(time.Duration(seconds) * time.Second); until.After(m.watchUntil) {
		m.watchUntil = until
	}
}

// RefreshNow fetches link id's status and devices at the next pass (after changing its settings).
func (m *Manager) RefreshNow(id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if bs := m.boards[id]; bs != nil {
		bs.askedStatus, bs.askedClients, bs.refusedAt = time.Time{}, time.Time{}, time.Time{}
	}
}

// BoardAPI is the API of link id's board, while it can be reached.
func (m *Manager) BoardAPI(id string) (*API, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cfg == nil || m.cfg.UsbLink(id) == nil {
		return nil, fmt.Errorf("there is no USB link %q", id)
	}
	l := m.cfg.UsbLink(id)
	rt := m.links[id]
	switch {
	case !m.active:
		return nil, fmt.Errorf("SegAP is stopped: the board of %s isn't set up", l.Label())
	case rt == nil || !rt.info.Up() || !CanonicalIPv4(rt.info.Peer):
		state := "not set up"
		if rt != nil && rt.info.State != "" {
			state = rt.info.State
			if rt.info.Reason != "" {
				state += " (" + rt.info.Reason + ")"
			}
		}
		return nil, fmt.Errorf("the board of %s can't be reached now: its link is %s", l.Label(), state)
	case strings.HasPrefix(rt.info.Reason, "no_peer"):
		return nil, fmt.Errorf("the board of %s doesn't answer on the link (%s)", l.Label(), rt.info.Reason)
	}
	return m.api(rt.info.Peer, l.Serial), nil
}
