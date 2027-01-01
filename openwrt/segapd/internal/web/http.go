package web

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/gate"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/roothelper"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
)

const (
	maxCall = 512 << 10 // bytes of a method's arguments
	maxForm = 4 << 10   // of the other requests
	// What a visitor still sends when the answer is clear already is read and thrown away, up to maxRest and for restTime.
	maxRest  = 64 << 10
	restTime = 2 * time.Second
	// maxLogins at the same time wait for the helper, which takes only a few connections: the sessions need it, too.
	maxLogins = 3
	loginWait = 10 * time.Second
)

// refusal is an answer that is not the wanted one: a code for the page, a sentence for people.
type refusal struct {
	Status    int
	Code      string
	Message   string
	TriesLeft int
	WaitS     int
}

func (r *refusal) Error() string { return r.Message }

// errorBody is how every error under /api looks.
type errorBody struct {
	Error     string          `json:"error"`
	Code      string          `json:"code"`
	Details   json.RawMessage `json:"details,omitempty"`
	TriesLeft int             `json:"triesLeft,omitempty"`
	WaitS     int             `json:"waitS,omitempty"`
}

var (
	errLogin    = &refusal{401, "login", "Log in first.", 0, 0}
	errSite     = &refusal{403, "cross_site", "This request doesn't come from SegAP's page.", 0, 0}
	errType     = &refusal{415, "content_type", "The request must be JSON.", 0, 0}
	errMethod   = &refusal{405, "method", "This address takes another kind of request.", 0, 0}
	errNotFound = &refusal{404, "not_found", "There is nothing at this address.", 0, 0}
	errLarge    = &refusal{413, gate.CodeTooLarge, "The request is too long.", 0, 0}
	errBody     = &refusal{400, gate.CodeInvalid, "The request can't be read.", 0, 0}
	errBusy     = &refusal{423, gate.CodeBusy, "Too many logins at the same time: try again.", 0, 0}
	errSet      = &refusal{403, "already_set", "There is a password already: log in.", 0, 0}
	errChanged  = &refusal{403, "changed", "The password was changed at this moment: log in again.", 0, 0}
)

// csp: everything from here, nothing inline but styles, which Mantine sets on its elements.
const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; " +
	"connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Content-Security-Policy", csp)
	h.Set("X-Frame-Options", "DENY")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	// No Strict-Transport-Security: it would count for every port of the device, also for the owner's other pages.
	local, _ := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	if !s.names.right(r.Host, hostOf(local), s.Options.Hostname()) {
		// Another site's name that points here (DNS rebinding), or a name nobody told SegAP.
		readRest(w, r)
		h.Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusMisdirectedRequest)
		_, _ = io.WriteString(w, "SegAP's page has another address: https://"+net.JoinHostPort(withoutZone(hostOf(local)), strconv.Itoa(s.Options.Port))+"\n")
		return
	}
	// The path as the client wrote it decides nothing: "//api/x" and "/x/../api" are under /api, too.
	switch p := path.Clean("/" + r.URL.Path); {
	case p == "/api" || strings.HasPrefix(p, "/api/"):
		h.Set("Cache-Control", "no-store")
		s.api(w, r)
	default:
		s.page(w, r, p)
	}
}

func (s *Server) api(w http.ResponseWriter, r *http.Request) {
	var res any
	err := sameSite(r)
	if err == nil {
		res, err = s.answer(w, r)
	}
	readRest(w, r)
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(writeTime))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) answer(w http.ResponseWriter, r *http.Request) (any, error) {
	if r.URL.Path == "/api/session" {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			return nil, errMethod
		}
		return s.session(r)
	}
	method, isCall := strings.CutPrefix(r.URL.Path, "/api/rpc/")
	forms := map[string]func(http.ResponseWriter, *http.Request) (any, error){
		"/api/setup": s.setup, "/api/login": s.login, "/api/logout": s.logout, "/api/password": s.password, "/api/keep": s.keep,
	}
	form := forms[r.URL.Path]
	if form == nil && !isCall {
		return nil, errNotFound
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		return nil, errMethod
	}
	if err := fromPage(r); err != nil {
		return nil, err
	}
	if isCall {
		return s.call(w, r, method)
	}
	return form(w, r)
}

// sameSite refuses what another site's page asks, as far as the browser says so.
func sameSite(r *http.Request) error {
	switch r.Header.Get("Sec-Fetch-Site") {
	case "", "same-origin", "none": // none: typed in by the user
	default:
		return errSite
	}
	if o := r.Header.Values("Origin"); len(o) > 1 || len(o) == 1 && !strings.EqualFold(o[0], "https://"+r.Host) {
		return errSite
	}
	return nil
}

