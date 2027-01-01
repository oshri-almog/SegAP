package roothelper

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Who changed a password.
const (
	ByBoard   = "board" // sudo segapd passwd, or any other program on the board
	ByWeb     = "web"
	ByConsole = "console"
	ByServer  = "server"
)

// Account is what the board says of one account's password: never the password or its hash.
type Account struct {
	State string `json:"state"`        // set | none | missing
	N     int    `json:"n"`            // goes up with every change
	By    string `json:"by,omitempty"` // of the last change
	At    int64  `json:"at,omitempty"` // of the last change, ms; one made with another program: when it was noticed
	Op    string `json:"op,omitempty"` // the server's request that made it
}

// The states of an Account.
const (
	StateSet     = "set"
	StateNone    = "none"
	StateMissing = "missing"
)

// Report is both accounts. A session must end when Record or its account's N changes.
type Report struct {
	Record string             `json:"record"` // random, made with the record: a new installation counts from 0 again
	Server bool               `json:"server"` // the management server may set passwords (segapd passwd --server)
	Users  map[string]Account `json:"users"`
}

const (
	minLen = 10
	maxLen = 128
	// maxCheck is what Linux-PAM takes at most. Longer ones can't be right.
	maxCheck = 511
)

// CheckRule says what is wrong with a new password. Printable ASCII only: the programs a password is typed in may
// write other letters in different bytes, and the login would fail in one of them.
func CheckRule(password string) error {
	for i := 0; i < len(password); i++ {
		if password[i] < ' ' || password[i] > '~' {
			return refuse(CodeRule, "Use English letters, digits and signs.")
		}
	}
	if len(password) < minLen || len(password) > maxLen {
		return refuse(CodeRule, "Use %d to %d characters.", minLen, maxLen)
	}
	return nil
}

// hashRe is the only form the server may send: SHA-512-crypt. Without a number of rounds it is 5,000. The last
// character holds two bits.
var hashRe = regexp.MustCompile(`^\$6\$(?:rounds=([1-9][0-9]{3,5})\$)?[./0-9A-Za-z]{8,16}\$[./0-9A-Za-z]{85}[./01]$`)

func hashOK(hash string) bool {
	m := hashRe.FindStringSubmatch(hash)
	if m == nil {
		return false
	}
	if m[1] == "" {
		return true
	}
	n, err := strconv.Atoi(m[1])
	return err == nil && n >= 5000 && n <= 200000
}

// opRe is what the management server's requests are called (server/PROTOCOL.md: any request's id).
var opRe = regexp.MustCompile(`^[0-9A-Za-z._:-]{1,64}$`)

const (
	chkpwd   = "/usr/sbin/unix_chkpwd"
	chpasswd = "/usr/sbin/chpasswd"
	accounts = "/usr/lib/segap/account.sh"
)

// Passwords are the two accounts' passwords in /etc/shadow, set and checked with the system's own programs, and the
// record of who changed them. The helper and "segapd passwd" may use them at the same time: a lock file orders them.
type Passwords struct {
	dir            string // the record and the lock
	passwd, shadow string // /etc/passwd, /etc/shadow
	run            func(stdin string, argv ...string) (output string, exit int, err error)
	now            func() time.Time
	logf           func(format string, a ...any)
}

// NewPasswords works on this system. It needs root.
func NewPasswords(logf func(string, ...any)) *Passwords {
	return &Passwords{dir: StateDir, passwd: "/etc/passwd", shadow: "/etc/shadow", run: runProgram, now: time.Now, logf: logf}
}

// record is passwd.json, readable by root only.
type record struct {
	ID       string            `json:"record"`
	ServerOK bool              `json:"server"`
	Users    map[string]*entry `json:"users"`
	Known    map[string]int64  `json:"known,omitempty"` // web addresses that logged in -> when, in seconds

	stored  string // its text in the file, "" for a new one
	damaged bool   // it replaces one that couldn't be read
}

