// Package mgmt is segapd's management agent (P5): it enrolls the router with a SegAP management server and keeps a
// WebSocket to it (the router dials out over its own Tailscale: the server is tailnet-only), sends telemetry and
// events, and answers the server's requests, as the Android app's MgmtAgent does. The protocol is the phone's
// (server/PROTOCOL.md) with the router additions.
package mgmt

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// TailnetNode is the router-level Tailscale node (P5b) of a router that enrolled through the server's public
// address: *ts.Manager's router node.
type TailnetNode interface {
	// RouterPossible is "" when a router node can run here, else why not (own: the router has its own Tailscale).
	RouterPossible() (why string, own bool)
	// RouterStart switches it on with the enrollment's key ("" waits for a login with its link) and host name.
	RouterStart(key, hostname string, keyUntil time.Time)
	// RouterWant switches it on or off (at boot: mgmt.json's routerNode).
	RouterWant(on bool)
	// RouterResume switches it on at boot with the host name and the key (until keyUntil; "" none) mgmt.json kept,
	// without the sign-out a new enrollment does. hostname "": the node's own stays.
	RouterResume(key, hostname string, keyUntil time.Time)
	// RouterReady: the server can be reached over the tailnet now; else why not.
	RouterReady() (bool, string)
	// RouterRemove starts its removal (sign-out, stop, state deleted); false when there is nothing to remove.
	RouterRemove() bool
	RouterRemoving() bool
	RouterStatus() *ts.RouterNodeStatus
}

// resultT is what a config change left.
type resultT = apply.RemoteResult

// Paths are the agent's files.
type Paths struct {
	Settings string // /etc/segap/mgmt.json (0600): the enrollment
	Seq      string // /etc/segap/mgmt-seq: the reports' number, reserved in blocks
	CAFile   string // the CA bundle the server's certificate is checked against
}

// DefaultPaths are the router's.
func DefaultPaths() Paths {
	return Paths{Settings: "/etc/segap/mgmt.json", Seq: "/etc/segap/mgmt-seq", CAFile: "/etc/ssl/certs/ca-certificates.crt"}
}

// Phases of the connection (mgmt_status).
const (
	PhaseOff        = "off"        // not enrolled
	PhasePaused     = "paused"     // enrolled, the connection is switched off
	PhaseConnecting = "connecting" // an attempt (or the sign-in) is under way
	PhaseConnected  = "connected"
	PhaseWaiting    = "waiting" // not connected: the next attempt at RetryAt
	PhaseRemoved    = "removed" // the server refused the token: nothing more until enrolled again
)

// RemovedMessage is what the status says once the server refused the router.
const RemovedMessage = "This router was removed from the management server: enroll it again"

func removedMessage() string { return strings.Replace(RemovedMessage, "router", config.DeviceWord, 1) }

// Timings.
const (
	welcomeTimeout = 30 * time.Second
	confirmWithin  = apply.DefaultRollbackS * time.Second
	maxParallel    = 8
	answerMargin   = 500 * time.Millisecond
	minBudget      = time.Second
	watchEvery     = 2 * time.Second
	enrollTimeout  = 30 * time.Second
	// tailnetTry: the server's own address is given this long before the public one is tried.
	tailnetTry = 10 * time.Second
	// nodeWait: how often the connection looks whether the router node is signed in yet.
	nodeWait = 2 * time.Second
	// removeWait: how long mgmt_remove waits for the router node's sign-out (it goes on in the background).
	removeWait = 8 * time.Second
)

// The connection's keepalive (Agent.PingEvery, SilentAfter): a ping every 15 s; no frame at all for 30 s means it
// is dead (the router's Tailscale restarted under it, say), and the next attempt is made at once. A request sent
// while the connection is down is not sent again by the server: finding out fast is what makes such a gap short.
const (
	DefaultPingEvery   = 15 * time.Second
	DefaultSilentAfter = 30 * time.Second
)

// Agent is the management connection.
type Agent struct {
	Host    Host
	Sys     system.System
	Paths   Paths
	Logf    func(format string, a ...any)
	Version string
	Now     func() time.Time
	// Dialer reaches the server (nil: TCP + TLS with the router's CA bundle).
	Dialer *Dialer
	// Random is the backoff's jitter source (nil: math/rand).
	Random func() float64
	// Node is the router-level Tailscale node (nil: none).
	Node TailnetNode
	// PingEvery and SilentAfter are the keepalive (0: DefaultPingEvery, DefaultSilentAfter).
	PingEvery, SilentAfter time.Duration
	// BoardDial connects to a board for tunnels and image uploads (nil: net.DialTimeout).
	BoardDial func(network, addr string, timeout time.Duration) (net.Conn, error)
	// BlobDir is where firmware images go when Host isn't a BlobPlacer ("": DefaultBlobDir).
	BlobDir string
	// Caps are what this agent says it does (nil: the package's Caps, a router's).
	Caps []string

	store *Store
	buf   *TelBuffer
	seq   *SeqCounter

	mu         sync.Mutex
	settings   *Settings
	phase      string
	message    string
	retryAt    time.Time
	since      time.Time
	ses        *session
	welcome    Welcome
	watchUntil time.Time
	lastTelAt  time.Time
	pc         *pendingConfirm
	roots      *x509.CertPool
	inited     bool

	kick    chan struct{}
	wakeTel chan struct{}
	slots   chan struct{}

	// cfgMu: held while a server request changes the config, and while the watcher compares the config's revision
	// with lastRev (the revision the server knows): a change the server made is never reported back as the user's.
	cfgMu   sync.Mutex
	lastRev string

	// The event watcher's last view (SegAP's state, the boards on USB), set at each welcome.
	wmu sync.Mutex
	wst *watchState
	// linuxMu is held while the password of one of a Linux board's accounts is set.
	linuxMu sync.Mutex

	// arms are the pre-signed confirms held (node.confirm); blobs the firmware images (node.blob).
	arms  arms
	blobs BlobStore
}

// pendingConfirm is an apply the server made, waiting for proof that the server is still reachable after it.
type pendingConfirm struct {
	token    string
	ping     string
	deadline time.Time
}

func (a *Agent) init() {
	a.mu.Lock()
	first := !a.inited
	a.initLocked()
	s := a.settings
	a.mu.Unlock()
	// The router node starts at boot when the enrollment uses it: with its host name, and with the enrollment's
	// key while it hasn't reached the server yet (a restart before its first login).
	if first && a.Node != nil && s != nil && s.RouterNode {
		key, until := "", time.Time{}
		if s.RouterKey != "" && a.Now().Before(s.RouterKeyUntil) {
			key, until = s.RouterKey, s.RouterKeyUntil
		}
		a.Node.RouterResume(key, s.RouterHostname, until)
	}
}