// fromPage checks what every POST needs. A page of another site can't send this header without asking first (CORS), and
// nobody here says yes. Nor can a plain form send this type.
func fromPage(r *http.Request) error {
	if r.Header.Get("X-Requested-With") != "segap-ui" || r.Header.Get("Sec-Fetch-Site") == "none" {
		return errSite
	}
	t, p, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if cs := p["charset"]; err != nil || t != "application/json" || cs != "" && !strings.EqualFold(cs, "utf-8") {
		return errType
	}
	return nil
}

// readRest reads what is left of a body nobody asked for, before its answer goes out. A client that wants the connection
// closed after it ("Connection: close") gets it closed at once, and one that is still writing then loses the answer: 26 of
// 100 did. A stranger who sends more, or slowly, gets the answer all the same, and the connection ends.
func readRest(w http.ResponseWriter, r *http.Request) {
	if r.Body == http.NoBody || r.Header.Get("Expect") != "" { // such a client waits with the body
		return
	}
	c := http.NewResponseController(w)
	_ = c.SetReadDeadline(time.Now().Add(restTime))
	if _, err := io.Copy(io.Discard, http.MaxBytesReader(w, r.Body, maxRest)); err == nil {
		_ = c.SetReadDeadline(time.Time{})
	}
	r.Body = http.NoBody
}

// read reads the whole body. After it the call may take longer than the reading may.
func read(w http.ResponseWriter, r *http.Request, max int64) ([]byte, error) {
	if r.ContentLength > max {
		return nil, errLarge
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, max))
	r.Body = http.NoBody // nothing is left for readRest
	var large *http.MaxBytesError
	if errors.As(err, &large) {
		return nil, errLarge
	}
	if err != nil {
		return nil, errBody
	}
	_ = http.NewResponseController(w).SetReadDeadline(time.Time{})
	return data, nil
}

// readForm reads a small body with only the fields of v. Its errors say nothing of the text, which may be a password.
func readForm(w http.ResponseWriter, r *http.Request, v any) error {
	data, err := read(w, r, maxForm)
	if err != nil {
		return err
	}
	d := json.NewDecoder(strings.NewReader(string(data)))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil {
		return errBody
	}
	if _, err := d.Token(); err != io.EOF {
		return errBody
	}
	return nil
}

func cookie(r *http.Request) string {
	c, err := r.Cookie(cookieName)
	if err != nil {
		return ""
	}
	return c.Value
}

func setCookie(w http.ResponseWriter, token string) {
	c := &http.Cookie{Name: cookieName, Value: token, Path: "/", MaxAge: ageLimit, Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode}
	if token == "" {
		c.MaxAge = -1
	}
	http.SetCookie(w, c)
}

// loggedIn: the request has a session of the present password. Without an answer of the helper nobody has.
func (s *Server) loggedIn(r *http.Request) (bool, roothelper.Account, error) {
	rep, err := s.account.recent()
	if err != nil {
		return false, roothelper.Account{}, err
	}
	acc := rep.Users[roothelper.Segapd]
	return acc.State == roothelper.StateSet && s.sessions.use(cookie(r), rep.Record, acc.N), acc, nil
}

func (s *Server) mustLogin(r *http.Request) error {
	ok, _, err := s.loggedIn(r)
	if err == nil && !ok {
		err = errLogin
	}
	return err
}

// ---------------------------------------------------------------- the requests

// sessionInfo is the answer of /api/session, and of a login.
type sessionInfo struct {
	State   string `json:"state"` // setup | login | ok
	Version string `json:"version"`
	// Only when logged in.
	Hostname    string `json:"hostname,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"` // of the certificate, SHA-256
}

func (s *Server) info(state string) sessionInfo {
	i := sessionInfo{State: state, Version: s.Options.Version}
	if state == "ok" {
		i.Hostname, i.Fingerprint = s.Options.Hostname(), s.print
	}
	return i
}

func (s *Server) session(r *http.Request) (any, error) {
	ok, acc, err := s.loggedIn(r)
	switch {
	case err != nil:
		return nil, err
	case ok:
		return s.info("ok"), nil
	case acc.State == roothelper.StateNone:
		return s.info("setup"), nil
	case acc.State != roothelper.StateSet:
		return nil, errMissing
	}
	return s.info("login"), nil
}

var errMissing = &refusal{503, roothelper.CodeMissing, "This device has no account " + roothelper.Segapd + ": install SegAP's package again.", 0, 0}

