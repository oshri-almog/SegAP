package mgmt

import (
	"bytes"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// SegAP's two accounts on a Linux board (server/PROTOCOL.md "Passwords on a Linux board"): what the agent reports about
// them and linux.passwd.set, which sets a password from a ready hash. Only a Host with the accounts (LinuxUserHost) has
// any of this. No router has: its hello and its answers are unchanged.

// CapLinuxPasswd is announced while the board takes passwords from the server.
const CapLinuxPasswd = "linux.passwd"

// The accounts' names, and why the board takes no password from the server (LinuxUser.Refused).
const (
	UserSegapd     = "segapduser"
	UserSegapMgmt  = "segapmanaguser"
	RefusedOff     = "off"    // the owner switched it off (segapd passwd --server off)
	RefusedHTTP    = "http"   // the server is reached without HTTPS, and doesn't run on this board
	RefusedHelper  = "helper" // the root helper doesn't run
	linuxUsersOp   = "linux.passwd.set"
	linuxUsersEvt  = "linux.users.changed"
	linuxPwTimeout = 25 * time.Second
)

// LinuxUser is one account as the server is told, never its hash.
type LinuxUser struct {
	// State: "set", "none" (no password: the login is locked), "missing" (no such account); "" when it can't be read.
	State string `json:"state,omitempty"`
	// N is the change number: one higher at every change.
	N int64 `json:"n"`
	// By is who changed it last: board, web, console, server; At when (epoch ms); Op the server's request that did.
	By string `json:"by,omitempty"`
	At int64  `json:"at,omitempty"`
	Op string `json:"op,omitempty"`
	// Refused is why no password is taken from the server ("": it is).
	Refused string `json:"refused,omitempty"`
}

// LinuxUsers is both accounts. Record is the random number of the board's record of changes, made with it: a change
// number means something only together with it.
type LinuxUsers struct {
	Record string    `json:"record,omitempty"`
	Segapd LinuxUser `json:"segapduser"`
	Mgmt   LinuxUser `json:"segapmanaguser"`
}

func (u *LinuxUsers) user(name string) *LinuxUser {
	switch name {
	case UserSegapd:
		return &u.Segapd
	case UserSegapMgmt:
		return &u.Mgmt
	}
	return nil
}

// LinuxPasswd is linux.passwd.set's request. Hash is secret: never logged, never in an error.
type LinuxPasswd struct {
	User string
	Hash string
	// Op is reported back with the change.
	Op string
	// Record and IfN are the state it replaces: it is carried out only while the account is still in it.
	Record string
	IfN    int64
}

// String leaves the hash out.
func (p LinuxPasswd) String() string {
	return "LinuxPasswd{user=" + p.User + " op=" + p.Op + " ifN=" + strconv.FormatInt(p.IfN, 10) + " hash=<hidden>}"
}

// GoString leaves the hash out too (%#v).
func (p LinuxPasswd) GoString() string { return p.String() }

// ErrLinuxUserChanged is SetLinuxPasswd's refusal when the account isn't in the state the request names any more.
var ErrLinuxUserChanged = errors.New("the password was changed on this board meanwhile")

// LinuxUserHost is a Host on a Linux board with SegAP's accounts.
type LinuxUserHost interface {
	// LinuxUsers is their state now; cheap (the event watcher calls it). With the helper down: Refused RefusedHelper and
	// no State. RefusedHTTP is the agent's to add.
	LinuxUsers() LinuxUsers
	// SetLinuxPasswd sets a password by its hash. It compares Record and IfN under its own lock, a change made with plain
	// passwd included, and answers ErrLinuxUserChanged when they no longer hold.
	SetLinuxPasswd(p LinuxPasswd, until time.Time) error
}

// linuxHashRe is what a hash must look like: SHA-512-crypt with its rounds written out, so that nothing else reaches
// chpasswd (no colon, no line break, no other format). The last character holds two bits. The rounds' range is checked
// beside it, and the root helper checks the same again (linux/roothelper).
var linuxHashRe = regexp.MustCompile(`\A\$6\$rounds=([1-9][0-9]{3,5})\$[./0-9A-Za-z]{8,16}\$[./0-9A-Za-z]{85}[./01]\z`)

var linuxRecordRe = regexp.MustCompile(`\A[A-Za-z0-9_-]{1,64}\z`)

// LinuxHashOK: a hash this agent passes on (5,000 to 200,000 rounds).
func LinuxHashOK(h string) bool {
	m := linuxHashRe.FindStringSubmatch(h)
	if m == nil {
		return false
	}
	n, _ := strconv.Atoi(m[1])
	return n >= 5000 && n <= 200000
}

// serverIsSafe: the server is reached over HTTPS, or it runs on this board (a loopback address, or one of own).
func serverIsSafe(serverURL string, own func() ([]net.Addr, error)) bool {
	u, err := url.Parse(serverURL)
	if err != nil {
		return false
	}
	if strings.EqualFold(u.Scheme, "https") {
		return true
	}
	if strings.EqualFold(u.Hostname(), "localhost") {
		return true
	}
	ip := net.ParseIP(u.Hostname())
	if ip == nil {
		return false
	}
	if ip.IsLoopback() {
		return true
	}
	addrs, err := own()
	if err != nil {
		return false
	}
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.Equal(ip) {
			return true
		}
	}
	return false
}

