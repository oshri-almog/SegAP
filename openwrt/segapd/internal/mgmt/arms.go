package mgmt

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Pre-signed confirms (server/PROTOCOL.md "Pre-signed confirms", cap node.confirm): right before the server confirms a
// group of changes in order (a network job: the AP, then its stations), it hands segapd the confirms, signed in
// advance under each unit's key with a nonce the unit issued. If no frame at all comes from the server for downMs,
// segapd delivers them itself, in order, stopping at the first one that fails or isn't 2xx, and reports what the units
// answered after the next welcome. segapd can deliver a confirm or not; it can't make, change or replay one. Held in
// memory only (a restart drops them: the changes revert by themselves); the X-HLR-Auth values are never logged.

// Arm limits.
const (
	maxArms         = 8
	maxArmConfirms  = 16
	maxArmEvents    = 8
	armTick         = 250 * time.Millisecond
	armDoneKeep     = 5 * time.Minute
	armEventBodyMax = 65536
	armEventMsgMax  = 400
)

// armReqTimeout is the request timeout an armed confirm is parsed with: its own timeoutMs (at most 60 s) applies.
const armReqTimeout = maxRelayTimeout + 2*time.Second

var confirmPaths = map[string]bool{"/api/config/confirm": true, "/api/fwup/confirm": true}

type arm struct {
	id       string
	down     time.Duration
	valid    time.Duration
	received time.Time
	reqs     []*relayReq
}

// armDone is an arm whose delivery began: how many confirms were sent (for node.confirm.cancel).
type armDone struct {
	delivered int
	until     time.Time
}

type armEvent struct {
	id   string
	text []byte
}

// arms is what segapd holds: the arms not delivered, the deliveries (for cancel), the events waiting for a welcome,
// and when the server's last frame came.
type arms struct {
	mu        sync.Mutex
	held      map[string]*arm
	done      map[string]*armDone
	events    []armEvent
	lastFrame time.Time
	busy      bool // a delivery runs
}

func (s *arms) frame(now time.Time) {
	s.mu.Lock()
	s.lastFrame = now
	s.mu.Unlock()
}

// pingEvery is how often the server must be pinged so that a healthy connection is never silent for an arm's downMs
// (the server pings only every 30 s): a third of the shortest downMs, 0 while nothing is held.
func (s *arms) pingEvery() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	var d time.Duration
	for _, a := range s.held {
		if p := a.down / 3; d == 0 || p < d {
			d = p
		}
	}
	return d
}

// dropAll forgets every arm without sending anything (close code 4001: revoked; the enrollment removed).
func (s *arms) dropAll() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := len(s.held)
	s.held = nil
	s.events = nil
	return n
}

func (s *arms) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.held)
}

// parseArm reads node.confirm.arm's args; every confirm is checked as node.http checks it (its target resolved with
// boards too): an entry node.http would refuse makes the whole arm invalid.
func (a *Agent) parseArm(args map[string]json.RawMessage) (*arm, error) {
	var id string
	if json.Unmarshal(args["armId"], &id) != nil || !idRe.MatchString(id) {
		return nil, invalid("armId must be 1-64 letters, digits or . _ : -")
	}
	down, err := argWhole(args, "downMs", 1000, 60000)
	if err != nil {
		return nil, err
	}
	valid, err := argWhole(args, "validMs", 1000, 120000)
	if err != nil {
		return nil, err
	}
	var list []map[string]json.RawMessage
	if json.Unmarshal(args["confirms"], &list) != nil {
		return nil, invalid("confirms must be a list of node.http args")
	}
	if len(list) < 1 || len(list) > maxArmConfirms {
		return nil, invalid("confirms must hold 1-%d entries", maxArmConfirms)
	}
	ar := &arm{id: id, down: time.Duration(down) * time.Millisecond, valid: time.Duration(valid) * time.Millisecond}
	boards := a.Host.RelayBoards()
	for i, c := range list {
		r, err := parseArmedConfirm(c, boards)
		if err != nil {
			return nil, invalid("confirms[%d]: %s", i, asOpError(err).Message)
		}
		ar.reqs = append(ar.reqs, r)
	}
	return ar, nil
}