// place waits until one more may ask the helper about a password.
func (s *Server) place(ctx context.Context) (leave func(), err error) {
	t := time.NewTimer(loginWait)
	defer t.Stop()
	select {
	case s.logins <- struct{}{}:
		return func() { <-s.logins }, nil
	case <-ctx.Done():
	case <-t.C:
	}
	return nil, errBusy
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) (any, error) {
	var in struct {
		Password string `json:"password"`
	}
	if err := readForm(w, r, &in); err != nil {
		return nil, err
	}
	leave, err := s.place(r.Context())
	if err != nil {
		return nil, err
	}
	defer leave()
	from := fromOf(r)
	acc, err := s.account.helper.Check(roothelper.Segapd, in.Password, from)
	if err != nil {
		err = helperError(err)
		var e *refusal
		if errors.As(err, &e) && e.Code == roothelper.CodeWrong {
			s.Options.Logf("web: a wrong password from %s", from)
		}
		return nil, err
	}
	rep, err := s.account.state(time.Now())
	if err != nil {
		return nil, err
	}
	if now := rep.Users[roothelper.Segapd]; acc.State != roothelper.StateSet || now.State != roothelper.StateSet || now.N != acc.N {
		return nil, errChanged
	}
	s.Options.Logf("web: login from %s", from)
	return s.enter(w, r, rep)
}

// enter makes a new session for the visitor, in the place of the one before.
func (s *Server) enter(w http.ResponseWriter, r *http.Request, rep roothelper.Report) (any, error) {
	if old := cookie(r); old != "" {
		s.sessions.drop(old)
	}
	token, err := s.sessions.add(rep.Record, rep.Users[roothelper.Segapd].N)
	if err != nil {
		return nil, err
	}
	setCookie(w, token)
	return s.info("ok"), nil
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) (any, error) {
	if err := readForm(w, r, &struct{}{}); err != nil {
		return nil, err
	}
	if c := cookie(r); c != "" {
		s.sessions.drop(c)
	}
	setCookie(w, "")
	return s.info("login"), nil
}

// setup sets the first password, with the one-time code.
func (s *Server) setup(w http.ResponseWriter, r *http.Request) (any, error) {
	var in struct {
		Code     string `json:"code"`
		Password string `json:"password"`
	}
	if err := readForm(w, r, &in); err != nil {
		return nil, err
	}
	if err := roothelper.CheckRule(in.Password); err != nil {
		return nil, helperError(err) // before the code: a password that is too short costs no try
	}
	leave, err := s.place(r.Context())
	if err != nil {
		return nil, err
	}
	defer leave()
	rep, err := s.account.state(time.Now())
	if err != nil {
		return nil, err
	}
	switch rep.Users[roothelper.Segapd].State {
	case roothelper.StateSet:
		return nil, errSet
	case roothelper.StateNone:
	default:
		return nil, errMissing
	}
	from := fromOf(r)
	err = useCode(s.Options.Sys, s.Options.EtcDir, in.Code, func() error {
		rep, err = s.account.set(roothelper.Set{User: roothelper.Segapd, By: roothelper.ByWeb, Password: in.Password, From: from})
		return err
	})
	if err != nil {
		var e *refusal
		switch {
		case !errors.As(err, &e):
			s.Options.Logf("web: the setup code: %v", err)
		case e.Code == roothelper.CodeOldNeeded || e == errChanged: // somebody set one on the device meanwhile
			err = errSet
		case e.Code == errCode.Code || e.Code == errNoCode.Code:
			s.logCode(from)
		}
		return nil, err
	}
	s.Options.Logf("web: the first password was set from %s", from)
	return s.enter(w, r, rep)
}

// logCode logs a wrong setup code, at most one in 10 seconds: here nothing slows a stranger down who fills the log.
func (s *Server) logCode(from string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.saidCode.IsZero() || time.Since(s.saidCode) > 10*time.Second {
		s.saidCode = time.Now()
		s.Options.Logf("web: a wrong or old setup code from %s", from)
	}
}

// password changes the password. All other sessions end with its number.
func (s *Server) password(w http.ResponseWriter, r *http.Request) (any, error) {
	if err := s.mustLogin(r); err != nil {
		return nil, err
	}
	var in struct {
		Current string `json:"current"`
		New     string `json:"new"`
	}
	if err := readForm(w, r, &in); err != nil {
		return nil, err
	}
	leave, err := s.place(r.Context())
	if err != nil {
		return nil, err
	}
	defer leave()
	from := fromOf(r)
	rep, err := s.account.set(roothelper.Set{User: roothelper.Segapd, By: roothelper.ByWeb, Password: in.New, Old: in.Current, From: from})
	if err != nil {
		return nil, err
	}
	s.Options.Logf("web: the password was changed from %s", from)
	return s.enter(w, r, rep)
}

func (s *Server) keep(w http.ResponseWriter, r *http.Request) (any, error) {
	if err := s.mustLogin(r); err != nil {
		return nil, err
	}
	var in struct {
		ID string `json:"id"`
	}
	if err := readForm(w, r, &in); err != nil {
		return nil, err
	}
	if err := s.gate.Keep(r.Context(), in.ID); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, nil
}

