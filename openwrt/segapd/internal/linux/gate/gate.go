// Package gate decides which methods of the local API a logged-in person may call, and hides the passwords in what
// comes back. The web page and the USB console both go through it, so they can't drift apart (PI-DESIGN.md 9.2,
// PI-USERS-DESIGN.md 4).
//
//	gate.go     Call and Keep, the codes of the errors
//	methods.go  the methods and their arguments: what isn't there is refused
//	args.go     the check of the arguments
//	secrets.go  hiding secrets in answers, and putting stored ones back in the place of a mask
package gate

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Limits of one gate. The web page and the console each have a gate of their own, so that one can't fill up the other.
const (
	MaxCalls  = 4         // at the same time
	maxWrites = 2         // of them, those that change something: a slow one leaves room for the status
	MaxAnswer = 512 << 10 // bytes of an answer's JSON
	slotWait  = 15 * time.Second
	// secretsWait: an apply can hold the config for a minute. The passwords seen before must do then.
	secretsWait = 300 * time.Millisecond
)

// The codes of an Error. A refusal of segapd or the management agent can have another one ("conflict", "failed"...).
const (
	CodeNotAllowed = "not_allowed"    // no method a person may call
	CodeUnknown    = "unknown_method" // allowed, but this segapd doesn't have it
	CodeInvalid    = "invalid"
	CodeConflict   = "conflict" // the settings changed since baseRev; Details has the present ones
	CodeBusy       = "busy"
	CodeTooLate    = "too_late" // the change to keep was rolled back
	CodeTooLarge   = "too_large"
	CodeFailed     = "failed"
)

// Error is a refusal: a code for programs, a sentence for people, and maybe details. No secret is in it.
type Error struct {
	Code    string          `json:"code"`
	Message string          `json:"message"`
	Details json.RawMessage `json:"details,omitempty"`
}

func (e *Error) Error() string { return e.Message }

// Options are what a gate works on.
type Options struct {
	// Handle runs a method of the local API (daemon.Daemon.Handle).
	Handle func(method string, params json.RawMessage) (any, error)
	// Keep confirms the change with id (apply.Controller.ConfirmID).
	Keep func(id string) error
}

// Gate is safe for use by several goroutines.
type Gate struct {
	o             Options
	calls, writes chan struct{}
	keeps         chan struct{}
	known         vault
	reading       chan struct{} // one look at the config's passwords at a time
}

// New makes a gate.
func New(o Options) *Gate {
	return &Gate{o: o, calls: make(chan struct{}, MaxCalls), writes: make(chan struct{}, maxWrites),
		keeps: make(chan struct{}, 1), reading: make(chan struct{}, 1)}
}

// enter waits for a free place; leave gives it back.
func enter(ctx context.Context, places chan struct{}) (leave func(), err *Error) {
	t := time.NewTimer(slotWait)
	defer t.Stop()
	select {
	case places <- struct{}{}:
		return func() { <-places }, nil
	case <-ctx.Done():
	case <-t.C:
	}
	return nil, &Error{Code: CodeBusy, Message: "SegAP is still busy with other requests: try again in a moment"}
}

// Call runs a method for a logged-in person. ctx only ends the wait for a free place: what has begun is finished.
func (g *Gate) Call(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, *Error) {
	m, ok := methods[method]
	if !ok {
		return nil, &Error{Code: CodeNotAllowed, Message: "This can't be done from here"}
	}
	args, err := parseArgs(params)
	if err != nil {
		return nil, invalid("%s", err)
	}
	if m.write {
		leave, err := enter(ctx, g.writes)
		if err != nil {
			return nil, err
		}
		defer leave()
	}
	leave, busy := enter(ctx, g.calls)
	if busy != nil {
		return nil, busy
	}
	defer leave()
	return g.run(method, m, args)
}

