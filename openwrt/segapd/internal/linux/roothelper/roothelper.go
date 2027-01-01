// Package roothelper is the part of SegAP on Linux boards that stays root when segapd itself runs as segapduser
// ("segapd root-helper", PI-USERS-DESIGN.md 2.3). It does a fixed list of things for the callers it accepts. An action
// takes names and numbers that it checks itself: never a command line, a file's text, a path or a package.
//
// That is the passwords of the two Linux accounts (passwords.go), and what segapd needs root for on the device (device.go).
// Client is the other end; segapd's System uses it by itself (linux/priv).
package roothelper

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/netip"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

// The two accounts (package/linux/root/files/usr/lib/segap/account.sh makes them).
const (
	Segapd  = "segapduser"     // segapd, its web page, the USB console
	Manager = "segapmanaguser" // the management server, the USB console
)

// The helper's places. All are root's, and no other user may write in them: root must never write where a link could
// be planted.
const (
	RunDir   = platform.RootRunDir
	Socket   = RunDir + "/helper.sock"
	StateDir = platform.RootStateDir
)

// Error is a refusal: what a program tells apart by its code, and what a person reads.
type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	// TriesLeft: wrong_password: tries before the first wait (left out: none).
	TriesLeft int `json:"triesLeft,omitempty"`
	// WaitS: wait, and wrong_password without tries left: seconds until the next try.
	WaitS int `json:"waitS,omitempty"`
	// Program and Fix: beside (host.ConflictError).
	Program string `json:"program,omitempty"`
	Fix     string `json:"fix,omitempty"`
}

func (e *Error) Error() string { return e.Message }

// The codes of an Error.
const (
	CodeWrong     = "wrong_password"
	CodeWait      = "wait"         // too many tries: WaitS
	CodeNone      = "no_password"  // the account has none yet
	CodeMissing   = "missing"      // there is no such account on this board
	CodeOldNeeded = "old_password" // the present password is needed for a change
	CodeRule      = "bad_password" // CheckRule
	CodeHash      = "bad_hash"
	CodeConflict  = "conflict"   // the password was changed meanwhile
	CodeServerOff = "server_off" // the owner's switch
	CodeOpen      = "open_account"
	CodeBusy      = "busy" // another program holds the lock of the password files: later
	CodeForbidden = "forbidden"
	CodeRequest   = "bad_request"
	CodeAction    = "unknown_action"
	CodeFailed    = "failed"
	CodeBeside    = "beside" // SegAP can't run beside another program, and nothing was changed
)

func refuse(code, format string, a ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, a...)}
}

var errRequest = refuse(CodeRequest, "The request isn't right.")

// request and answer are one line of JSON each, one request per connection.
type request struct {
	Action string          `json:"action"`
	Params json.RawMessage `json:"params,omitempty"`
}

type answer struct {
	Result any    `json:"result,omitempty"`
	Error  *Error `json:"error,omitempty"`
}

// peer is who asks, as the kernel says.
type peer struct{ uid uint32 }

func (p peer) root() bool { return p.uid == 0 }

// Helper answers the requests.
type Helper struct {
	pw    *Passwords
	limit *limiter
	own   func() []netip.Addr // the board's addresses
	logf  func(format string, a ...any)

	mu sync.Mutex // one password check or change at a time

	stateMu  sync.Mutex
	stateErr string // why the last password_state failed, "" if it didn't

	// actions is the whole list: what isn't here is refused.
	actions map[string]func(p peer, params json.RawMessage) (any, error)
}

// device adds the actions of d.
func (h *Helper) device(d *Device) { maps.Copy(h.actions, d.actions()) }

func newHelper(pw *Passwords, now func() time.Time, logf func(string, ...any)) *Helper {
	h := &Helper{pw: pw, limit: newLimiter(now), own: ownAddresses, logf: logf}
	h.actions = map[string]func(peer, json.RawMessage) (any, error){
		"password_state": h.passwordState,
		"password_check": h.passwordCheck,
		"password_set":   h.passwordSet,
	}
	return h
}

// handle answers one request.
func (h *Helper) handle(p peer, line []byte) answer {
	var req request
	if err := decode(line, &req); err != nil {
		return answer{Error: errRequest}
	}
	run := h.actions[req.Action]
	if run == nil {
		return answer{Error: refuse(CodeAction, "The helper doesn't know this action.")}
	}
	res, err := run(p, req.Params)
	fresh := req.Action != "password_state" || h.newStateErr(err)
	if err != nil {
		e, ok := err.(*Error)
		if !ok {
			if fresh {
				h.logf("%s: %v", req.Action, err)
			}
			e = refuse(CodeFailed, "%v", err)
		}
		return answer{Error: e}
	}
	return answer{Result: res}
}

// newStateErr: err isn't what the last password_state ended with. segapd asks for it every 2 s, and a card that can't be
// written must not fill the journal.
func (h *Helper) newStateErr(err error) bool {
	text := ""
	if err != nil {
		text = err.Error()
	}
	h.stateMu.Lock()
	defer h.stateMu.Unlock()
	is := text != h.stateErr
	h.stateErr = text
	return is
}

// decode takes exactly one JSON value without unknown fields. Its errors can quote the input, which may be a password:
// they are never shown.
func decode(data []byte, v any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return err
	}
	if _, err := d.Token(); err != io.EOF {
		return errRequest
	}
	return nil
}