func (s *Server) call(w http.ResponseWriter, r *http.Request, method string) (any, error) {
	if err := s.mustLogin(r); err != nil {
		return nil, err // before the body: strangers send no big ones
	}
	data, err := read(w, r, maxCall)
	if err != nil {
		return nil, err
	}
	res, refused := s.gate.Call(r.Context(), method, data)
	if refused != nil {
		return nil, refused
	}
	return res, nil
}

// ---------------------------------------------------------------- answers

// gateStatus are the HTTP statuses of the gate's codes; 400 for the others. 409 is only for settings that were changed
// by somebody else: the page then offers to load them.
var gateStatus = map[string]int{
	gate.CodeNotAllowed: 403, gate.CodeUnknown: 404, gate.CodeConflict: 409, gate.CodeBusy: 423, gate.CodeTooLate: 410, gate.CodeTooLarge: 413,
}

func writeError(w http.ResponseWriter, err error) {
	var r *refusal
	var g *gate.Error
	switch {
	case errors.As(err, &r):
		if r.WaitS > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(r.WaitS))
		}
		writeJSON(w, r.Status, errorBody{Error: r.Message, Code: r.Code, TriesLeft: r.TriesLeft, WaitS: r.WaitS})
	case errors.As(err, &g):
		status := gateStatus[g.Code]
		if status == 0 {
			status = 400
		}
		writeJSON(w, status, errorBody{Error: g.Message, Code: g.Code, Details: g.Details})
	default:
		writeJSON(w, 500, errorBody{Error: "SegAP can't do that now. See its log.", Code: gate.CodeFailed})
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		status, data = 500, []byte(`{"error":"SegAP can't write the answer.","code":"failed"}`)
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

// ---------------------------------------------------------------- names and addresses

// fromOf is the visitor's address, for the helper's delays. A link-local one keeps its interface.
func fromOf(r *http.Request) string {
	if a, err := netip.ParseAddrPort(r.RemoteAddr); err == nil {
		return a.Addr().Unmap().String()
	}
	return ""
}

func withoutZone(host string) string {
	host, _, _ = strings.Cut(host, "%")
	return host
}

// names are the device's names in its tailnet.
type names struct {
	mu      sync.Mutex
	tailnet []string
}

// right: the Host header names this device, as it is known to whoever opened the connection: by the address it arrived
// on, by the host name, also with .local, or by the name in the tailnet. Any port is fine: a redirect may lead here.
func (n *names) right(header, local, hostname string) bool {
	host := strings.ToLower(header)
	if h, port, err := net.SplitHostPort(host); err == nil {
		if _, err := strconv.ParseUint(port, 10, 16); err != nil {
			return false
		}
		host = h
	} else if v6, ok := strings.CutPrefix(host, "["); ok {
		if host, ok = strings.CutSuffix(v6, "]"); !ok || !strings.Contains(host, ":") {
			return false
		}
	} else if strings.Contains(host, ":") {
		return false
	}
	if a, err := netip.ParseAddr(host); err == nil {
		l, err := netip.ParseAddr(local)
		return err == nil && a.Unmap().WithZone("") == l.Unmap().WithZone("")
	}
	host = strings.TrimSuffix(host, ".")
	if !validHost(host) {
		return false
	}
	if h := strings.ToLower(hostname); host == h || host == h+".local" {
		return true
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, t := range n.tailnet {
		if host == t {
			return true
		}
	}
	return false
}

// validHost: a DNS name in lower case.
func validHost(h string) bool {
	return h != "" && len(h) < 254 && strings.Trim(h, "abcdefghijklmnopqrstuvwxyz0123456789-._") == ""
}

// look asks the device's Tailscale for its name. There is none without a Tailscale interface.
func (n *names) look(runDir string, tailnet bool) {
	var found []string
	if tailnet {
		// The device's own, else SegAP's router node, which carries the management connection.
		for _, sock := range []string{"/run/tailscale/tailscaled.sock", runDir + "/router/tailscaled.sock"} {
			data, err := ts.LocalHTTP{}.Get(sock, "/localapi/v0/status?peers=false")
			if err != nil {
				continue
			}
			found = append(found, tailnetNames(data)...)
		}
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	n.tailnet = found
}

// tailnetNames are the full and the short name in Tailscale's status.
func tailnetNames(data []byte) []string {
	st, err := ts.ParseStatus(data)
	if err != nil || st.Self == nil {
		return nil
	}
	full := strings.ToLower(strings.TrimSuffix(st.Self.DNSName, "."))
	if !validHost(full) {
		return nil
	}
	short, _, _ := strings.Cut(full, ".")
	return []string{full, short}
}
