package daemon

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The local API over HTTP: the socket's methods, for the callers that would otherwise run `segapd ctl` (on a MIPS
// router segapd takes about 0.7 s just to start: UPX unpacks 5 MB): the rpcd plugin (with uclient-fetch, which
// starts in milliseconds), the hotplug and udhcpc scripts.
//
//   - Only on 127.0.0.1, port HTTPPort (7380 by default; 0 = off).
//   - POST /ctl/<method>. Every request carries the token segapd writes at its start to <RunDir>/token (0600,
//     random per start): in the X-Segapd-Token header (the body is then the params), or in the body as
//     {"token": "...", "params": {...}} (uclient-fetch on OpenWrt 22.03 can't send headers; a body file is never
//     on a command line, unlike a URL).
//   - The answer is the socket's: 200 with {"result": ...} or {"error": "..."}. 403 without the right token, 404,
//     405 or 400 for anything else: nothing ran then, so a caller may safely fall back to `segapd ctl`.
//   - <RunDir>/port holds the port. Both files go when segapd exits.

// DefaultHTTPPort is the local API's port.
const DefaultHTTPPort = 7380

const (
	maxRequestBody = 2 << 20
	tokenHeader    = "x-segapd-token"
)

var methodRe = regexp.MustCompile(`^[a-z][a-z_-]{0,39}$`)

// localListen is plain TCP, never Multipath TCP. Go listens with MPTCP by default (since 1.24) when the kernel has
// it, and GL's kernel for the GL-AXT1800 (5.4, ipq60xx) has an incomplete MPTCP backport ("mptcp need to implement
// this function: subflow_v4_init_req"): a plain TCP client (BusyBox nc, uclient-fetch) connected, then got EPERM
// or no answer, so every fastcall.sh call failed there (a USB link's lease never reached segapd).
func localListen() net.ListenConfig {
	var lc net.ListenConfig
	lc.SetMultipathTCP(false)
	return lc
}

// startHTTP listens on 127.0.0.1 and writes the token and port files.
func (d *Daemon) startHTTP() (net.Listener, error) {
	lc := localListen()
	ln, err := lc.Listen(context.Background(), "tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(d.HTTPPort)))
	if err != nil {
		return nil, err
	}
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		ln.Close()
		return nil, err
	}
	d.token = hex.EncodeToString(b)
	if err := os.MkdirAll(d.RunDir, 0o700); err != nil {
		ln.Close()
		return nil, err
	}
	_ = os.Chmod(d.RunDir, 0o700)
	port := strconv.Itoa(ln.Addr().(*net.TCPAddr).Port)
	for name, value := range map[string]string{"token": d.token, "port": port} {
		if err := writeFile0600(filepath.Join(d.RunDir, name), value+"\n"); err != nil {
			ln.Close()
			return nil, err
		}
	}
	d.Log.Logf("local API on http://127.0.0.1:%s", port)
	return ln, nil
}

func writeFile0600(path, value string) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(value), 0o600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (d *Daemon) stopHTTP() {
	_ = os.Remove(filepath.Join(d.RunDir, "token"))
	_ = os.Remove(filepath.Join(d.RunDir, "port"))
}

// httpRequest is what serveHTTP needs of a request.
type httpRequest struct {
	method, path string
	token        string
	body         []byte
}

var errTooLarge = errors.New("request too large")