// parseArmedConfirm checks one confirm: a node.http POST to a confirm path, signed, without auth, dangerous or a body.
func parseArmedConfirm(c map[string]json.RawMessage, boards []usb.RelayBoard) (*relayReq, error) {
	if c == nil {
		return nil, invalid("not an object")
	}
	var method string
	if json.Unmarshal(c["method"], &method) != nil || method != "POST" {
		return nil, invalid("method must be POST")
	}
	var path string
	_ = json.Unmarshal(c["path"], &path)
	if !confirmPaths[path] {
		return nil, invalid("path must be /api/config/confirm or /api/fwup/confirm")
	}
	for _, k := range []string{"auth", "dangerous", "bodyBlob"} {
		if raw, ok := c[k]; ok && strings.TrimSpace(string(raw)) != "null" {
			return nil, invalid("%s isn't allowed in a confirm", k)
		}
	}
	if raw, ok := c["body"]; ok && strings.TrimSpace(string(raw)) != "null" {
		var b string
		if json.Unmarshal(raw, &b) != nil || b != "" {
			return nil, invalid("a confirm has no body")
		}
	}
	r, err := parseRelay(c, armReqTimeout)
	if err != nil {
		return nil, err
	}
	if r.authHeader == "" {
		return nil, invalid("a confirm must carry %s", AuthHeader)
	}
	if _, err := resolveTarget(r, boards); err != nil {
		return nil, err
	}
	return r, nil
}

// confirmArm is node.confirm.arm.
func (a *Agent) confirmArm(args map[string]json.RawMessage) outcome {
	ar, err := a.parseArm(args)
	if err != nil {
		return outcome{err: err}
	}
	ar.received = a.Now()
	s := &a.arms
	s.mu.Lock()
	if s.held == nil {
		s.held = map[string]*arm{}
	}
	if _, ok := s.held[ar.id]; !ok && len(s.held) >= maxArms {
		s.mu.Unlock()
		return outcome{err: &OpError{Code: CodeBusy, Message: fmt.Sprintf("this "+config.DeviceWord+" holds %d arms already", maxArms)}}
	}
	s.held[ar.id] = ar
	s.mu.Unlock()
	a.Logf("mgmt: holding %d pre-signed confirm(s) (%s) for %d s", len(ar.reqs), ar.id, int(ar.valid/time.Second))
	return outcome{data: map[string]any{"armId": ar.id, "armed": len(ar.reqs)}}
}

// confirmCancel is node.confirm.cancel.
func (a *Agent) confirmCancel(args map[string]json.RawMessage) outcome {
	var id string
	if json.Unmarshal(args["armId"], &id) != nil || !idRe.MatchString(id) {
		return outcome{err: invalid("armId must be 1-64 letters, digits or . _ : -")}
	}
	s := &a.arms
	s.mu.Lock()
	defer s.mu.Unlock()
	if ar := s.held[id]; ar != nil && a.Now().Sub(ar.received) < ar.valid {
		delete(s.held, id)
		return outcome{data: map[string]any{"cancelled": true}}
	}
	if d := s.done[id]; d != nil {
		return outcome{data: map[string]any{"cancelled": false, "delivered": d.delivered}}
	}
	return outcome{data: map[string]any{"cancelled": false, "delivered": nil}}
}

// armLoop watches the arms: one whose validMs is over is dropped; when the server has been silent for an arm's downMs
// the arms are delivered (one after the other, oldest first). It also sweeps the idle firmware images.
func (a *Agent) armLoop(stop <-chan struct{}) {
	t := time.NewTicker(armTick)
	defer t.Stop()
	sweep := a.Now()
	for {
		select {
		case <-t.C:
		case <-stop:
			return
		}
		now := a.Now()
		if now.Sub(sweep) >= 30*time.Second {
			sweep = now
			a.blobs.Sweep()
		}
		if due := a.arms.due(now); len(due) > 0 {
			// The connection that went silent: the welcomed one now (a welcome counts as a frame, so a connection
			// welcomed since the last frame would have made the arms not due). Only that one is closed afterwards.
			a.deliverArms(due, a.welcomedSession())
		}
	}
}