func (a *Agent) initLocked() {
	if a.inited {
		return
	}
	a.inited = true
	if a.Logf == nil {
		a.Logf = func(string, ...any) {}
	}
	if a.Now == nil {
		a.Now = time.Now
	}
	if a.PingEvery <= 0 {
		a.PingEvery = DefaultPingEvery
	}
	if a.SilentAfter <= 0 {
		a.SilentAfter = DefaultSilentAfter
	}
	if a.Paths.Settings == "" {
		a.Paths = DefaultPaths()
	}
	a.store = &Store{Sys: a.Sys, File: a.Paths.Settings}
	a.buf = &TelBuffer{Now: a.Now}
	a.seq = &SeqCounter{Sys: a.Sys, File: a.Paths.Seq}
	a.kick = make(chan struct{}, 1)
	a.wakeTel = make(chan struct{}, 1)
	a.slots = make(chan struct{}, maxParallel)
	a.settings = a.store.Load()
	a.phase = a.idlePhaseLocked()
	// Images held before a restart are gone (the server sends them again).
	a.blobs.Now = a.Now
	if p, ok := a.Host.(BlobPlacer); ok {
		a.blobs.Dir = p.BlobDir
		a.blobs.Reset(p.BlobDirs())
	} else {
		dir := a.BlobDir
		if dir == "" {
			dir = DefaultBlobDir
		}
		a.blobs.Dir = func(int64, map[string]int64) (string, error) { return dir, nil }
		a.blobs.Reset([]string{dir})
	}
}

// Init loads the enrollment (Run calls it; the daemon's methods may come first).
func (a *Agent) Init() { a.init() }

func poke(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (a *Agent) idlePhaseLocked() string {
	s := a.settings
	switch {
	case s == nil:
		return PhaseOff
	case s.Removed:
		return PhaseRemoved
	case !s.Enabled:
		return PhasePaused
	}
	return PhaseConnecting
}

func (a *Agent) setPhase(phase, message string, retryAt time.Time) {
	a.mu.Lock()
	a.phase, a.message, a.retryAt = phase, message, retryAt
	if phase == PhaseConnected {
		a.since = a.Now()
	}
	a.mu.Unlock()
}

func (a *Agent) current() *Settings {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.settings == nil {
		return nil
	}
	s := *a.settings
	return &s
}

func (a *Agent) save(s *Settings) error {
	if err := a.store.Save(s); err != nil {
		return err
	}
	a.mu.Lock()
	c := *s
	a.settings = &c
	a.mu.Unlock()
	return nil
}

// ---------------------------------------------------------------- the connection loop

// Run keeps the connection while the router is enrolled and the connection switched on, until ctx ends.
func (a *Agent) Run(ctx context.Context) {
	a.init()
	go a.telLoop(ctx)
	go a.watchLoop(ctx)
	go a.armLoop(ctx.Done())
	b := &Backoff{Random: a.Random}
	for ctx.Err() == nil {
		s := a.current()
		if s == nil || !s.Enabled || s.Removed {
			a.mu.Lock()
			a.phase, a.message, a.retryAt = a.idlePhaseLocked(), "", time.Time{}
			if a.phase == PhaseRemoved {
				a.message = removedMessage()
			}
			a.mu.Unlock()
			select {
			case <-a.kick:
			case <-ctx.Done():
				return
			}
			b.Reset()
			continue
		}
		// A poke from before this attempt (an enrollment, "connect") is served by it.
		select {
		case <-a.kick:
		default:
		}
		if s.RouterNode && a.Node != nil {
			// The server is reached over the router node: not before it is signed in.
			if ok, why := a.Node.RouterReady(); !ok {
				a.setPhase(PhaseConnecting, "Waiting for the "+config.DeviceWord+"'s Tailscale: "+why, time.Time{})
				t := time.NewTimer(nodeWait)
				select {
				case <-t.C:
				case <-a.kick:
					t.Stop()
				case <-ctx.Done():
					t.Stop()
					return
				}
				continue
			}
		}
		a.setPhase(PhaseConnecting, "Connecting to "+s.DisplayName()+"...", time.Time{})
		end := a.runSession(ctx, s)
		b.OnClosed(end.up)
		if ctx.Err() != nil {
			return
		}
		if end.removed {
			a.Logf("mgmt: the server refused this " + config.DeviceWord + "'s login: it was removed from the management server")
			if n := a.arms.dropAll(); n > 0 {
				a.Logf("mgmt: dropped %d arm(s) of pre-signed confirms without sending them", n)
			}
			if cur := a.current(); cur != nil && cur.Token == s.Token {
				cur.Removed = true
				if err := a.save(cur); err != nil {
					a.Logf("mgmt: %v", err)
				}
			}
			continue
		}
		if cur := a.current(); cur == nil || !cur.Enabled || cur.Removed || cur.Token != s.Token || cur.ServerURL != s.ServerURL {
			b.Reset() // switched off, removed or enrolled anew meanwhile
			continue
		}
		wait := b.Next()
		if a.confirmPending() && wait > 2*time.Second {
			wait = 2 * time.Second // a change waits for its confirmation: reach the server again quickly
		}
		if end.silent {
			wait = 0 // it died quietly: try again at once (after that, the usual backoff)
		}
		a.setPhase(PhaseWaiting, end.message, a.Now().Add(wait))
		a.Logf("mgmt: not connected (%s); next attempt in %d s", end.message, int(wait.Round(time.Second)/time.Second))
		t := time.NewTimer(wait)
		select {
		case <-t.C:
		case <-a.kick:
			t.Stop()
			b.Reset()
		case <-ctx.Done():
			t.Stop()
			return
		}
	}
}

// session is one connection.
type session struct {
	conn *Conn
	// linuxSent is a Linux board's accounts as hello or the last event of this connection told them: written before the
	// welcome, then by watchLoop only.
	linuxSent []byte

	mu       sync.Mutex
	welcomed bool
	problem  string
}

func (s *session) send(data []byte) error { return s.conn.WriteText(data) }

func (s *session) isWelcomed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.welcomed
}

func (s *session) setProblem(p string) {
	s.mu.Lock()
	s.problem = p
	s.mu.Unlock()
}

func (s *session) getProblem() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.problem
}

// end is how a connection ended: how long it was up, why (in words for the status), and whether the server refused
// the router.
type end struct {
	up      time.Duration
	message string
	removed bool
	silent  bool // no frame for SilentAfter on an open connection
}

func (a *Agent) dialer() *Dialer {
	if a.Dialer != nil {
		return a.Dialer
	}
	return &Dialer{TLS: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: a.rootCAs()}, Timeout: 20 * time.Second}
}

// rootCAs is the router's CA bundle (read once), else the system's.
func (a *Agent) rootCAs() *x509.CertPool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.roots != nil {
		return a.roots
	}
	if data, err := os.ReadFile(a.Paths.CAFile); err == nil {
		pool := x509.NewCertPool()
		if pool.AppendCertsFromPEM(data) {
			a.roots = pool
			return pool
		}
	}
	if pool, err := x509.SystemCertPool(); err == nil {
		return pool
	}
	return nil
}

