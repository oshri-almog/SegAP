package mgmt

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// A minimal RFC 6455 WebSocket client over net + crypto/tls, with the HTTP/1.1 upgrade written by hand: net/http
// would add about 2 MB to segapd (the router has about 2.5 MB of flash free). It does what the agent needs: text
// messages (fragmented ones are joined), masking of its own frames, answering pings, pongs to its own pings, and
// the close handshake. No extensions are offered (no permessage-deflate), so frames with RSV bits are refused.

// Opcodes.
const (
	opCont   byte = 0x0
	opText   byte = 0x1
	opBinary byte = 0x2
	opClose  byte = 0x8
	opPing   byte = 0x9
	opPong   byte = 0xA
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// DefaultMaxMessage is the largest message read (the server's are small: a config, a board relay of 256 KB).
const DefaultMaxMessage = 4 << 20

// ErrProtocol is a frame that breaks RFC 6455 (the connection is closed with 1002).
var ErrProtocol = errors.New("websocket: protocol error")

// ErrTooBig is a message larger than MaxMessage (closed with 1009).
var ErrTooBig = errors.New("websocket: message too big")

// CloseError is the server's close frame: its code and reason (1005: none given).
type CloseError struct {
	Code   int
	Reason string
}

func (e *CloseError) Error() string {
	if e.Reason == "" {
		return fmt.Sprintf("websocket closed (%d)", e.Code)
	}
	return fmt.Sprintf("websocket closed (%d %s)", e.Code, e.Reason)
}

// HandshakeError is an answer other than 101 to the upgrade.
type HandshakeError struct {
	Code int
	Body string
}

func (e *HandshakeError) Error() string {
	return fmt.Sprintf("the server answered HTTP %d to the WebSocket upgrade", e.Code)
}

// randRead fills b with random bytes (masking keys, the handshake key); replaced in tests.
var randRead = rand.Read

// writeFrame writes one frame in a single Write. mask: a client's frame (RFC 6455 5.3: a fresh random key).
func writeFrame(w io.Writer, op byte, fin bool, payload []byte, mask bool) error {
	hdr := make([]byte, 0, 14+len(payload))
	b0 := op
	if fin {
		b0 |= 0x80
	}
	hdr = append(hdr, b0)
	var m byte
	if mask {
		m = 0x80
	}
	n := len(payload)
	switch {
	case n < 126:
		hdr = append(hdr, m|byte(n))
	case n <= 0xFFFF:
		hdr = append(hdr, m|126, byte(n>>8), byte(n))
	default:
		hdr = append(hdr, m|127)
		hdr = binary.BigEndian.AppendUint64(hdr, uint64(n))
	}
	if !mask {
		_, err := w.Write(append(hdr, payload...))
		return err
	}
	var key [4]byte
	if _, err := randRead(key[:]); err != nil {
		return err
	}
	hdr = append(hdr, key[:]...)
	start := len(hdr)
	hdr = append(hdr, payload...)
	for i := range payload {
		hdr[start+i] ^= key[i&3]
	}
	_, err := w.Write(hdr)
	return err
}

// frame is one frame as read (payload unmasked).
type frame struct {
	fin     bool
	op      byte
	masked  bool
	payload []byte
}

// readFrame reads one frame; a payload larger than max is ErrTooBig.
func readFrame(r *bufio.Reader, max int64) (frame, error) {
	var h [2]byte
	if _, err := io.ReadFull(r, h[:]); err != nil {
		return frame{}, err
	}
	f := frame{fin: h[0]&0x80 != 0, op: h[0] & 0x0F, masked: h[1]&0x80 != 0}
	if h[0]&0x70 != 0 {
		return f, fmt.Errorf("%w: reserved bits set", ErrProtocol)
	}
	n := uint64(h[1] & 0x7F)
	switch n {
	case 126:
		var b [2]byte
		if _, err := io.ReadFull(r, b[:]); err != nil {
			return f, err
		}
		n = uint64(binary.BigEndian.Uint16(b[:]))
	case 127:
		var b [8]byte
		if _, err := io.ReadFull(r, b[:]); err != nil {
			return f, err
		}
		n = binary.BigEndian.Uint64(b[:])
		if n>>63 != 0 {
			return f, fmt.Errorf("%w: bad length", ErrProtocol)
		}
	}
	if f.op >= 0x8 && (!f.fin || n > 125) {
		return f, fmt.Errorf("%w: bad control frame", ErrProtocol)
	}
	if n > uint64(max) {
		return f, ErrTooBig
	}
	var key [4]byte
	if f.masked {
		if _, err := io.ReadFull(r, key[:]); err != nil {
			return f, err
		}
	}
	f.payload = make([]byte, n)
	if _, err := io.ReadFull(r, f.payload); err != nil {
		return f, err
	}
	if f.masked {
		for i := range f.payload {
			f.payload[i] ^= key[i&3]
		}
	}
	return f, nil
}

// closePayload is a close frame's body: the code and a reason of at most 123 bytes.
func closePayload(code int, reason string) []byte {
	if code == 0 || code == 1005 {
		return nil
	}
	if len(reason) > 123 {
		reason = reason[:123]
	}
	b := []byte{byte(code >> 8), byte(code)}
	return append(b, reason...)
}

func parseClose(p []byte) (int, string) {
	if len(p) < 2 {
		return 1005, ""
	}
	return int(binary.BigEndian.Uint16(p)), string(p[2:])
}

// Conn is a WebSocket connection. ReadMessage is called by one goroutine; the writes may come from any.
type Conn struct {
	c      net.Conn
	r      *bufio.Reader
	client bool // masks its frames and refuses masked ones (else: the test server's side)

	// ReadTimeout: no frame for this long ends the connection (the server pings every 30 s; 90 s per PROTOCOL.md).
	ReadTimeout  time.Duration
	WriteTimeout time.Duration
	MaxMessage   int64
	// OnPong is called (on the reading goroutine) with the payload of each pong.
	OnPong func([]byte)
	// OnFrame is called (on the reading goroutine) for every frame read, control frames included.
	OnFrame func()

	wmu       sync.Mutex
	closeSent bool
	closeOnce sync.Once
}

// NewConn wraps an established connection (after the upgrade). r must be the reader the upgrade was read with.
func NewConn(c net.Conn, r *bufio.Reader, client bool) *Conn {
	if r == nil {
		r = bufio.NewReader(c)
	}
	return &Conn{c: c, r: r, client: client, ReadTimeout: 90 * time.Second, WriteTimeout: 30 * time.Second, MaxMessage: DefaultMaxMessage}
}

func (c *Conn) write(op byte, payload []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if c.closeSent {
		return net.ErrClosed
	}
	if c.WriteTimeout > 0 {
		_ = c.c.SetWriteDeadline(time.Now().Add(c.WriteTimeout))
	}
	if op == opClose {
		c.closeSent = true
	}
	return writeFrame(c.c, op, true, payload, c.client)
}

// WriteText sends one text message (one frame).
func (c *Conn) WriteText(data []byte) error { return c.write(opText, data) }

// Ping sends a ping; the pong comes to OnPong.
func (c *Conn) Ping(payload []byte) error { return c.write(opPing, payload) }

// Close starts the close handshake: the close frame goes out, and the connection is cut 2 s later if the server
// hasn't closed it by then (the reading goroutine sees the server's close frame or the cut).
func (c *Conn) Close(code int, reason string) {
	_ = c.write(opClose, closePayload(code, reason))
	time.AfterFunc(2*time.Second, c.CloseNow)
}

// CloseNow cuts the connection.
func (c *Conn) CloseNow() { c.closeOnce.Do(func() { _ = c.c.Close() }) }

// fail closes the connection after a protocol error, telling the server why.
func (c *Conn) fail(code int, err error) error {
	_ = c.write(opClose, closePayload(code, ""))
	c.CloseNow()
	return err
}

// ReadMessage returns the next text or binary message. Pings are answered and pongs passed to OnPong on the way;
// a close frame is answered and returned as *CloseError.
func (c *Conn) ReadMessage() (byte, []byte, error) {
	var msg []byte
	var msgOp byte
	inMsg := false
	max := c.MaxMessage
	if max <= 0 {
		max = DefaultMaxMessage
	}
	for {
		if c.ReadTimeout > 0 {
			_ = c.c.SetReadDeadline(time.Now().Add(c.ReadTimeout))
		}
		f, err := readFrame(c.r, max)
		if err != nil {
			switch {
			case errors.Is(err, ErrTooBig):
				return 0, nil, c.fail(1009, err)
			case errors.Is(err, ErrProtocol):
				return 0, nil, c.fail(1002, err)
			}
			c.CloseNow()
			return 0, nil, err
		}
		if f.masked == c.client {
			return 0, nil, c.fail(1002, fmt.Errorf("%w: masking", ErrProtocol))
		}
		if c.OnFrame != nil {
			c.OnFrame()
		}
		switch f.op {
		case opPing:
			if err := c.write(opPong, f.payload); err != nil && !errors.Is(err, net.ErrClosed) {
				c.CloseNow()
				return 0, nil, err
			}
		case opPong:
			if c.OnPong != nil {
				c.OnPong(f.payload)
			}
		case opClose:
			code, reason := parseClose(f.payload)
			echo := code
			if code == 1005 {
				echo = 1000
			}
			_ = c.write(opClose, closePayload(echo, ""))
			c.CloseNow()
			return 0, nil, &CloseError{Code: code, Reason: reason}
		case opText, opBinary:
			if inMsg {
				return 0, nil, c.fail(1002, fmt.Errorf("%w: a new message inside a fragmented one", ErrProtocol))
			}
			if f.fin {
				if f.op == opText && !utf8.Valid(f.payload) {
					return 0, nil, c.fail(1007, fmt.Errorf("%w: text is not UTF-8", ErrProtocol))
				}
				return f.op, f.payload, nil
			}
			inMsg, msgOp, msg = true, f.op, f.payload
		case opCont:
			if !inMsg {
				return 0, nil, c.fail(1002, fmt.Errorf("%w: a continuation without a message", ErrProtocol))
			}
			if int64(len(msg)+len(f.payload)) > max {
				return 0, nil, c.fail(1009, ErrTooBig)
			}
			msg = append(msg, f.payload...)
			if f.fin {
				if msgOp == opText && !utf8.Valid(msg) {
					return 0, nil, c.fail(1007, fmt.Errorf("%w: text is not UTF-8", ErrProtocol))
				}
				return msgOp, msg, nil
			}
		default:
			return 0, nil, c.fail(1002, fmt.Errorf("%w: opcode %d", ErrProtocol, f.op))
		}
	}
}

// ---------------------------------------------------------------- dialling

// Target is where a server URL points: the address to dial, TLS or not, the Host header and the request path.
type Target struct {
	Addr string // host:port
	Host string // the host name (TLS server name)
	TLS  bool
	// HostHeader is the Host header (with the port when it isn't the scheme's).
	HostHeader string
	Path       string // the request URI
}

// ParseTarget reads a ws(s):// or http(s):// URL.
func ParseTarget(raw string) (Target, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil {
		return Target{}, fmt.Errorf("not a server address: %q", raw)
	}
	var t Target
	port := u.Port()
	switch strings.ToLower(u.Scheme) {
	case "https", "wss":
		t.TLS = true
		if port == "" {
			port = "443"
		}
	case "http", "ws":
		if port == "" {
			port = "80"
		}
	default:
		return Target{}, fmt.Errorf("not an http(s) address: %q", raw)
	}
	t.Host = u.Hostname()
	t.Addr = net.JoinHostPort(t.Host, port)
	t.HostHeader = u.Host
	t.Path = u.EscapedPath()
	if t.Path == "" {
		t.Path = "/"
	}
	if u.RawQuery != "" {
		t.Path += "?" + u.RawQuery
	}
	return t, nil
}

// Dialer opens connections to the management server.
type Dialer struct {
	// TLS is the base TLS config (RootCAs); its ServerName is set per connection.
	TLS *tls.Config
	// Timeout covers the TCP connect, the TLS handshake and the HTTP exchange of the upgrade.
	Timeout time.Duration
	// NetDial replaces the TCP dial (tests).
	NetDial func(ctx context.Context, network, addr string) (net.Conn, error)
	// Lookup resolves a host name (nil: the system's resolver).
	Lookup func(ctx context.Context, host string) ([]string, error)
	// DoH are the DNS-over-HTTPS servers of the public enrollment (nil: DefaultDoH).
	DoH []DoHServer
}

// TailnetAddr reports whether s is an address of Tailscale's ranges (100.64.0.0/10, fd7a:115c:a1e0::/48).
func TailnetAddr(s string) bool {
	ip := net.ParseIP(s)
	if v4 := ip.To4(); v4 != nil {
		return v4[0] == 100 && v4[1]&0xC0 == 64
	}
	return len(ip) == net.IPv6len && string(ip[:6]) == "\xfd\x7a\x11\x5c\xa1\xe0"
}

// addrs are where to dial t: its name, unless the server's tailnet IPs are known and the name doesn't resolve to a
// tailnet address (the router's DNS can't resolve *.ts.net, or the public DNS gives Funnel's addresses): then those
// IPs, IPv4 first. TLS's server name and the Host header stay the name either way.
func (d *Dialer) addrs(ctx context.Context, t Target, ips []string) []string {
	if len(ips) == 0 || net.ParseIP(t.Host) != nil {
		return []string{t.Addr}
	}
	lookup := d.Lookup
	if lookup == nil {
		lookup = net.DefaultResolver.LookupHost
	}
	lctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	found, err := lookup(lctx, t.Host)
	cancel()
	if err == nil {
		for _, a := range found {
			if TailnetAddr(a) {
				return []string{t.Addr}
			}
		}
	}
	_, port, _ := net.SplitHostPort(t.Addr)
	var v4, v6 []string
	for _, ip := range ips {
		if p := net.ParseIP(ip); p != nil && p.To4() != nil {
			v4 = append(v4, net.JoinHostPort(ip, port))
		} else if p != nil {
			v6 = append(v6, net.JoinHostPort(ip, port))
		}
	}
	if len(v4)+len(v6) == 0 {
		return []string{t.Addr}
	}
	return append(v4, v6...)
}

func (d *Dialer) timeout() time.Duration {
	if d.Timeout > 0 {
		return d.Timeout
	}
	return 20 * time.Second
}

// connect opens a TCP (and TLS) connection to t (by ips when its name doesn't give a tailnet address).
func (d *Dialer) connect(ctx context.Context, t Target, ips []string) (net.Conn, error) {
	dial := d.NetDial
	if dial == nil {
		nd := &net.Dialer{Timeout: d.timeout()}
		dial = nd.DialContext
	}
	var c net.Conn
	var err error
	for _, addr := range d.addrs(ctx, t, ips) {
		if c, err = dial(ctx, "tcp", addr); err == nil {
			break
		}
	}
	if err != nil {
		return nil, err
	}
	if !t.TLS {
		return c, nil
	}
	return d.tlsOver(ctx, c, t.Host)
}

// tlsOver is TLS on c for server name name, checked against the Dialer's roots; c is closed when it fails.
func (d *Dialer) tlsOver(ctx context.Context, c net.Conn, name string) (net.Conn, error) {
	return d.tlsWith(ctx, c, name, nil)
}

// tlsWith is tlsOver with these key exchanges (nil: Go's defaults).
func (d *Dialer) tlsWith(ctx context.Context, c net.Conn, name string, curves []tls.CurveID) (net.Conn, error) {
	cfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if d.TLS != nil {
		cfg = d.TLS.Clone()
	}
	cfg.ServerName = name
	cfg.NextProtos = []string{"http/1.1"}
	if curves != nil {
		cfg.CurvePreferences = curves
	}
	tc := tls.Client(c, cfg)
	if err := tc.HandshakeContext(ctx); err != nil {
		c.Close()
		return nil, err
	}
	return tc, nil
}

// headerLines writes extra request headers.
func headerLines(b *strings.Builder, header [][2]string) {
	for _, h := range header {
		b.WriteString(h[0])
		b.WriteString(": ")
		b.WriteString(h[1])
		b.WriteString("\r\n")
	}
}

// DialWS opens a WebSocket to rawURL (http(s) or ws(s)) with the extra headers (Authorization).
func (d *Dialer) DialWS(ctx context.Context, rawURL string, header [][2]string) (*Conn, error) {
	return d.DialWSVia(ctx, rawURL, nil, header)
}

// DialWSVia is DialWS through the server's tailnet IPs when its name doesn't resolve to one (see addrs).
func (d *Dialer) DialWSVia(ctx context.Context, rawURL string, ips []string, header [][2]string) (*Conn, error) {
	t, err := ParseTarget(rawURL)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, d.timeout())
	defer cancel()
	c, err := d.connect(ctx, t, ips)
	if err != nil {
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Now()) })
	defer stop()
	_ = c.SetDeadline(time.Now().Add(d.timeout()))
	var raw [16]byte
	if _, err := randRead(raw[:]); err != nil {
		c.Close()
		return nil, err
	}
	key := base64.StdEncoding.EncodeToString(raw[:])
	var b strings.Builder
	b.WriteString("GET " + t.Path + " HTTP/1.1\r\nHost: " + t.HostHeader + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n")
	b.WriteString("Sec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n")
	headerLines(&b, header)
	b.WriteString("\r\n")
	if _, err := io.WriteString(c, b.String()); err != nil {
		c.Close()
		return nil, err
	}
	r := bufio.NewReader(c)
	h, err := usb.ReadHead(r)
	if err != nil {
		c.Close()
		return nil, err
	}
	if h.Code != 101 {
		body, _ := usb.ReadBody(r, h, 4096)
		c.Close()
		return nil, &HandshakeError{Code: h.Code, Body: strings.TrimSpace(string(body))}
	}
	sum := sha1.Sum([]byte(key + wsGUID))
	switch {
	case !strings.EqualFold(h.Header["upgrade"], "websocket"):
		err = errors.New("the server's answer is not a WebSocket upgrade")
	case !strings.Contains(strings.ToLower(h.Header["connection"]), "upgrade"):
		err = errors.New("the server's answer is not a WebSocket upgrade (Connection)")
	case h.Header["sec-websocket-accept"] != base64.StdEncoding.EncodeToString(sum[:]):
		err = errors.New("the server's WebSocket accept key is wrong")
	case h.Header["sec-websocket-extensions"] != "":
		err = errors.New("the server turned on a WebSocket extension that was not offered")
	}
	if err != nil {
		c.Close()
		return nil, err
	}
	_ = c.SetDeadline(time.Time{})
	return NewConn(c, r, true), nil
}

