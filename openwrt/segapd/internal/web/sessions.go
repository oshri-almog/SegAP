package web

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"sync"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const (
	cookieName = "__Host-segap"
	idleLimit  = 12 * 3600     // seconds without a request
	ageLimit   = 7 * 24 * 3600 // seconds in all
	// The oldest goes when there are more: a login costs the password, so nobody can push others out without it.
	maxSessions = 20
	saveEvery   = 300 // seconds: how old "used" may be in the file
)

// session is one login. It counts only as long as the password it was made with is the present one: Record and N are
// the helper's.
type session struct {
	Hash   string  `json:"hash"` // of the cookie: who reads the file can't log in with it
	Record string  `json:"record"`
	N      int     `json:"n"`
	Born   float64 `json:"born"` // seconds since the boot, as the file is gone with a reboot
	Used   float64 `json:"used"`
}

type sessionFile struct {
	Boot     string     `json:"boot"`
	Sessions []*session `json:"sessions"`
}

// sessions are kept in /run, so that a restart of segapd (an upgrade) logs nobody out.
type sessions struct {
	sys  system.System
	path string
	logf func(string, ...any)

	mu    sync.Mutex
	list  []*session // the oldest first
	saved float64
}

func newSessions(sys system.System, path string, logf func(string, ...any)) *sessions {
	s := &sessions{sys: sys, path: path, logf: logf}
	var f sessionFile
	if data, err := platform.ReadPlain(path); err == nil && json.Unmarshal(data, &f) == nil && f.Boot == bootID(sys) {
		for _, x := range f.Sessions {
			if x != nil && len(x.Hash) == 2*sha256.Size && len(s.list) < maxSessions {
				s.list = append(s.list, x)
			}
		}
	}
	return s
}

func hashOf(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}

// add makes a session for the password with number n and returns its cookie's value.
func (s *sessions) add(record string, n int) (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	token := base64.RawURLEncoding.EncodeToString(b)
	s.mu.Lock()
	defer s.mu.Unlock()
	now := uptime(s.sys)
	s.list = append(s.list, &session{Hash: hashOf(token), Record: record, N: n, Born: now, Used: now})
	if len(s.list) > maxSessions {
		s.list = s.list[1:]
	}
	s.save(now)
	return token, nil
}

// use finds the session of a cookie. The password's number must be the present one. A request can come here with a report
// of just before a change: a session of a newer number isn't its own, but it must not end it.
func (s *sessions) use(token, record string, n int) bool {
	if token == "" {
		return false
	}
	hash := hashOf(token)
	s.mu.Lock()
	defer s.mu.Unlock()
	now := uptime(s.sys)
	found, gone := false, s.keep(func(x *session) bool {
		return x.Record == record && x.N >= n && now >= x.Born && now-x.Born < ageLimit && now-x.Used < idleLimit
	})
	for _, x := range s.list {
		if x.Hash == hash && x.N == n { // hashes: the time of the comparison says nothing about the cookie
			x.Used, found = now, true
		}
	}
	if gone || now-s.saved > saveEvery {
		s.save(now)
	}
	return found
}

// drop ends the session of a cookie.
func (s *sessions) drop(token string) {
	hash := hashOf(token)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.keep(func(x *session) bool { return x.Hash != hash }) {
		s.save(uptime(s.sys))
	}
}

func (s *sessions) keep(ok func(*session) bool) (gone bool) {
	var list []*session
	for _, x := range s.list {
		if ok(x) {
			list = append(list, x)
		}
	}
	gone = len(list) != len(s.list)
	s.list = list
	return gone
}

func (s *sessions) save(now float64) {
	s.saved = now
	if err := save(s.path, sessionFile{Boot: bootID(s.sys), Sessions: s.list}); err != nil {
		s.logf("web: the logins can't be stored, a restart of segapd will end them: %v", err)
	}
}