func (a *Agent) runSession(ctx context.Context, s *Settings) end {
	header := [][2]string{{"Authorization", "Bearer " + s.Token}, {"User-Agent", "segapd/" + clip(a.Version, 20)}}
	conn, err := a.dialer().DialWSVia(ctx, WebSocketURL(s.ServerURL), s.ServerIPs, header)
	if err != nil {
		var he *HandshakeError
		if errors.As(err, &he) {
			if he.Code == 401 {
				return end{message: removedMessage(), removed: true}
			}
			return end{message: fmt.Sprintf("The server refused the connection (HTTP %d)", he.Code)}
		}
		return end{message: ConnectProblem(err, s.ServerURL, false, a.Now())}
	}
	ses := &session{conn: conn}
	opened := a.Now()
	conn.OnPong = a.onPong
	// Every frame of a welcomed connection (pings and pongs too) is the server not being silent (pre-signed confirms).
	conn.OnFrame = func() {
		if ses.isWelcomed() {
			a.arms.frame(a.Now())
		}
	}
	conn.ReadTimeout = a.SilentAfter
	alive := make(chan struct{})
	defer close(alive)
	go func() {
		// A ping every PingEvery; more often while confirms are held, so that a healthy connection is never silent for
		// their downMs (the server pings only every 30 s; its pongs count as frames).
		tick := armTick
		if a.PingEvery < tick {
			tick = a.PingEvery
		}
		t := time.NewTicker(tick)
		defer t.Stop()
		last := time.Now()
		for {
			select {
			case <-alive:
				return
			case <-t.C:
			}
			every := a.PingEvery
			if d := a.arms.pingEvery(); d > 0 && d < every {
				every = d
			}
			if time.Since(last)+tick/2 < every {
				continue
			}
			last = time.Now()
			if conn.Ping([]byte("keepalive")) != nil {
				conn.CloseNow()
				return
			}
		}
	}()
	a.mu.Lock()
	a.ses = ses
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		if a.ses == ses {
			a.ses = nil
		}
		a.mu.Unlock()
		conn.CloseNow()
		a.endWatch()
	}()
	stop := context.AfterFunc(ctx, func() { conn.Close(1001, "segapd stopping") })
	defer stop()
	a.setPhase(PhaseConnecting, "Signing in to "+s.DisplayName()+"...", time.Time{})
	a.cfgMu.Lock()
	rev := a.Host.ConfigRev()
	a.lastRev = rev
	a.cfgMu.Unlock()
	caps := a.Caps
	if caps == nil {
		caps = Caps
	}
	if err := ses.send(a.withLinuxUsers(s, ses, hello(a.Now().UnixMilli(), a.Host.Device(), a.Version, rev, caps))); err != nil {
		return end{message: "The connection was lost"}
	}
	timer := time.AfterFunc(welcomeTimeout, func() {
		if !ses.isWelcomed() {
			ses.setProblem("The server didn't answer the sign-in")
			conn.Close(1000, "no welcome")
		}
	})
	defer timer.Stop()
	for {
		op, data, err := conn.ReadMessage()
		up := a.Now().Sub(opened)
		if err != nil {
			return a.endOf(err, up, ses.getProblem(), s.ServerURL)
		}
		if op == opText {
			a.onText(s, ses, data)
		}
	}
}

func (a *Agent) endOf(err error, up time.Duration, problem, serverURL string) end {
	var ce *CloseError
	if errors.As(err, &ce) {
		switch ce.Code {
		case 4001:
			return end{up: up, message: removedMessage(), removed: true}
		case 4000:
			return end{up: up, message: "Another connection with this " + config.DeviceWord + "'s login replaced this one"}
		}
		if problem != "" {
			return end{up: up, message: problem}
		}
		msg := "The server closed the connection"
		if r := clip(ce.Reason, 120); r != "" {
			msg += ": " + r
		}
		return end{up: up, message: msg}
	}
	if problem != "" {
		return end{up: up, message: problem}
	}
	var ne net.Error
	return end{up: up, message: ConnectProblem(err, serverURL, true, a.Now()), silent: errors.As(err, &ne) && ne.Timeout()}
}

// Notify sends an event now when connected (in the background: the caller may hold its own locks), e.g.
// router.reconnecting just before GL's tethering is given back, which restarts the Tailscale the connection uses.
func (a *Agent) Notify(kind string, data map[string]any) {
	if ses := a.welcomedSession(); ses != nil {
		text := Evt(a.Now().UnixMilli(), kind, data)
		go func() { _ = ses.send(text) }()
	}
}

// ConnectProblem is why the server can't be reached, in the status's words.
func ConnectProblem(err error, serverURL string, connected bool, now time.Time) string {
	host := HostOf(serverURL)
	var dnsErr *net.DNSError
	var ne net.Error
	timeout := errors.As(err, &ne) && ne.Timeout()
	var certInvalid x509.CertificateInvalidError
	var unknownCA x509.UnknownAuthorityError
	var hostErr x509.HostnameError
	var alert tls.AlertError
	var recHdr tls.RecordHeaderError
	tlsErr := errors.As(err, &certInvalid) || errors.As(err, &unknownCA) || errors.As(err, &hostErr) || errors.As(err, &alert) ||
		errors.As(err, &recHdr) || strings.HasPrefix(err.Error(), "tls: ")
	switch {
	case errors.As(err, &dnsErr):
		return "Can't find " + host + ". The server is reachable only over Tailscale: check the " + config.DeviceWord + "'s own Tailscale and its DNS"
	case connected && timeout:
		return "The connection went silent"
	case tlsErr:
		msg := "The secure connection to " + host + " failed: " + err.Error()
		if errors.As(err, &certInvalid) && certInvalid.Reason == x509.Expired {
			msg += " (is the " + config.DeviceWord + "'s clock right? it says " + now.UTC().Format("2006-01-02 15:04") + " UTC)"
		}
		return clip(msg, 400)
	case timeout || errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.EHOSTUNREACH) || errors.Is(err, syscall.ENETUNREACH):
		return "Can't reach " + host + ". The server is reachable only over Tailscale: check the " + config.DeviceWord + "'s own Tailscale"
	case connected:
		return "The connection was lost"
	}
	return clip("Can't reach "+host+": "+err.Error(), 400)
}

func (a *Agent) onText(s *Settings, ses *session, data []byte) {
	var m struct {
		T string `json:"t"`
	}
	if json.Unmarshal(data, &m) != nil {
		return
	}
	switch m.T {
	case "welcome":
		w := ParseWelcome(data)
		// The welcome is a frame (counted before the connection is welcomed: see armLoop).
		a.arms.frame(a.Now())
		ses.mu.Lock()
		ses.welcomed = true
		ses.mu.Unlock()
		a.mu.Lock()
		a.welcome = w
		a.mu.Unlock()
		if cur := a.current(); cur != nil && cur.Token == s.Token && ((w.Name != "" && cur.DeviceName != w.Name) || cur.RouterKey != "") {
			if w.Name != "" {
				cur.DeviceName = w.Name
			}
			// Reached: the router node is signed in, its enrollment key isn't kept any longer.
			cur.RouterKey, cur.RouterKeyUntil = "", time.Time{}
			if err := a.save(cur); err != nil {
				a.Logf("mgmt: %v", err)
			}
		}
		a.setPhase(PhaseConnected, "", time.Time{})
		a.Logf("mgmt: connected to %s", s.DisplayName())
		a.confirmNow("the server answered again")
		a.watchBaseline()
		go a.flush(ses)
		go a.flushArmEvents(ses)
	case "req":
		r, ok := ParseReq(data)
		if !ok || !ses.isWelcomed() {
			return
		}
		select {
		case a.slots <- struct{}{}:
		default:
			_ = ses.send(ResError(r.ID, CodeBusy, "Too many requests at once", nil))
			return
		}
		go func() {
			defer func() { <-a.slots }()
			a.answer(ses, r)
		}()
	}
}

