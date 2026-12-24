package remoteup

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// CAFile is the router's CA bundle (OpenWrt's ca-bundle / ca-certificates).
const CAFile = "/etc/ssl/certs/ca-certificates.crt"

// getter fetches HTTPS files with segapd's own small HTTP/1.1 client (net/http would add about 300 KB to the
// router's binary): GET, up to 5 redirects (HTTPS only, as GitHub's release downloads redirect to their storage),
// the body streamed (Content-Length, chunked, or to the end of the connection).
type getter struct {
	tls     *tls.Config
	timeout time.Duration // per connection: connect, TLS, the head; the body has the caller's context
	dial    func(ctx context.Context, network, addr string) (net.Conn, error)
}

func (o *Options) getter() *getter {
	cfg := o.TLS
	if cfg == nil {
		cfg = &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots(o.CAFile)}
	}
	return &getter{tls: cfg, timeout: 30 * time.Second, dial: o.Dial}
}

func roots(file string) *x509.CertPool {
	if file == "" {
		file = CAFile
	}
	if data, err := os.ReadFile(file); err == nil {
		pool := x509.NewCertPool()
		if pool.AppendCertsFromPEM(data) {
			return pool
		}
	}
	if pool, err := x509.SystemCertPool(); err == nil {
		return pool
	}
	return nil
}

// response is an answer being read: its code and headers, and its body.
type response struct {
	Code   int
	Header map[string]string
	Body   io.Reader
	Length int64 // -1: unknown
	conn   net.Conn
	stop   func() bool
}

func (r *response) Close() {
	r.stop()
	_ = r.conn.Close()
}

// get opens rawURL (following redirects). The caller reads Body and must Close.
func (g *getter) get(ctx context.Context, rawURL string, accept string) (*response, error) {
	for hop := 0; hop < 6; hop++ {
		resp, loc, err := g.once(ctx, rawURL, accept)
		if err != nil {
			return nil, err
		}
		if loc == "" {
			return resp, nil
		}
		resp.Close()
		next, err := url.Parse(rawURL)
		if err == nil {
			next, err = next.Parse(loc)
		}
		if err != nil || next.Scheme != "https" {
			return nil, fmt.Errorf("redirected to %q: not an https address", clipS(loc, 100))
		}
		rawURL = next.String()
	}
	return nil, errors.New("too many redirects")
}

func (g *getter) once(ctx context.Context, rawURL, accept string) (*response, string, error) {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil {
		return nil, "", fmt.Errorf("not an https address: %q", clipS(rawURL, 100))
	}
	host, port := u.Hostname(), u.Port()
	if port == "" {
		port = "443"
	}
	dial := g.dial
	if dial == nil {
		dial = (&net.Dialer{Timeout: g.timeout}).DialContext
	}
	cctx, cancel := context.WithTimeout(ctx, g.timeout)
	defer cancel()
	raw, err := dial(cctx, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, "", err
	}
	cfg := g.tls.Clone()
	cfg.ServerName = host
	cfg.NextProtos = []string{"http/1.1"}
	c := tls.Client(raw, cfg)
	if err := c.HandshakeContext(cctx); err != nil {
		raw.Close()
		return nil, "", err
	}
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Now()) })
	path := u.EscapedPath()
	if path == "" {
		path = "/"
	}
	if u.RawQuery != "" {
		path += "?" + u.RawQuery
	}
	req := "GET " + path + " HTTP/1.1\r\nHost: " + u.Host + "\r\nUser-Agent: segapd\r\nAccept: " + accept +
		"\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n"
	_ = c.SetDeadline(time.Now().Add(g.timeout))
	if _, err := io.WriteString(c, req); err != nil {
		stop()
		c.Close()
		return nil, "", err
	}
	br := bufio.NewReaderSize(c, 32<<10)
	h, err := usb.ReadHead(br)
	if err != nil {
		stop()
		c.Close()
		return nil, "", err
	}
	_ = c.SetDeadline(time.Time{}) // the body: the caller's context (stop) bounds it
	resp := &response{Code: h.Code, Header: h.Header, conn: c, stop: stop, Length: -1}
	switch {
	case strings.Contains(strings.ToLower(h.Header["transfer-encoding"]), "chunked"):
		resp.Body = &chunked{r: br}
	case h.Header["content-length"] != "":
		n, err := strconv.ParseInt(h.Header["content-length"], 10, 64)
		if err != nil || n < 0 {
			resp.Close()
			return nil, "", fmt.Errorf("bad Content-Length %q", h.Header["content-length"])
		}
		resp.Length = n
		resp.Body = io.LimitReader(br, n)
	default:
		resp.Body = br
	}
	if h.Code >= 300 && h.Code < 400 && h.Header["location"] != "" {
		return resp, h.Header["location"], nil
	}
	return resp, "", nil
}

// chunked streams a chunked body.
type chunked struct {
	r    *bufio.Reader
	left int64
	done bool
}

func (c *chunked) Read(p []byte) (int, error) {
	if c.done {
		return 0, io.EOF
	}
	if c.left == 0 {
		line, err := c.r.ReadString('\n')
		if err != nil {
			return 0, err
		}
		line = strings.TrimSpace(line)
		if i := strings.IndexByte(line, ';'); i >= 0 {
			line = line[:i]
		}
		n, err := strconv.ParseInt(line, 16, 64)
		if err != nil || n < 0 {
			return 0, fmt.Errorf("bad chunk size %q", clipS(line, 20))
		}
		if n == 0 {
			c.done = true
			return 0, io.EOF
		}
		c.left = n
	}
	if int64(len(p)) > c.left {
		p = p[:c.left]
	}
	n, err := c.r.Read(p)
	c.left -= int64(n)
	if c.left == 0 && err == nil {
		if _, err := c.r.ReadString('\n'); err != nil {
			return n, err
		}
	}
	return n, err
}

func clipS(s string, n int) string {
	if len(s) > n {
		return s[:n] + "…"
	}
	return s
}