type entry struct {
	N     int    `json:"n"`
	By    string `json:"by,omitempty"`
	At    int64  `json:"at,omitempty"`
	Op    string `json:"op,omitempty"`
	Print string `json:"print,omitempty"` // the fingerprint of the stored hash: another program's change shows in it
	Next  *next  `json:"next,omitempty"`
}

// next is a hash of the server that is about to be stored. It is written down before, so that the change is known as the
// server's also if the helper ends in the middle. One that never came is harmless: nobody else has a hash with this salt.
type next struct {
	Op    string `json:"op"`
	Print string `json:"print"`
}

func newRecord(serverOK bool) *record {
	id := make([]byte, 16)
	_, _ = rand.Read(id) // never fails (crypto/rand)
	return &record{ID: hex.EncodeToString(id), ServerOK: serverOK, Users: map[string]*entry{}}
}

func validUser(user string) bool { return user == Segapd || user == Manager }

// fields is a user's line in /etc/passwd or /etc/shadow, nil without one.
func fields(file, user string, n int) ([]string, error) {
	data, err := readSystemFile(file)
	if err != nil {
		return nil, err
	}
	for _, l := range strings.Split(string(data), "\n") {
		if f := strings.Split(l, ":"); f[0] == user && len(f) == n {
			return f, nil
		}
	}
	return nil, nil
}

// stored is the account's state and the password field of /etc/shadow.
func (p *Passwords) stored(user string) (state, field string, err error) {
	pw, err := fields(p.passwd, user, 7)
	if err != nil {
		return "", "", err
	}
	sh, err := fields(p.shadow, user, 9)
	if err != nil {
		return "", "", err
	}
	if pw == nil || sh == nil {
		return StateMissing, "", nil
	}
	field = sh[1]
	if field == "" || field[0] == '!' || field[0] == '*' {
		return StateNone, field, nil
	}
	return StateSet, field, nil
}

func fingerprint(field string) string {
	if strings.Trim(field, "!*") == "" {
		return "" // no password behind it
	}
	sum := sha256.Sum256([]byte(field))
	return hex.EncodeToString(sum[:])
}

// locked runs f on the record under the lock, after it was compared with what is really stored, and saves it if
// something changed.
func (p *Passwords) locked(f func(r *record) error) error {
	unlock, err := lockDir(p.dir)
	if err != nil {
		return err
	}
	defer unlock()
	r, err := p.load()
	if err != nil {
		return err
	}
	for _, user := range []string{Segapd, Manager} {
		_, field, err := p.stored(user)
		if err != nil {
			return err
		}
		e := r.Users[user]
		if e == nil {
			e = &entry{}
			r.Users[user] = e
		}
		if now := fingerprint(field); now != e.Print {
			by, op := ByBoard, ""
			if e.Next != nil && e.Next.Print == now {
				by, op = ByServer, e.Next.Op
			}
			*e = entry{N: e.N + 1, By: by, At: p.now().UnixMilli(), Op: op, Print: now}
		}
	}
	ferr := f(r)
	// Also after an error: what the look above found stays found.
	err = p.save(r)
	if err == nil && r.damaged {
		p.logf("The record of the passwords can't be read. A new one is made, and the management server can't set passwords until \"sudo segapd passwd --server on\".")
	}
	if ferr != nil {
		return ferr
	}
	return err
}

// save writes the record if it changed.
func (p *Passwords) save(r *record) error {
	text, err := json.Marshal(r)
	if err == nil && string(text) != r.stored {
		err = writeOwnFile(p.dir, "passwd.json", text)
	}
	if err != nil {
		return fmt.Errorf("can't store the record of the passwords: %w", err)
	}
	r.stored = string(text)
	return nil
}