// due drops the arms past their validity and takes out those to deliver now (marking them delivering).
func (s *arms) due(now time.Time) []*arm {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, d := range s.done {
		if now.After(d.until) {
			delete(s.done, id)
		}
	}
	if s.busy {
		return nil
	}
	var out []*arm
	for id, ar := range s.held {
		if now.Sub(ar.received) >= ar.valid {
			delete(s.held, id)
			continue
		}
		if !s.lastFrame.IsZero() && now.Sub(s.lastFrame) >= ar.down {
			out = append(out, ar)
		}
	}
	if len(out) == 0 {
		return nil
	}
	sort.Slice(out, func(i, j int) bool { return out[i].received.Before(out[j].received) })
	if s.done == nil {
		s.done = map[string]*armDone{}
	}
	for _, ar := range out {
		delete(s.held, ar.id)
		s.done[ar.id] = &armDone{until: now.Add(armDoneKeep)}
	}
	s.busy = true
	return out
}

// deliverArms delivers each arm, then treats the silent connection (silent, nil if none was open) as dead: closed,
// reconnected as usual. A connection welcomed during the delivery is left alone.
func (a *Agent) deliverArms(list []*arm, silent *session) {
	defer func() {
		a.arms.mu.Lock()
		a.arms.busy = false
		a.arms.mu.Unlock()
	}()
	for _, ar := range list {
		a.Logf("mgmt: the server was silent for %d s: delivering %d pre-signed confirm(s) (%s)", int(ar.down/time.Second), len(ar.reqs), ar.id)
		results := []map[string]any{}
		for i, r := range ar.reqs {
			if a.Now().Sub(ar.received) >= ar.valid {
				break // its nonces are about to expire: the rest would be refused anyway
			}
			data, err := a.relay(r)
			a.arms.mu.Lock()
			if d := a.arms.done[ar.id]; d != nil {
				d.delivered = i + 1
			}
			a.arms.mu.Unlock()
			if err != nil {
				oe := asOpError(err)
				results = append(results, map[string]any{"index": i, "status": nil, "error": map[string]any{"code": oe.Code, "message": clip(oe.Message, armEventMsgMax)}})
				a.Logf("mgmt: pre-signed confirm %d of %s: %s", i+1, ar.id, oe.Code)
				break
			}
			status, _ := data["status"].(int)
			res := map[string]any{"index": i, "status": status, "headers": data["headers"]}
			if b, ok := data["body"].(string); ok {
				res["body"] = clip(b, armEventBodyMax)
			} else if b, ok := data["bodyB64"].(string); ok {
				res["bodyB64"] = b
			}
			results = append(results, res)
			a.Logf("mgmt: pre-signed confirm %d of %s: HTTP %d", i+1, ar.id, status)
			if status < 200 || status >= 300 {
				break
			}
		}
		a.queueArmEvent(ar.id, Evt(a.Now().UnixMilli(), "node.confirm.delivered", map[string]any{"armId": ar.id, "reason": "silent", "results": results}))
	}
	if silent != nil {
		silent.conn.CloseNow()
	}
}

// queueArmEvent keeps a node.confirm.delivered for the next welcome: the newest per arm, at most maxArmEvents.
func (a *Agent) queueArmEvent(id string, text []byte) {
	s := &a.arms
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := s.events[:0:0]
	for _, e := range s.events {
		if e.id != id {
			kept = append(kept, e)
		}
	}
	kept = append(kept, armEvent{id: id, text: text})
	if len(kept) > maxArmEvents {
		kept = kept[len(kept)-maxArmEvents:]
	}
	s.events = kept
}

// flushArmEvents sends the deliveries' events after a welcome; each is forgotten once sent.
func (a *Agent) flushArmEvents(ses *session) {
	s := &a.arms
	s.mu.Lock()
	list := append([]armEvent{}, s.events...)
	s.mu.Unlock()
	for _, e := range list {
		if ses.send(e.text) != nil {
			return
		}
		s.mu.Lock()
		for i, x := range s.events {
			if x.id == e.id && string(x.text) == string(e.text) {
				s.events = append(s.events[:i], s.events[i+1:]...)
				break
			}
		}
		s.mu.Unlock()
		a.Logf("mgmt: reported the pre-signed confirms delivered (%s)", e.id)
	}
}
