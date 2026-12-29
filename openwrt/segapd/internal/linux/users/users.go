// Package users is the management agent's way to SegAP's two accounts on a Linux board (mgmt.LinuxUserHost): it asks the
// root helper (linux/roothelper), which alone reads and changes their passwords. Nothing is kept here: every report is the
// helper's of that moment, and a change is compared by the helper under its own lock.
package users

import (
	"errors"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/roothelper"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
)

// stateTimeout is how long a report may take. The helper answers in a few milliseconds, unless a password is being
// stored just then; the agent's hello and events wait for it.
const stateTimeout = 5 * time.Second

// Accounts is a mgmt.LinuxUserHost.
type Accounts struct {
	Helper roothelper.Client
	Logf   func(format string, a ...any)
}

var _ mgmt.LinuxUserHost = Accounts{}

// Host is segapd's daemon for the management server (mgmt.RouterHost) with the accounts.
type Host struct {
	*mgmt.RouterHost
	Accounts
}

// NewHost adds this board's accounts to h (cli.App.Host).
func NewHost(h *mgmt.RouterHost, logf func(string, ...any)) mgmt.Host {
	return Host{h, Accounts{Logf: logf}}
}

// LinuxUsers asks the helper.
func (a Accounts) LinuxUsers() mgmt.LinuxUsers {
	c := a.Helper
	c.Timeout = stateTimeout
	rep, err := c.State()
	if err != nil {
		down := mgmt.LinuxUser{Refused: mgmt.RefusedHelper}
		return mgmt.LinuxUsers{Segapd: down, Mgmt: down}
	}
	user := func(name string) mgmt.LinuxUser {
		u := rep.Users[name]
		out := mgmt.LinuxUser{State: u.State, N: int64(u.N), By: u.By, At: u.At, Op: u.Op}
		if !rep.Server {
			out.Refused = mgmt.RefusedOff
		}
		return out
	}
	return mgmt.LinuxUsers{Record: rep.Record, Segapd: user(roothelper.Segapd), Mgmt: user(roothelper.Manager)}
}

// SetLinuxPasswd has the helper set the password. Without an answer until then it is "unavailable": the helper may still
// carry it out, and the next report says so by the request's op.
func (a Accounts) SetLinuxPasswd(p mgmt.LinuxPasswd, until time.Time) error {
	n := int(p.IfN)
	if int64(n) != p.IfN { // more than the helper counts to on this board
		return mgmt.ErrLinuxUserChanged
	}
	c := a.Helper
	if c.Timeout = time.Until(until); c.Timeout <= 0 {
		return &mgmt.OpError{Code: mgmt.CodeTimeout, Message: "no time left"}
	}
	_, err := c.Set(roothelper.Set{User: p.User, By: roothelper.ByServer, Hash: p.Hash, Op: p.Op, Record: p.Record, N: n})
	if err == nil {
		return nil
	}
	if errors.Is(err, roothelper.ErrNotRunning) {
		return &mgmt.OpError{Code: mgmt.CodeUnavailable, Message: err.Error()}
	}
	var e *roothelper.Error
	if !errors.As(err, &e) {
		return err
	}
	switch e.Code {
	case roothelper.CodeConflict, roothelper.CodeMissing:
		return mgmt.ErrLinuxUserChanged
	case roothelper.CodeBusy: // the server keeps the request and asks again
		return &mgmt.OpError{Code: mgmt.CodeUnavailable, Message: e.Message}
	case roothelper.CodeServerOff:
		return &mgmt.OpError{Code: mgmt.CodeForbidden, Message: e.Message}
	case roothelper.CodeHash, roothelper.CodeRequest:
		return &mgmt.OpError{Code: mgmt.CodeInvalid, Message: e.Message}
	case roothelper.CodeOpen:
		// The server only says that the board refused it: what to do about it is in the board's log.
		a.Logf("mgmt: %s", e.Message)
	}
	return e
}