func (g *Gate) run(method string, m rule, args map[string]any) (json.RawMessage, *Error) {
	// What the settings hold now: for the masks, and for keys that segapd doesn't know but keeps.
	var stored config
	if m.config {
		stored = g.config()
	}
	if rev, ok := args["baseRev"].(string); ok && stored.rev != "" && rev != stored.rev {
		// The masks stand for the passwords of the revision the page has, not for newer ones.
		return nil, g.failure(&apply.RemoteError{Code: CodeConflict, Message: "The settings changed since you opened them",
			Details: map[string]any{"config": stored.tree, "rev": stored.rev}}, nil)
	}
	if err := m.args.check("", args, stored.near(args)); err != nil {
		return nil, invalid("%s: %s", method, err)
	}
	if method == "board_set" {
		if done, err := g.unmaskBoard(args); done != nil || err != nil {
			return done, err
		}
	}
	if err := unmask("", args, stored.near(args)); err != nil {
		return nil, invalid("%s", err)
	}
	own := secretsOf(args)
	g.known.add(own...)

	res, err := g.o.Handle(method, encode(args))
	if err != nil {
		g.refresh()
		return nil, g.failure(err, own)
	}
	tree, err := treeOf(res)
	if err != nil {
		return nil, g.failure(err, own)
	}
	switch method {
	case "secret_get": // the one answer with a password
		o, _ := tree.(map[string]any)
		secret, _ := o["secret"].(string)
		g.known.add(secret)
		return encode(map[string]any{"secret": secret}), nil
	case "config_get":
		o, _ := tree.(map[string]any)
		g.known.add(secretsOf(o["config"])...)
	case "apply":
		tree = g.applied(tree)
	default:
		if !m.config {
			g.refresh()
		}
	}
	out := encode(g.hide(tree, plainPart(method, args), own))
	if len(out) > MaxAnswer {
		return nil, &Error{Code: CodeTooLarge, Message: "The answer is too long"}
	}
	return out, nil
}

// applied is apply's answer for a person: the confirm token becomes the change's id, for Keep, and the new revision
// comes along, for the next change.
func (g *Gate) applied(tree any) any {
	o, _ := tree.(map[string]any)
	token, _ := o["token"].(string)
	delete(o, "token")
	if token == "" {
		return tree
	}
	g.known.add(token)
	id := ChangeID(token)
	o["id"] = id
	c := g.config()
	// Only if the change still is the last one: with another's revision the next save would undo that one unseen.
	if st, err := g.o.Handle("status", nil); err == nil {
		t, _ := treeOf(st)
		s, _ := t.(map[string]any)
		if p, _ := s["pending"].(map[string]any); p != nil && p["id"] == id && c.rev != "" {
			o["rev"] = c.rev
		}
	}
	return tree
}

// ChangeID is the id the status gives a change that waits for its confirm (apply.Controller.Pending), made from its
// token.
func ChangeID(token string) string {
	h := sha256.Sum256([]byte("segap pending " + token))
	return hex.EncodeToString(h[:8])
}

var idRe = regexp.MustCompile(`^[0-9a-f]{1,64}$`)

// Keep confirms the change that the status' pending names.
func (g *Gate) Keep(ctx context.Context, id string) *Error {
	if !idRe.MatchString(id) {
		return invalid("keep needs the change's {id}")
	}
	// Not one of the calls: it must get through when those wait for something.
	leave, busy := enter(ctx, g.keeps)
	if busy != nil {
		return busy
	}
	defer leave()
	if err := g.o.Keep(id); err != nil {
		g.refresh()
		return g.failure(err, nil)
	}
	return nil
}

// plainErrors are errors of segapd without a code of their own, by how they begin.
var plainErrors = []struct{ start, code string }{
	{"unknown method ", CodeUnknown},
	{"too late: ", CodeTooLate},
	{"unknown change", CodeInvalid},
	{"new settings are waiting for confirmation", CodeBusy},
	{"wait until the board has finished", CodeBusy},
	{"bad params", CodeInvalid},
}

var codeRe = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)

