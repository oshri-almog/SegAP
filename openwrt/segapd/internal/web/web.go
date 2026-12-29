// Package web is the web GUI's server on a plain Linux: HTTPS with a self-signed certificate, the login and its
// sessions, and the way to the local API, which goes through linux/gate. The router doesn't have it (LuCI does this
// there, and net/http would not fit on its flash). PI-DESIGN.md 9.2 and 9.3, PI-USERS-DESIGN.md.
//
//	web.go      Start; the server's parts
//	http.go     the checks of every request, and the requests under /api
//	account.go  the password of segapduser, which the root helper keeps
//	sessions.go who is logged in
//	setup.go    the one-time code for the first password
//	cert.go     the certificate
//	listen_linux.go on which addresses the server is, and how many connections it takes
//	static.go   the GUI's files
//	files_linux.go  writing files that nobody else may read
package web

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/gate"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/roothelper"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// Options are what the server works with.
type Options struct {
	Version string
	Port    int    // 0: webui.json's, else platform.GuiPort
	EtcDir  string // webui.json, webui-setup.json, tls/; "": platform.EtcDir
	RunDir  string // the sessions; "": platform.RunDir
	Logf    func(format string, a ...any)
	// Handle runs a method of the local API (daemon.Daemon.Handle). An *apply.RemoteError carries a code ("conflict",
	// "busy", "invalid") and details for the page; they may hold passwords, to be masked as in any answer.
	Handle func(method string, params json.RawMessage) (any, error)
	// Keep confirms the change with id (apply.Controller.ConfirmID; the status' pending names it).
	Keep func(id string) error
	// Hostname is the device's name now, one of the right Host headers (nil: the system's).
	Hostname func() string
	// Sys runs the commands and reads /proc (nil: this system).
	Sys system.System
	// Helper checks and sets the password (nil: roothelper.Client).
	Helper Helper
}

// Helper is what the server asks the root helper (roothelper.Client).
type Helper interface {
	State() (roothelper.Report, error)
	Check(user, password, from string) (roothelper.Account, error)
	Set(roothelper.Set) (roothelper.Report, error)
}

// Server is a running server.
type Server struct {
	Options Options

	gate     *gate.Gate
	account  *account
	sessions *sessions
	names    names
	files    map[string]*file
	print    string // the certificate's fingerprint
	logins   chan struct{}
	done     chan struct{}

	mu       sync.Mutex
	saidCode time.Time // when a wrong setup code was last logged
}

// The times of a request. A call of a method may take minutes (an apply): only then nothing is read or written.
const (
	headTime  = 10 * time.Second // also the TLS handshake
	readTime  = 30 * time.Second // the whole request
	writeTime = 60 * time.Second // the answer, once it is there
	callTime  = 5 * time.Minute  // the longest call and its answer
	idleTime  = 60 * time.Second // between two requests of a connection
	maxHead   = 16 << 10
)

// Start listens and serves until ctx ends. It follows the device's addresses by itself; that there are none yet is no
// error.
func Start(ctx context.Context, o Options) (*Server, error) {
	s, srv, err := newServer(o)
	if err != nil {
		return nil, err
	}
	d := newDoors(s.Options.Sys, s.Options.Port, s.Options.Logf)
	var running sync.WaitGroup
	running.Add(2)
	go func() {
		defer running.Done()
		d.watch(ctx, func(tailnet bool) { s.names.look(s.Options.RunDir, tailnet) })
	}()
	go func() {
		defer running.Done()
		if err := srv.ServeTLS(d, "", ""); !errors.Is(err, http.ErrServerClosed) && ctx.Err() == nil {
			s.Options.Logf("web: %v", err)
		}
	}()
	go func() {
		<-ctx.Done()
		end, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if srv.Shutdown(end) != nil {
			srv.Close()
		}
		running.Wait()
		close(s.done)
	}()
	return s, nil
}

// Wait returns when the server has ended.
func (s *Server) Wait() { <-s.done }

// newServer makes the server without its listeners.
func newServer(o Options) (*Server, *http.Server, error) {
	if o.EtcDir == "" {
		o.EtcDir = platform.EtcDir
	}
	if o.RunDir == "" {
		o.RunDir = platform.RunDir
	}
	if o.Port == 0 {
		o.Port = Port(o.EtcDir)
	}
	if o.Logf == nil {
		o.Logf = func(string, ...any) {}
	}
	if o.Sys == nil {
		o.Sys = system.Real{}
	}
	if o.Helper == nil {
		o.Helper = roothelper.Client{}
	}
	if o.Hostname == nil {
		o.Hostname = func() string { return facts.Hostname(o.Sys) }
	}
	cert, print, err := certificate(o.EtcDir, o.Hostname(), func() []netip.Addr {
		return newDoors(o.Sys, o.Port, o.Logf).pageAddrs()
	})
	if err != nil {
		return nil, nil, err
	}
	if err := os.MkdirAll(o.RunDir, 0o700); err != nil {
		return nil, nil, err
	}
	s := &Server{
		Options:  o,
		gate:     gate.New(gate.Options{Handle: o.Handle, Keep: o.Keep}),
		account:  &account{helper: o.Helper},
		sessions: newSessions(o.Sys, filepath.Join(o.RunDir, "webui-sessions.json"), o.Logf),
		files:    guiFiles(),
		print:    print,
		logins:   make(chan struct{}, maxLogins),
		done:     make(chan struct{}),
	}
	srv := &http.Server{
		Handler: s,
		TLSConfig: &tls.Config{
			MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{*cert}, NextProtos: []string{"http/1.1"},
		},
		// No HTTP/2: its many requests in one connection would go around the times and limits here.
		TLSNextProto:      map[string]func(*http.Server, *tls.Conn, http.Handler){},
		ReadHeaderTimeout: headTime,
		ReadTimeout:       readTime,
		WriteTimeout:      callTime,
		IdleTimeout:       idleTime,
		MaxHeaderBytes:    maxHead,
		ErrorLog:          log.New(&quiet{logf: o.Logf}, "", 0),
	}
	return s, srv, nil
}

// Port is the GUI's port: webui.json's {"port": 8443}, else the usual one.
func Port(etcDir string) int {
	var c struct {
		Port int `json:"port"`
	}
	if data, err := readPrivate(filepath.Join(etcDir, "webui.json")); err == nil && json.Unmarshal(data, &c) == nil &&
		c.Port > 0 && c.Port < 1<<16 {
		return c.Port
	}
	return platform.GuiPort
}

// quiet is net/http's log. Every browser that doesn't know the certificate yet ends a handshake: that says nothing, and
// nobody on the network shall be able to fill SegAP's log.
type quiet struct {
	logf func(string, ...any)
	mu   sync.Mutex
	last time.Time
}

func (q *quiet) Write(p []byte) (int, error) {
	line := strings.TrimSpace(string(p))
	q.mu.Lock()
	defer q.mu.Unlock()
	if !strings.Contains(line, "TLS handshake error") && time.Since(q.last) > 10*time.Second {
		q.last = time.Now()
		first, _, _ := strings.Cut(line, "\n") // a panic comes with its whole stack
		q.logf("web: %s", first)
	}
	return len(p), nil
}

// hostOf is an address without its port.
func hostOf(a net.Addr) string {
	if t, ok := a.(*net.TCPAddr); ok {
		return t.AddrPort().Addr().Unmap().String()
	}
	return ""
}