// flush sends the reports kept while offline (tel.batch), then has a fresh one made.
func (a *Agent) flush(ses *session) {
	items := a.buf.Items()
	sizes := make([]int, len(items))
	for i, it := range items {
		sizes[i] = len(it)
	}
	sent := 0
	for _, r := range BatchRanges(sizes, MaxBatchItems, MaxBatchBytes) {
		if ses.send(TelBatchText(items[r[0]:r[1]])) != nil {
			break
		}
		sent = r[1]
	}
	if sent > 0 {
		a.buf.RemoveFirst(sent)
		a.Logf("mgmt: sent %d report(s) kept while offline", sent)
	}
	poke(a.wakeTel)
}

// ---------------------------------------------------------------- requests

// reqState makes sure a request is answered exactly once: by its result, or by "timeout" when the result is late.
type reqState struct {
	mu       sync.Mutex
	finished bool
	expired  bool
}

// finish: the result is ready; false when the request was already answered with "timeout".
func (r *reqState) finish() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.expired {
		return false
	}
	r.finished = true
	return true
}

// expire: the time is up; false when the result was ready (it is sent instead).
func (r *reqState) expire() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.finished {
		return false
	}
	r.expired = true
	return true
}

type outcome struct {
	data  any
	err   error
	token string // an apply the server made, to confirm once the server is reached again
}

// answer runs a request and sends its one answer, a little before the server gives up waiting.
func (a *Agent) answer(ses *session, r Req) {
	timeout := time.Duration(r.TimeoutMs) * time.Millisecond
	budget := timeout - answerMargin
	if budget < minBudget {
		budget = minBudget
	}
	st := &reqState{}
	done := make(chan outcome, 1)
	go func() {
		out := a.runOp(r, st, timeout, a.Now().Add(budget))
		st.finish()
		done <- out
	}()
	t := time.NewTimer(budget)
	defer t.Stop()
	var out outcome
	select {
	case out = <-done:
	case <-t.C:
		if st.expire() {
			_ = ses.send(ResError(r.ID, CodeTimeout, fmt.Sprintf("No result within %d ms", r.TimeoutMs), nil))
			return
		}
		out = <-done
	}
	if out.err != nil {
		oe := asOpError(out.err)
		_ = ses.send(ResError(r.ID, oe.Code, oe.Message, oe.Details))
		return
	}
	err := ses.send(Res(r.ID, out.data))
	if out.token != "" {
		a.armConfirm(ses, out.token, err == nil)
	}
}

// change runs a config change the server asked for. The change's revision is the server's (not reported back) only
// when the answer goes out in time; a late one is left to the watcher (reported as config.changed) and its apply
// isn't confirmed (it is rolled back): the server heard "timeout".
func (a *Agent) change(st *reqState, f func() (*resultT, error)) (*resultT, string, error) {
	a.waitOwnConfirm(10 * time.Second)
	a.cfgMu.Lock()
	defer a.cfgMu.Unlock()
	res, err := f()
	inTime := st.finish()
	if err != nil {
		return nil, "", err
	}
	if !inTime {
		a.Logf("mgmt: a change from the server finished after its request timed out: it is not confirmed")
		return res, "", nil
	}
	a.lastRev = res.Rev
	return res, res.Token, nil
}

func (a *Agent) runOp(r Req, st *reqState, timeout time.Duration, deadline time.Time) outcome {
	h, args := a.Host, r.Args
	switch r.Op {
	case "config.get":
		a.cfgMu.Lock()
		cfg, rev, err := h.Config()
		if err == nil {
			a.lastRev = rev // a default config written now is the server's to fetch, not the user's change
		}
		a.cfgMu.Unlock()
		if err != nil {
			return outcome{err: err}
		}
		return outcome{data: map[string]any{"config": cfg, "rev": rev}}
	case "config.put":
		raw, ok := args["config"]
		if !ok || !isObject(raw) {
			return outcome{err: invalid("config is missing")}
		}
		var base string
		if json.Unmarshal(args["baseRev"], &base) != nil {
			return outcome{err: invalid("baseRev is missing")}
		}
		res, token, err := a.change(st, func() (*resultT, error) { return h.PutConfig(raw, base) })
		if err != nil {
			return outcome{err: err}
		}
		return outcome{data: changeResult(res, true), token: token}
	case "profile.select":
		id, err := argString(args, "id")
		if err != nil {
			return outcome{err: err}
		}
		res, token, err := a.change(st, func() (*resultT, error) { return h.SelectProfile(id) })
		if err != nil {
			return outcome{err: err}
		}
		return outcome{data: changeResult(res, false), token: token}
	case "network.enable":
		id, err := argString(args, "groupId")
		if err != nil {
			return outcome{err: err}
		}
		on, err := argBool(args, "on")
		if err != nil {
			return outcome{err: err}
		}
		res, token, err := a.change(st, func() (*resultT, error) { return h.SetNetworkEnabled(id, on) })
		if err != nil {
			return outcome{err: err}
		}
		return outcome{data: changeResult(res, false), token: token}
	case "hotspot.start", "hotspot.stop":
		a.waitOwnConfirm(10 * time.Second)
		var state string
		var err error
		if r.Op == "hotspot.start" {
			state, err = h.Start()
		} else {
			state, err = h.Stop()
		}
		if err != nil {
			return outcome{err: err}
		}
		return outcome{data: map[string]any{"state": state}}
	case "status.get":
		return outcome{data: a.snapshot()}
	case "watch.set":
		secs, err := argInt(args, "seconds", 0, 300, -1)
		if err != nil {
			return outcome{err: err}
		}
		return outcome{data: map[string]any{"until": a.setWatch(secs)}}
	case "logs.get":
		return a.logs(args)
	case "diag.ping":
		target, err := argString(args, "target")
		if err != nil {
			return outcome{err: err}
		}
		target = strings.TrimSpace(target)
		if !PingTargetOK(target) {
			return outcome{err: invalid("target must be an IPv4 address or a host name")}
		}
		count, err := argInt(args, "count", 1, 10, 4)
		if err != nil {
			return outcome{err: err}
		}
		secs, err := argInt(args, "timeoutS", 1, 10, 2)
		if err != nil {
			return outcome{err: err}
		}
		out, err := h.Ping(target, count, secs)
		if err != nil && out == "" {
			return outcome{err: &OpError{Code: CodeUnavailable, Message: "ping can't run on this " + config.DeviceWord + ": " + err.Error()}}
		}
		return outcome{data: PingResult(out, count)}
	case "node.http":
		return a.nodeHTTP(args, timeout)
	case "node.confirm.arm":
		return a.confirmArm(args)
	case "node.confirm.cancel":
		return a.confirmCancel(args)
	case "node.blob.put":
		p, err := ParseBlobPut(args)
		if err != nil {
			return outcome{err: err}
		}
		received, complete, err := a.blobs.Put(p)
		if err != nil {
			return outcome{err: err}
		}
		if complete {
			a.Logf("mgmt: firmware image %s received (%d bytes, SHA-256 checked)", p.ID, received)
		}
		return outcome{data: map[string]any{"blobId": p.ID, "received": received, "complete": complete}}
	case "node.blob.drop":
		var id string
		if json.Unmarshal(args["blobId"], &id) != nil || !idRe.MatchString(id) {
			return outcome{err: invalid("blobId must be 1-64 letters, digits or . _ : -")}
		}
		return outcome{data: map[string]any{"dropped": a.blobs.Drop(id)}}
	case "segapd.upgrade", "segapd.upgrade.status", "segapd.releases":
		u, ok := h.(Upgrader)
		if !ok {
			return outcome{err: &OpError{Code: CodeUnavailable, Message: "this agent can't upgrade SegAP"}}
		}
		switch r.Op {
		case "segapd.upgrade":
			version, err := argString(args, "version")
			if err != nil {
				return outcome{err: err}
			}
			var base string
			_ = json.Unmarshal(args["base"], &base)
			res, err := u.SegapdUpgrade(version, base)
			if err != nil {
				return outcome{err: err}
			}
			return outcome{data: res}
		case "segapd.upgrade.status":
			return outcome{data: u.SegapdUpgradeStatus()}
		default:
			res, err := u.SegapdReleases(deadline.Add(-time.Second))
			if err != nil {
				return outcome{err: err}
			}
			return outcome{data: res}
		}
	case linuxUsersOp:
		return a.linuxPasswdSet(args, deadline)
	case "rc32.login.set":
		s, _ := argString(args, "serial")
		serial := config.NormalizeSerial(s)
		if serial == "" {
			return outcome{err: invalid("serial is not an RC32 serial number")}
		}
		var user, pass string
		_ = json.Unmarshal(args["user"], &user)
		if json.Unmarshal(args["pass"], &pass) != nil {
			return outcome{err: invalid("pass is missing")}
		}
		user = strings.TrimSpace(user)
		if len(user) > 64 || len(pass) > 128 || strings.Contains(user, ":") || strings.ContainsFunc(user+pass, func(c rune) bool { return c < ' ' }) {
			return outcome{err: invalid("user or pass is not valid")}
		}
		if err := h.SetBoardLogin(serial, user, pass); err != nil {
			return outcome{err: err}
		}
		return outcome{data: map[string]any{}}
	case "usb.pair":
		return a.usbPair(args, timeout)
	case "ts.authkey":
		group, err := argString(args, "group")
		if err != nil {
			return outcome{err: err}
		}
		key, err := argString(args, "key")
		if err != nil {
			return outcome{err: err}
		}
		// hostname (optional): the machine name the server wants (server/NODE-NAMING.md); one that isn't a DNS label
		// is ignored, so the node keeps its own.
		var hostname string
		if json.Unmarshal(args["hostname"], &hostname) != nil || !ts.ValidHostname(hostname) {
			if hostname != "" {
				a.Logf("mgmt: ts.authkey: hostname %q is not a machine name: ignored", clip(hostname, 80))
			}
			hostname = ""
		}
		state, err := h.TsAuthKey(group, key, hostname, deadline)
		if err != nil {
			return outcome{err: err}
		}
		return outcome{data: map[string]any{"state": state}}
	case "ts.logout":
		group, err := argString(args, "group")
		if err != nil {
			return outcome{err: err}
		}
		nodeID, err := h.TsLogout(group, deadline.Add(-time.Second))
		if err != nil {
			return outcome{err: err}
		}
		data := map[string]any{"state": "NeedsLogin"}
		if nodeID != "" {
			data["nodeId"] = nodeID
		}
		return outcome{data: data}
	}
	return outcome{err: &OpError{Code: CodeUnknownOp, Message: "Unknown op '" + clip(r.Op, 64) + "'"}}
}