func (p *Passwords) load() (*record, error) {
	data, err := readOwnFile(p.dir, "passwd.json")
	if errors.Is(err, errNoFile) {
		return newRecord(true), nil
	}
	if err != nil {
		return nil, err
	}
	r := &record{stored: string(data)}
	if json.Unmarshal(data, r) != nil || r.ID == "" {
		// The owner may have switched the server off, which nobody can tell any more: off is the safe side.
		r = newRecord(false)
		r.damaged = true
		return r, nil
	}
	if r.Users == nil {
		r.Users = map[string]*entry{}
	}
	return r, nil
}

func (p *Passwords) report(r *record) (Report, error) {
	rep := Report{Record: r.ID, Server: r.ServerOK, Users: map[string]Account{}}
	for _, user := range []string{Segapd, Manager} {
		state, _, err := p.stored(user)
		if err != nil {
			return Report{}, err
		}
		e := r.Users[user]
		rep.Users[user] = Account{State: state, N: e.N, By: e.By, At: e.At, Op: e.Op}
	}
	return rep, nil
}

// State reports both accounts.
func (p *Passwords) State() (rep Report, err error) {
	err = p.locked(func(r *record) error {
		rep, err = p.report(r)
		return err
	})
	return rep, err
}

// AllowServer is the owner's switch.
func (p *Passwords) AllowServer(on bool) error {
	return p.locked(func(r *record) error {
		r.ServerOK = on
		return nil
	})
}

// verify asks the system whether the password is right. It counts nothing: Helper.check does.
func (p *Passwords) verify(user, password string) (bool, error) {
	// A zero byte ends the password for unix_chkpwd: the rest would go unseen.
	if len(password) > maxCheck || strings.IndexByte(password, 0) >= 0 {
		return false, nil
	}
	_, exit, err := p.run(password+"\x00", chkpwd, user, "nonull")
	switch {
	case err != nil:
		return false, err
	case exit == 0:
		return true, nil
	case exit == 7: // PAM_AUTH_ERR
		return false, nil
	}
	return false, fmt.Errorf("the system can't check the password (unix_chkpwd ends with %d)", exit)
}

// SetPlain sets a password that was typed on the board; the system makes the hash. seen (nil: any): the account as the
// caller saw it; if it changed since, nothing happens.
func (p *Passwords) SetPlain(user, password, by string, seen *Account) (Report, error) {
	if !validUser(user) {
		return Report{}, errRequest
	}
	if err := CheckRule(password); err != nil {
		return Report{}, err
	}
	return p.set(user, by, "", password, func(r *record) (bool, error) {
		if seen != nil && seen.N != r.Users[user].N {
			return false, errConflict
		}
		return false, nil
	}, chpasswd)
}

// SetHash sets a hash that the management server made. recordID and n are what the server last heard from the board:
// they don't match after any other change, so an old request can't come through later. A hash that is stored already, as
// after a lost answer, is done whatever n says: its salt is random, so it can only be the server's own.
func (p *Passwords) SetHash(user, hash, op, recordID string, n int) (Report, error) {
	if !validUser(user) || !opRe.MatchString(op) {
		return Report{}, errRequest
	}
	if !hashOK(hash) {
		return Report{}, refuse(CodeHash, "The management server sent the password in a form this board doesn't take.")
	}
	return p.set(user, ByServer, op, hash, func(r *record) (bool, error) {
		e := r.Users[user]
		switch {
		case !r.ServerOK:
			return false, refuse(CodeServerOff, "The owner of this board doesn't let the management server set passwords.")
		case r.ID == recordID && e.Print == fingerprint(hash):
			e.By, e.Op = ByServer, op
			return true, nil
		case r.ID != recordID || e.N != n:
			return false, errConflict
		}
		e.Next = &next{Op: op, Print: fingerprint(hash)}
		return false, p.save(r)
	}, chpasswd, "-e")
}

var errConflict = refuse(CodeConflict, "The password was changed on the board meanwhile.")

// errBusy: another program (vipw, an installation) holds the lock of the password files. chpasswd waits 15 s for a ready
// hash and then says so; for a plain password PAM waits on, until runProgram ends it.
var errBusy = refuse(CodeBusy, "Another program is changing the board's accounts. Try again in a moment.")