// failure is err for a person: with a code, and without secrets.
func (g *Gate) failure(err error, own []string) *Error {
	out := &Error{Code: CodeFailed, Message: g.known.text(err.Error(), own, false)}
	var re *apply.RemoteError
	var pe *usb.PairError
	switch {
	case errors.As(err, &re):
		out.Code = re.Code
		if re.Details != nil {
			if tree, err := treeOf(re.Details); err == nil {
				if o, ok := tree.(map[string]any); ok {
					g.known.add(secretsOf(o["config"])...)
				}
				if d := encode(g.hide(tree, "config", own)); len(d) <= MaxAnswer {
					out.Details = d
				}
			}
		}
	case errors.As(err, &pe):
		out.Code = pe.Code
	default:
		for _, p := range plainErrors {
			if strings.HasPrefix(err.Error(), p.start) {
				out.Code = p.code
			}
		}
	}
	if !codeRe.MatchString(out.Code) {
		out.Code = CodeFailed
	}
	if out.Code == CodeUnknown {
		out.Message = "This version of SegAP doesn't have that"
	}
	return out
}

// config is what the settings hold now.
type config struct {
	tree map[string]any // nil: they can't be read
	rev  string
}

// config reads the settings and remembers their passwords.
func (g *Gate) config() config {
	res, err := g.o.Handle("config_get", nil)
	if err != nil {
		return config{}
	}
	t, err := treeOf(res)
	if err != nil {
		return config{}
	}
	o, _ := t.(map[string]any)
	var c config
	c.tree, _ = o["config"].(map[string]any)
	c.rev, _ = o["rev"].(string)
	g.known.add(secretsOf(c.tree)...)
	return c
}

// near is the stored counterpart of a method's arguments, in their shape.
func (c config) near(args map[string]any) map[string]any {
	if c.tree == nil {
		return nil
	}
	near := map[string]any{"config": c.tree}
	if link, ok := args["link"].(map[string]any); ok {
		if links, ok := c.tree["usbLinks"].([]any); ok {
			near["link"] = sameItem(link, links)
			near["links"] = links
		}
	}
	return near
}

// refresh learns the passwords the settings hold now, which the management server may have changed. It doesn't wait
// for an apply.
func (g *Gate) refresh() {
	select {
	case g.reading <- struct{}{}:
	default:
		return // somebody waits for them already
	}
	done := make(chan struct{})
	go func() {
		defer func() { <-g.reading; close(done) }()
		g.config()
	}()
	t := time.NewTimer(secretsWait)
	defer t.Stop()
	select {
	case <-done:
	case <-t.C:
	}
}

// unmaskBoard leaves out the passwords that stay as they are: the board merges the changes into its settings, so that
// what is not sent is not changed. A password can't go to another board that way, whatever was plugged in meanwhile.
// done: nothing else was to change.
func (g *Gate) unmaskBoard(args map[string]any) (done json.RawMessage, err *Error) {
	changes, _ := args["changes"].(map[string]any)
	var board map[string]any
	masks, rest := 0, 0
	for sec, v := range changes {
		keys, _ := v.(map[string]any)
		for k, v := range keys {
			if v != Mask || !secretKey(k) {
				rest++
				continue
			}
			masks++
			if board == nil {
				if board, err = g.board(args["id"]); err != nil {
					return nil, err
				}
			}
			old, _ := board[sec].(map[string]any)
			if s, _ := old[k].(string); s == "" {
				return nil, invalid("%s.%s: the board has no password there that could stay: type one", sec, k)
			}
			delete(keys, k)
		}
		if len(keys) == 0 {
			delete(changes, sec)
		}
	}
	if masks > 0 && rest == 0 {
		return json.RawMessage(`{"ok":true}`), nil
	}
	return nil, nil
}

func (g *Gate) board(id any) (map[string]any, *Error) {
	res, err := g.o.Handle("board_get", encode(map[string]any{"id": id, "what": "config"}))
	if err != nil {
		return nil, g.failure(err, nil)
	}
	t, err := treeOf(res)
	if err != nil {
		return nil, g.failure(err, nil)
	}
	o, _ := t.(map[string]any)
	data, _ := o["data"].(map[string]any)
	if data == nil {
		data = map[string]any{}
	}
	g.known.add(secretsOf(data)...)
	return data, nil
}