func (a *Agent) logs(args map[string]json.RawMessage) outcome {
	kind, err := argString(args, "kind")
	if err != nil {
		return outcome{err: err}
	}
	lines, err := argInt(args, "lines", 1, MaxLogLines, DefaultLogLines)
	if err != nil {
		return outcome{err: err}
	}
	switch kind {
	case "app":
		return outcome{data: map[string]any{"text": strings.Join(a.Host.AppLog(lines), "\n")}}
	case "radio", "usb":
		text, err := a.Host.SystemLog(kind, lines)
		if err != nil {
			first, _, _ := strings.Cut(err.Error(), "\n")
			return outcome{err: &OpError{Code: CodeUnavailable, Message: "The " + config.DeviceWord + "'s log can't be read: " + first}}
		}
		return outcome{data: map[string]any{"text": text}}
	}
	return outcome{err: invalid("kind must be app, radio or usb")}
}

// usbPair is usb.pair (server/PROTOCOL.md): prepare a board on the router's USB for management over its console.
func (a *Agent) usbPair(args map[string]json.RawMessage, reqTimeout time.Duration) outcome {
	plan, serial, err := ParsePairArgs(args)
	if err != nil {
		return outcome{err: err}
	}
	// Several console exchanges: an answer the server stopped waiting for would lose a pairing.
	if reqTimeout < MinPairTimeout {
		return outcome{err: invalid("usb.pair needs timeoutMs of at least %d", MinPairTimeout.Milliseconds())}
	}
	res, err := a.Host.PairBoard(serial, plan)
	if err != nil {
		var pe *usb.PairError
		if errors.As(err, &pe) {
			return outcome{err: &OpError{Code: pe.Code, Message: pe.Message}}
		}
		return outcome{err: err}
	}
	return outcome{data: res}
}

func (a *Agent) nodeHTTP(args map[string]json.RawMessage, reqTimeout time.Duration) outcome {
	r, err := parseRelay(args, reqTimeout)
	if err != nil {
		return outcome{err: err}
	}
	data, err := a.relay(r)
	if err != nil {
		return outcome{err: err}
	}
	return outcome{data: data}
}

func (a *Agent) boardDial() func(network, addr string, timeout time.Duration) (net.Conn, error) {
	if a.BoardDial != nil {
		return a.BoardDial
	}
	return net.DialTimeout
}