// linuxUsers is the report for the server at serverURL; nil on a host without the accounts.
func (a *Agent) linuxUsers(serverURL string) *LinuxUsers {
	h, ok := a.Host.(LinuxUserHost)
	if !ok {
		return nil
	}
	u := h.LinuxUsers()
	if !serverIsSafe(serverURL, net.InterfaceAddrs) {
		for _, x := range []*LinuxUser{&u.Segapd, &u.Mgmt} {
			if x.Refused == "" {
				x.Refused = RefusedHTTP
			}
		}
	}
	return &u
}

func (u *LinuxUsers) taken() bool {
	return u.Segapd.State != "" && u.Segapd.Refused == "" || u.Mgmt.State != "" && u.Mgmt.Refused == ""
}

// withLinuxUsers is hello with the accounts and, while the board takes passwords, the capability. A host without the
// accounts: hello as it is.
func (a *Agent) withLinuxUsers(s *Settings, hello []byte) []byte {
	u := a.linuxUsers(s.ServerURL)
	if u == nil {
		return hello
	}
	var m map[string]json.RawMessage
	var caps []string
	if json.Unmarshal(hello, &m) != nil || json.Unmarshal(m["caps"], &caps) != nil {
		return hello
	}
	if u.taken() {
		m["caps"] = marshal(append(caps, CapLinuxPasswd))
	}
	report := marshal(u)
	m["linuxUsers"] = report
	a.setLinuxSent(report)
	return marshal(m)
}

func (a *Agent) setLinuxSent(report []byte) {
	a.wmu.Lock()
	a.linuxSent = report
	a.wmu.Unlock()
}

// watchLinuxUsers sends linux.users.changed when the accounts are no longer as the server was last told: a password
// changed on the board, the owner's switch, the helper gone or back.
func (a *Agent) watchLinuxUsers(ses *session) {
	s := a.current()
	if s == nil {
		return
	}
	// A request being carried out reports its change itself.
	if !a.linuxMu.TryLock() {
		return
	}
	defer a.linuxMu.Unlock()
	u := a.linuxUsers(s.ServerURL)
	if u == nil {
		return
	}
	report := marshal(u)
	a.wmu.Lock()
	same := bytes.Equal(report, a.linuxSent)
	a.wmu.Unlock()
	if !same && ses.send(Evt(a.Now().UnixMilli(), linuxUsersEvt, map[string]any{"linuxUsers": json.RawMessage(report)})) == nil {
		a.setLinuxSent(report)
	}
}

// linuxPasswdSet is linux.passwd.set.
func (a *Agent) linuxPasswdSet(args map[string]json.RawMessage, deadline time.Time) outcome {
	h, ok := a.Host.(LinuxUserHost)
	s := a.current()
	if !ok || s == nil {
		return outcome{err: &OpError{Code: CodeUnknownOp, Message: "Unknown op '" + linuxUsersOp + "'"}}
	}
	var p LinuxPasswd
	var n *float64
	for key, into := range map[string]*string{"user": &p.User, "hash": &p.Hash, "op": &p.Op, "record": &p.Record} {
		if json.Unmarshal(args[key], into) != nil {
			return outcome{err: invalid("%s must be a string", key)}
		}
	}
	switch {
	case p.User != UserSegapd && p.User != UserSegapMgmt:
		return outcome{err: invalid("user must be %s or %s", UserSegapd, UserSegapMgmt)}
	case !LinuxHashOK(p.Hash):
		return outcome{err: invalid("hash must be SHA-512-crypt with 5000 to 200000 rounds")}
	case !idRe.MatchString(p.Op):
		return outcome{err: invalid("op must be 1-64 letters, digits or . _ : -")}
	case !linuxRecordRe.MatchString(p.Record):
		return outcome{err: invalid("record is not valid")}
	case json.Unmarshal(args["ifN"], &n) != nil || n == nil || *n < 0 || *n > 1<<53 || *n != float64(int64(*n)):
		return outcome{err: invalid("ifN must be a whole number")}
	}
	p.IfN = int64(*n)

	a.linuxMu.Lock()
	defer a.linuxMu.Unlock()
	report := func() map[string]any {
		u := marshal(a.linuxUsers(s.ServerURL))
		a.setLinuxSent(u)
		return map[string]any{"linuxUsers": json.RawMessage(u)}
	}
	changed := func() outcome {
		return outcome{err: &OpError{Code: CodeConflict, Message: ErrLinuxUserChanged.Error(), Details: report()}}
	}
	all := a.linuxUsers(s.ServerURL)
	u := all.user(p.User)
	switch {
	case u.State != "" && u.Op == p.Op:
		// Carried out already: its answer was lost.
		return outcome{data: report()}
	case u.Refused == RefusedHelper || u.State == "":
		return outcome{err: &OpError{Code: CodeUnavailable, Message: "SegAP's helper isn't running on this board", Details: report()}}
	case u.Refused != "":
		return outcome{err: &OpError{Code: CodeForbidden, Message: "This board takes no passwords from the server", Details: report()}}
	case u.State == "missing" || all.Record != p.Record || u.N != p.IfN:
		return changed()
	}
	until := time.Now().Add(linuxPwTimeout)
	if deadline.Before(until) {
		until = deadline
	}
	if err := h.SetLinuxPasswd(p, until); err != nil {
		if errors.Is(err, ErrLinuxUserChanged) {
			return changed()
		}
		// Only the kind of the error goes on: its text may quote what the tool was given.
		code := CodeFailed
		var oe *OpError
		if errors.As(err, &oe) {
			code = oe.Code
		}
		a.Logf("mgmt: the server's password for %s could not be set (%s)", p.User, code)
		return outcome{err: &OpError{Code: code, Message: "The password could not be set", Details: report()}}
	}
	a.Logf("mgmt: the server set the password of %s", p.User)
	return outcome{data: report()}
}