// MaxAnswer is the most of an HTTP answer read (the enrollment's is about 200 bytes).
const MaxAnswer = 64 << 10

// PostJSON posts body to rawURL (through ips as DialWSVia does) and returns the status and the answer's body.
func (d *Dialer) PostJSON(ctx context.Context, rawURL string, ips []string, body []byte) (int, []byte, error) {
	t, err := ParseTarget(rawURL)
	if err != nil {
		return 0, nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, d.timeout())
	defer cancel()
	c, err := d.connect(ctx, t, ips)
	if err != nil {
		return 0, nil, err
	}
	return d.post(ctx, c, t, body)
}

// post sends the POST of body to t on c (closed afterwards) and reads the answer.
func (d *Dialer) post(ctx context.Context, c net.Conn, t Target, body []byte) (int, []byte, error) {
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Now()) })
	defer stop()
	_ = c.SetDeadline(time.Now().Add(d.timeout()))
	var b strings.Builder
	b.WriteString("POST " + t.Path + " HTTP/1.1\r\nHost: " + t.HostHeader + "\r\nConnection: close\r\n")
	b.WriteString("Content-Type: application/json\r\nAccept: application/json\r\nContent-Length: " + strconv.Itoa(len(body)) + "\r\n\r\n")
	if _, err := io.WriteString(c, b.String()+string(body)); err != nil {
		return 0, nil, err
	}
	r := bufio.NewReader(c)
	h, err := usb.ReadHead(r)
	if err != nil {
		return 0, nil, err
	}
	resp, err := usb.ReadBody(r, h, MaxAnswer)
	if err != nil {
		return 0, nil, err
	}
	return h.Code, resp, nil
}