// relay sends a node.http call (also an armed confirm being delivered) and returns its data.
func (a *Agent) relay(r *relayReq) (map[string]any, error) {
	var image io.Reader
	var imageSize int64
	if r.blob != nil {
		f, size, done, err := a.blobs.openBlob(r.blob.id)
		if err != nil {
			return nil, err
		}
		defer done()
		image, imageSize = f, size
	}
	dest, err := resolveTarget(r, a.Host.RelayBoards())
	if err != nil {
		return nil, err
	}
	headers := [][2]string{{"X-Requested-With", "SegAP"}, {"Cache-Control", "no-cache"}, {"Accept-Encoding", "identity"}}
	if r.authHeader != "" {
		// A signed request carries its own proof: never Basic auth with it (docs/MGMT.md §11).
		headers = append(headers, [2]string{AuthHeader, r.authHeader})
	} else {
		login := r.auth
		if login == nil && dest.loginSerial != "" {
			u, p := a.Host.BoardLogin(dest.loginSerial)
			login = &[2]string{u, p}
		}
		if login != nil {
			headers = append(headers, [2]string{"Authorization", "Basic " + basicAuth(login[0], login[1])})
		}
	}
	var body []byte
	var stream io.Reader
	var length int64
	if r.method == "POST" {
		ct := r.contentType
		if ct == "" {
			ct = "application/json"
		}
		if r.blob != nil {
			stream, length, ct = multipartBody(boundary(), r.blob, image, imageSize)
		} else {
			body = r.body
			if body == nil {
				body = []byte{}
			}
			stream, length = bytes.NewReader(body), int64(len(body))
		}
		headers = append(headers, [2]string{"Content-Type", ct})
	}
	path := r.path
	if r.query != "" {
		path += "?" + r.query
	}
	var head *usb.Head
	var resp []byte
	if dest.via == nil && r.blob == nil {
		head, resp, err = a.Host.HTTP(r.method, dest.host, dest.port, path, headers, body, r.timeout)
	} else {
		connect := r.timeout
		if connect > 10*time.Second {
			connect = 10 * time.Second
		}
		c := &usb.HTTP{Port: dest.port, Connect: connect, Read: r.timeout, Dial: a.boardDial()}
		if dest.via != nil {
			c.Dial = tunnelDial(a.boardDial(), dest.peer, *dest.via, dest.host, dest.port)
		}
		head, resp, err = c.Stream(r.method, dest.host, path, headers, stream, length, MaxRelayBody+1)
	}
	if err != nil {
		var te *TunnelError
		if errors.As(err, &te) {
			return nil, tunnelOpError(te, r.via.token)
		}
		var ne net.Error
		if errors.As(err, &ne) && ne.Timeout() {
			return nil, &OpError{Code: CodeTimeout, Message: fmt.Sprintf("The board didn't answer within %d ms", r.timeout.Milliseconds())}
		}
		if strings.Contains(err.Error(), "too large") {
			return nil, &OpError{Code: CodeFailed, Message: "The board's answer is larger than 256 KB"}
		}
		msg := err.Error()
		if r.via != nil {
			msg = strings.ReplaceAll(msg, r.via.token, "…")
		}
		return nil, &OpError{Code: CodeUnavailable, Message: "Can't reach the board: " + msg}
	}
	if len(resp) > MaxRelayBody {
		return nil, &OpError{Code: CodeFailed, Message: "The board's answer is larger than 256 KB"}
	}
	return relayResult(head.Code, head.Header["content-type"], resp, head.Header), nil
}

// boundary is a multipart boundary of segapd's own.
func boundary() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return "segap-" + hex.EncodeToString(b)
}

// ---------------------------------------------------------------- confirming the server's changes

// armConfirm: an apply the server made waits for its confirmation. It is confirmed once the server is reached again
// after the answer went out: the pong to a ping sent now on this connection, or the welcome of a new connection.
// Until then (at most the rollback time) the router restores the previous config by itself.
func (a *Agent) armConfirm(ses *session, token string, sent bool) {
	ping := "confirm-" + token
	if len(ping) > 100 {
		ping = ping[:100]
	}
	a.mu.Lock()
	a.pc = &pendingConfirm{token: token, ping: ping, deadline: a.Now().Add(confirmWithin)}
	a.mu.Unlock()
	if sent {
		if err := ses.conn.Ping([]byte(ping)); err == nil {
			return
		}
	}
	a.Logf("mgmt: a change from the server waits for the server to be reached again (else it is rolled back)")
}

func (a *Agent) onPong(p []byte) {
	a.mu.Lock()
	match := a.pc != nil && string(p) == a.pc.ping
	a.mu.Unlock()
	if match {
		a.confirmNow("the server is still reachable")
	}
}

// confirmNow confirms the pending change, if any.
func (a *Agent) confirmNow(why string) {
	a.mu.Lock()
	pc := a.pc
	a.pc = nil
	a.mu.Unlock()
	if pc == nil {
		return
	}
	if !a.Now().Before(pc.deadline) {
		a.Logf("mgmt: the server's change was not confirmed in time: rolled back")
		return
	}
	if err := a.Host.Confirm(pc.token); err != nil {
		a.Logf("mgmt: confirming the server's change: %v", err)
		return
	}
	a.Logf("mgmt: the server's change is kept (%s)", why)
}

func (a *Agent) confirmPending() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.pc != nil && a.Now().Before(a.pc.deadline)
}

// waitOwnConfirm waits (at most max) until a change of the server's own is confirmed, before another one.
func (a *Agent) waitOwnConfirm(max time.Duration) {
	until := a.Now().Add(max)
	for a.confirmPending() && a.Now().Before(until) {
		time.Sleep(100 * time.Millisecond)
	}
}

// ---------------------------------------------------------------- telemetry

func (a *Agent) watching() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.Now().Before(a.watchUntil)
}

// setWatch is watch mode for seconds (0 stops); it returns until when (epoch ms).
func (a *Agent) setWatch(seconds int) int64 {
	now := a.Now()
	a.mu.Lock()
	if seconds == 0 {
		a.watchUntil = time.Time{}
	} else {
		a.watchUntil = now.Add(time.Duration(seconds) * time.Second)
	}
	until := a.watchUntil
	a.mu.Unlock()
	a.Host.Watch(seconds)
	poke(a.wakeTel)
	if seconds == 0 {
		return now.UnixMilli()
	}
	return until.UnixMilli()
}

func (a *Agent) endWatch() {
	a.mu.Lock()
	was := a.Now().Before(a.watchUntil)
	a.watchUntil = time.Time{}
	a.mu.Unlock()
	if was {
		a.Host.Watch(0)
	}
}

func (a *Agent) snapshot() TelBody {
	watched := a.watching()
	b := a.Host.Snapshot(watched)
	b.Time, b.Watch = a.Now().UnixMilli(), watched
	return b
}

func (a *Agent) welcomedSession() *session {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.ses != nil && a.ses.isWelcomed() {
		return a.ses
	}
	return nil
}

// telLoop makes a report every intervalS (watchIntervalS while watched) while the router is enrolled and the
// connection switched on: sent when connected, else kept for later.
func (a *Agent) telLoop(ctx context.Context) {
	for {
		a.mu.Lock()
		w := a.welcome
		watched := a.Now().Before(a.watchUntil)
		a.mu.Unlock()
		wait := time.Duration(DefaultIntervalS) * time.Second
		if w.IntervalS > 0 {
			wait = time.Duration(w.IntervalS) * time.Second
		}
		if watched {
			wait = time.Duration(DefaultWatchIntervalS) * time.Second
			if w.WatchIntervalS > 0 {
				wait = time.Duration(w.WatchIntervalS) * time.Second
			}
		}
		t := time.NewTimer(wait)
		select {
		case <-t.C:
		case <-a.wakeTel:
			t.Stop()
		case <-ctx.Done():
			t.Stop()
			return
		}
		if s := a.current(); s == nil || !s.Enabled || s.Removed {
			continue
		}
		body := a.snapshot()
		n := a.seq.Next()
		text := marshal(struct {
			T   string `json:"t"`
			Seq int64  `json:"seq"`
			TelBody
		}{"tel", n, body})
		if ses := a.welcomedSession(); ses == nil || ses.send(text) != nil {
			a.buf.Add(text, body.Time, n)
		}
		a.mu.Lock()
		a.lastTelAt = a.Now()
		a.mu.Unlock()
	}
}

// ---------------------------------------------------------------- events

type watchState struct {
	engine string
	serial map[string]bool
}