func readHTTPRequest(r *bufio.Reader) (*httpRequest, error) {
	line, err := r.ReadSlice('\n')
	if err != nil {
		return nil, err
	}
	f := strings.Fields(string(line))
	if len(f) != 3 || !strings.HasPrefix(f[2], "HTTP/1.") {
		return nil, errors.New("bad request line")
	}
	req := &httpRequest{method: f[0], path: f[1]}
	length, chunked := -1, false
	for n := 0; ; n++ {
		if n > 64 {
			return nil, errTooLarge
		}
		h, err := r.ReadSlice('\n')
		if err != nil {
			return nil, err
		}
		s := strings.TrimRight(string(h), "\r\n")
		if s == "" {
			break
		}
		k, v, ok := strings.Cut(s, ":")
		if !ok {
			return nil, errors.New("bad header")
		}
		v = strings.TrimSpace(v)
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "content-length":
			n, err := strconv.Atoi(v)
			if err != nil || n < 0 {
				return nil, errors.New("bad content-length")
			}
			length = n
		case "transfer-encoding":
			chunked = strings.Contains(strings.ToLower(v), "chunked")
		case tokenHeader:
			req.token = v
		}
	}
	switch {
	case chunked:
		var body []byte
		for {
			l, err := r.ReadSlice('\n')
			if err != nil {
				return nil, err
			}
			sz := strings.TrimSpace(strings.SplitN(string(l), ";", 2)[0])
			n, err := strconv.ParseInt(sz, 16, 32)
			if err != nil || n < 0 {
				return nil, errors.New("bad chunk")
			}
			if n == 0 {
				for { // trailers
					t, err := r.ReadSlice('\n')
					if err != nil || strings.TrimSpace(string(t)) == "" {
						break
					}
				}
				req.body = body
				return req, nil
			}
			if len(body)+int(n) > maxRequestBody {
				return nil, errTooLarge
			}
			chunk := make([]byte, n)
			if _, err := io.ReadFull(r, chunk); err != nil {
				return nil, err
			}
			body = append(body, chunk...)
			if _, err := r.ReadSlice('\n'); err != nil {
				return nil, err
			}
		}
	case length > maxRequestBody:
		return nil, errTooLarge
	case length > 0:
		req.body = make([]byte, length)
		if _, err := io.ReadFull(r, req.body); err != nil {
			return nil, err
		}
	}
	return req, nil
}

func writeHTTP(conn net.Conn, code int, body []byte) {
	text := map[int]string{200: "OK", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 413: "Payload Too Large"}[code]
	var b bytes.Buffer
	fmt.Fprintf(&b, "HTTP/1.1 %d %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
		code, text, len(body))
	b.Write(body)
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_, _ = conn.Write(b.Bytes())
}

func httpError(conn net.Conn, code int, msg string) {
	data, _ := json.Marshal(Response{Error: msg})
	writeHTTP(conn, code, data)
}

// serveHTTP answers one request on the connection.
func (d *Daemon) serveHTTP(conn net.Conn) {
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	req, err := readHTTPRequest(bufio.NewReaderSize(conn, 8192))
	switch {
	case errors.Is(err, errTooLarge):
		httpError(conn, 413, err.Error())
		return
	case err != nil:
		httpError(conn, 400, "bad request")
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	path, _, _ := strings.Cut(req.path, "?")
	name, ok := strings.CutPrefix(path, "/ctl/")
	if !ok || !methodRe.MatchString(name) {
		httpError(conn, 404, "not found")
		return
	}
	if req.method != "POST" && req.method != "GET" {
		httpError(conn, 405, "POST /ctl/<method>")
		return
	}
	token, params := req.token, json.RawMessage(bytes.TrimSpace(req.body))
	if token == "" && len(params) > 0 {
		var env struct {
			Token  string          `json:"token"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal(params, &env) != nil {
			httpError(conn, 403, "no token")
			return
		}
		token, params = env.Token, env.Params
	}
	if len(params) > 0 && !json.Valid(params) {
		httpError(conn, 400, "the params are not JSON")
		return
	}
	if token == "" || subtle.ConstantTimeCompare([]byte(token), []byte(d.token)) != 1 {
		httpError(conn, 403, "wrong or missing token")
		return
	}
	var resp Response
	if res, herr := d.Handle(Request{Method: name, Params: params}); herr != nil {
		resp.Error = herr.Error()
	} else if data, merr := json.Marshal(res); merr != nil {
		resp.Error = merr.Error()
	} else {
		resp.Result = data
	}
	out, _ := json.Marshal(resp)
	writeHTTP(conn, 200, out)
}