var errNoEnd = errors.New("doesn't end")

// set runs argv with the secret (a password or a hash) on its input, if may agrees (done: it is set already).
func (p *Passwords) set(user, by, op, secret string, may func(*record) (done bool, err error), argv ...string) (rep Report, err error) {
	err = p.locked(func(r *record) error {
		state, old, err := p.stored(user)
		if err != nil {
			return err
		}
		if state == StateMissing {
			return errMissing(user)
		}
		done, err := may(r)
		if err != nil {
			return err
		}
		if !done {
			if err := p.closed(user); err != nil {
				return err
			}
			out, exit, err := p.run(user+":"+secret+"\n", argv...)
			_, field, serr := p.stored(user)
			if serr != nil {
				return serr
			}
			took := err == nil && exit == 0 && field != old
			if by == ByServer {
				took = field == secret // what is stored counts, whatever the program says
			}
			if !took {
				if errors.Is(err, errNoEnd) || strings.Contains(out, "try again later") {
					return errBusy
				}
				if err != nil {
					return err
				}
				// The program has no reason to repeat it, but nobody promises that.
				out = strings.ReplaceAll(strings.TrimSpace(out), secret, "...")
				return fmt.Errorf("the system didn't take the password (chpasswd ends with %d): %s", exit, out)
			}
			e := r.Users[user]
			*e = entry{N: e.N + 1, By: by, At: p.now().UnixMilli(), Op: op, Print: fingerprint(field)}
			p.logf("password of %s: set (%s)", user, by)
		}
		rep, err = p.report(r)
		return err
	})
	if err != nil {
		return Report{}, err
	}
	return rep, nil
}

func errMissing(user string) error {
	if user == Manager {
		return refuse(CodeMissing, "The management server isn't installed on this board.")
	}
	return refuse(CodeMissing, "There is no user %s on this board.", user)
}

// closed refuses to give a password to an account that something else than SegAP would let in with it.
func (p *Passwords) closed(user string) error {
	pw, err := fields(p.passwd, user, 7)
	if err != nil {
		return err
	}
	sh, err := fields(p.shadow, user, 9)
	if err != nil {
		return err
	}
	if pw != nil && sh != nil {
		uid, uerr := strconv.Atoi(pw[2])
		day, derr := strconv.ParseInt(sh[7], 10, 64)
		if uerr == nil && uid > 0 && uid < 1000 && pw[6] == "/usr/sbin/nologin" &&
			derr == nil && day >= 1 && (day == 1 || day <= p.now().Unix()/86400) {
			return nil
		}
	}
	return refuse(CodeOpen, "The user %s would also be let in elsewhere with a password. Close it first: sudo %s %s", user, accounts, user)
}

const (
	knownFor = 30 * 24 * time.Hour
	maxKnown = 64
)

// known: somebody logged in from this address in the last 30 days.
func (p *Passwords) known(from string) (yes bool, err error) {
	err = p.locked(func(r *record) error {
		at, ok := r.Known[from]
		yes = ok && p.now().Sub(time.Unix(at, 0)).Abs() < knownFor
		return nil
	})
	return yes, err
}

// remember stores the address of a login, at most once a day.
func (p *Passwords) remember(from string) error {
	return p.locked(func(r *record) error {
		now := p.now()
		if at, ok := r.Known[from]; ok && now.Sub(time.Unix(at, 0)).Abs() < 24*time.Hour {
			return nil
		}
		if r.Known == nil {
			r.Known = map[string]int64{}
		}
		r.Known[from] = now.Unix()
		for a, at := range r.Known {
			if now.Sub(time.Unix(at, 0)).Abs() >= knownFor {
				delete(r.Known, a)
			}
		}
		for len(r.Known) > maxKnown {
			oldest := ""
			for a, at := range r.Known {
				if a != from && (oldest == "" || at < r.Known[oldest]) {
					oldest = a
				}
			}
			delete(r.Known, oldest)
		}
		return nil
	})
}