func (a *Agent) watchBaseline() {
	state, _ := a.Host.EngineState()
	serials := map[string]bool{}
	for _, s := range a.Host.BoardSerials() {
		serials[s] = true
	}
	a.wmu.Lock()
	a.wst = &watchState{engine: state, serial: serials}
	a.wmu.Unlock()
}

// watchLoop sends the events while connected: config.changed (a change made on the router: LuCI, a rollback),
// hotspot.state, rc32.attached / rc32.detached.
func (a *Agent) watchLoop(ctx context.Context) {
	t := time.NewTicker(watchEvery)
	defer t.Stop()
	for {
		select {
		case <-t.C:
		case <-ctx.Done():
			return
		}
		ses := a.welcomedSession()
		if ses == nil {
			continue
		}
		a.watchOnce(ses)
		a.watchLinuxUsers(ses)
	}
}

func (a *Agent) watchOnce(ses *session) {
	now := a.Now().UnixMilli()
	a.cfgMu.Lock()
	if rev := a.Host.ConfigRev(); rev != "" && rev != a.lastRev {
		if cfg, crev, err := a.Host.Config(); err == nil {
			if ses.send(Evt(now, "config.changed", map[string]any{"rev": crev, "config": cfg})) == nil {
				a.lastRev = crev
			}
		}
	}
	a.cfgMu.Unlock()
	a.wmu.Lock()
	defer a.wmu.Unlock()
	last := a.wst
	if last == nil {
		return
	}
	state, reason := a.Host.EngineState()
	if state != last.engine {
		if ses.send(Evt(now, "hotspot.state", map[string]any{"state": state, "reason": reason})) == nil {
			last.engine = state
		}
	}
	serials := map[string]bool{}
	for _, s := range a.Host.BoardSerials() {
		serials[s] = true
		if !last.serial[s] {
			_ = ses.send(Evt(now, "rc32.attached", map[string]any{"serial": s, "linkId": nullable(a.Host.LinkOfSerial(s))}))
		}
	}
	for s := range last.serial {
		if !serials[s] {
			_ = ses.send(Evt(now, "rc32.detached", map[string]any{"serial": s, "linkId": nullable(a.Host.LinkOfSerial(s))}))
		}
	}
	last.serial = serials
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// ---------------------------------------------------------------- the local methods

// EnrollParams are mgmt_enroll's: the server's address and the code, or the enrollment link; publicUrl (or the
// link's p=) is the server's enrollment published with Tailscale Funnel, for a router without Tailscale.
type EnrollParams struct {
	ServerURL string `json:"serverUrl"`
	Server    string `json:"server"`
	Code      string `json:"code"`
	Link      string `json:"link"`
	PublicURL string `json:"publicUrl"`
}

// EnrollResult is mgmt_enroll's answer.
type EnrollResult struct {
	OK         bool   `json:"ok"`
	ServerURL  string `json:"serverUrl"`
	ServerName string `json:"serverName"`
	DeviceID   string `json:"deviceId"`
	// Via: "tailnet" (the server's own address) or "public" (its public enrollment address).
	Via string `json:"via"`
	// RouterNode: the router reaches the server over SegAP's router-level Tailscale node, starting now.
	RouterNode bool `json:"routerNode,omitempty"`
	// Message says what comes next when there is something to do (a login link to open).
	Message string `json:"message,omitempty"`
}

// Enroll enrolls the router with a server (enrolling again replaces the old enrollment) and connects. When the
// server's own address can't be reached and a public address is given, the enrollment goes there; a router without
// Tailscale of its own then asks for a one-off key (needsTailnet) and SegAP's router node joins the tailnet with it.
func (a *Agent) Enroll(p EnrollParams) (*EnrollResult, error) {
	a.init()
	addr := strings.TrimSpace(p.ServerURL)
	if addr == "" {
		addr = strings.TrimSpace(p.Server)
	}
	code := strings.TrimSpace(p.Code)
	link := strings.TrimSpace(p.Link)
	pub := strings.TrimSpace(p.PublicURL)
	if link == "" && strings.HasPrefix(strings.ToLower(addr), "segap:") {
		link = addr
	}
	pubURL := ""
	if pub != "" {
		if pubURL = PublicEnrollURL(pub); pubURL == "" {
			return nil, errors.New("The public enrollment address must be an https address, like https://segap-mgmt.your-tailnet.ts.net:8443")
		}
	}
	if link != "" {
		u, c, lp, err := ParseDeepLink(link)
		if err != nil {
			return nil, err
		}
		addr, code = u, c
		if pubURL == "" {
			pubURL = lp
		}
	}
	base := NormalizeURL(addr)
	if base == "" && pubURL == "" {
		return nil, errors.New("Enter the server's address, like https://segap-mgmt.your-tailnet.ts.net")
	}
	if len(code) < 4 || len(code) > 64 {
		return nil, errors.New("Enter the enrollment code the server shows")
	}
	ctx, cancel := context.WithTimeout(context.Background(), enrollTimeout+tailnetTry)
	defer cancel()
	dev := a.Host.Device()
	var e *Enrolled
	via := "tailnet"
	if base != "" {
		d := a.dialer()
		if pubURL != "" {
			c := *d
			c.Timeout = tailnetTry
			d = &c
		}
		// Enrolling again over a router node: the server's tailnet IPs as the connection uses them.
		var ips []string
		if old := a.current(); old != nil && old.RouterNode && HostOf(old.ServerURL) == HostOf(base) {
			ips = old.ServerIPs
		}
		status, resp, err := d.PostJSON(ctx, EnrollURL(base), ips, EnrollBody(code, dev, a.Version, false))
		switch {
		case err == nil && status != 200:
			return nil, errors.New(EnrollError(status, resp))
		case err == nil:
			if e = ParseEnrolled(resp); e == nil {
				return nil, errors.New("The server's answer isn't a SegAP enrollment")
			}
		case pubURL == "":
			return nil, errors.New(ConnectProblem(err, base, false, a.Now()))
		default:
			a.Logf("mgmt: %s can't be reached (%s): enrolling through its public address", HostOf(base), clip(err.Error(), 200))
		}
	}
	routerNode, message := false, ""
	if e == nil {
		via = "public"
		why, own := "this segapd has no router node", false
		if a.Node != nil {
			why, own = a.Node.RouterPossible()
		}
		if why != "" && !own {
			return nil, errors.New("The server is reachable only over Tailscale, and this " + config.DeviceWord + " can't run it: " + why)
		}
		routerNode = why == ""
		status, resp, err := a.dialer().PostJSONPublic(ctx, pubURL, EnrollBody(code, dev, a.Version, routerNode), a.Logf)
		if err != nil {
			return nil, errors.New(clip("Can't reach the server's public enrollment address "+HostOf(pubURL)+": "+err.Error(), 400))
		}
		if status != 200 {
			return nil, errors.New(EnrollError(status, resp))
		}
		if e = ParseEnrolled(resp); e == nil {
			return nil, errors.New("The server's answer isn't a SegAP enrollment")
		}
		if base == "" && e.Tailscale != nil && e.Tailscale.Server.Name != "" {
			base = NormalizeURL(e.Tailscale.Server.Name)
		}
		if base == "" {
			return nil, errors.New("The server didn't give its tailnet address: enroll with its address and the public one")
		}
		switch {
		case own:
			message = why + ": it must be signed in to the server's tailnet for the connection"
		case e.Tailscale == nil || e.Tailscale.AuthKey == "":
			message = "The server gave no Tailscale key"
			if r := clip(e.Reason, 200); r != "" {
				message += " (" + r + ")"
			}
			message += ": sign the " + config.DeviceWord + "'s Tailscale in with its login link (Management page, or segapd ctl mgmt_status)"
		}
	}
	// Reports kept for another server (or an old enrollment) aren't the new one's business, nor its confirms.
	a.buf.Clear()
	a.arms.dropAll()
	s := &Settings{ServerURL: base, DeviceID: e.DeviceID, Token: e.Token, ServerName: e.ServerName, Enabled: true, RouterNode: routerNode}
	if old := a.current(); via == "tailnet" && old != nil && old.RouterNode && a.Node != nil {
		// Reached over the tailnet with a router node running: it stays (it may be how the server is reached).
		s.RouterNode = true
		if HostOf(old.ServerURL) == HostOf(base) {
			s.ServerIPs = old.ServerIPs
		}
	}
	if t := e.Tailscale; t != nil && len(t.Server.IPs) > 0 && (t.Server.Name == "" || strings.EqualFold(t.Server.Name, HostOf(base))) {
		s.ServerIPs = t.Server.IPs
	}
	var routerKey, routerHost string
	var routerUntil time.Time
	if routerNode {
		routerHost = dev.Name
		if t := e.Tailscale; t != nil {
			routerKey, routerUntil = t.AuthKey, t.Expires(a.Now())
			if t.Hostname != "" {
				routerHost = t.Hostname
			}
		}
		s.RouterHostname, s.RouterKey, s.RouterKeyUntil = routerHost, routerKey, routerUntil
	}
	if err := a.save(s); err != nil {
		return nil, err
	}
	a.Logf("mgmt: enrolled with %s as %s (%s)", HostOf(base), e.DeviceID, via)
	if routerNode {
		a.Node.RouterStart(routerKey, routerHost, routerUntil)
	}
	if message != "" {
		a.Logf("mgmt: %s", message)
	}
	a.closeSession(1000, "enrolled again")
	poke(a.kick)
	return &EnrollResult{OK: true, ServerURL: base, ServerName: e.ServerName, DeviceID: e.DeviceID, Via: via, RouterNode: s.RouterNode,
		Message: message}, nil
}

func (a *Agent) closeSession(code int, reason string) {
	a.mu.Lock()
	ses := a.ses
	a.mu.Unlock()
	if ses != nil {
		ses.conn.Close(code, reason)
	}
}

// SetEnabled switches the connection on (and tries at once) or off (the enrollment stays).
func (a *Agent) SetEnabled(on bool) error {
	a.init()
	s := a.current()
	if s == nil {
		return errors.New("this " + config.DeviceWord + " is not enrolled with a management server")
	}
	s.Enabled = on
	if err := a.save(s); err != nil {
		return err
	}
	a.mu.Lock()
	a.phase, a.message, a.retryAt = a.idlePhaseLocked(), "", time.Time{}
	a.mu.Unlock()
	if !on {
		a.closeSession(1000, "agent stopped")
		a.Logf("mgmt: connection switched off")
	} else {
		a.Logf("mgmt: connection switched on")
	}
	poke(a.kick)
	return nil
}

// Remove forgets the server: disconnects, deletes the enrollment and the reports kept for it, and removes the router
// node (signed out, stopped, its state deleted: waited for a few seconds, then it goes on in the background).
func (a *Agent) Remove() error {
	a.init()
	a.closeSession(1000, "agent removed")
	if a.Node != nil && a.Node.RouterRemove() {
		until := time.Now().Add(removeWait)
		for a.Node.RouterRemoving() && time.Now().Before(until) {
			time.Sleep(200 * time.Millisecond)
		}
	}
	if err := a.store.Clear(); err != nil {
		return err
	}
	a.mu.Lock()
	had := a.settings != nil
	a.settings = nil
	a.phase, a.message, a.retryAt = PhaseOff, "", time.Time{}
	a.mu.Unlock()
	a.buf.Clear()
	a.arms.dropAll()
	if had {
		a.Logf("mgmt: the enrollment was removed")
	}
	poke(a.kick)
	return nil
}

// StatusView is mgmt_status's answer (never the token).
type StatusView struct {
	Enrolled   bool   `json:"enrolled"`
	ServerURL  string `json:"serverUrl,omitempty"`
	ServerName string `json:"serverName,omitempty"`
	DeviceID   string `json:"deviceId,omitempty"`
	DeviceName string `json:"deviceName,omitempty"`
	Enabled    bool   `json:"enabled"`
	Removed    bool   `json:"removed,omitempty"`
	Phase      string `json:"phase"`
	Message    string `json:"message,omitempty"`
	RetryAt    int64  `json:"retryAt,omitempty"` // epoch ms
	Since      int64  `json:"since,omitempty"`   // connected since (epoch ms)
	Buffered   int    `json:"buffered"`          // reports waiting for the connection
	LastTelAt  int64  `json:"lastTelAt,omitempty"`
	Watched    bool   `json:"watched,omitempty"`
	// Running: the agent runs (false from `segapd ctl` without the daemon).
	Running bool `json:"running"`
	// RouterNode is SegAP's router-level Tailscale node (P5b), when there is one.
	RouterNode *ts.RouterNodeStatus `json:"routerNode,omitempty"`
}

// Status is mgmt_status.
func (a *Agent) Status() StatusView {
	a.init()
	var rn *ts.RouterNodeStatus
	if a.Node != nil {
		rn = a.Node.RouterStatus()
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	v := StatusView{Phase: a.phase, Message: a.message, Buffered: a.buf.Len(), Running: true, Watched: a.Now().Before(a.watchUntil),
		RouterNode: rn}
	if s := a.settings; s != nil {
		v.Enrolled, v.ServerURL, v.ServerName, v.DeviceID, v.DeviceName = true, s.ServerURL, s.ServerName, s.DeviceID, s.DeviceName
		v.Enabled, v.Removed = s.Enabled, s.Removed
	}
	if !a.retryAt.IsZero() && a.phase == PhaseWaiting {
		v.RetryAt = a.retryAt.UnixMilli()
	}
	if a.phase == PhaseConnected && !a.since.IsZero() {
		v.Since = a.since.UnixMilli()
	}
	if !a.lastTelAt.IsZero() {
		v.LastTelAt = a.lastTelAt.UnixMilli()
	}
	return v
}

// OfflineStatus is mgmt_status without the daemon: the enrollment as saved.
func OfflineStatus(s system.System, p Paths) StatusView {
	st := &Store{Sys: s, File: p.Settings}
	v := StatusView{Phase: PhaseOff, Message: "segapd is not running"}
	if x := st.Load(); x != nil {
		v.Enrolled, v.ServerURL, v.ServerName, v.DeviceID, v.DeviceName = true, x.ServerURL, x.ServerName, x.DeviceID, x.DeviceName
		v.Enabled, v.Removed = x.Enabled, x.Removed
	}
	return v
}
