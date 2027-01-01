package mgmt

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestFrameRoundTripAndMasking(t *testing.T) {
	for _, n := range []int{0, 1, 125, 126, 1000, 65535, 65536, 70000} {
		payload := bytes.Repeat([]byte{'x'}, n)
		for _, mask := range []bool{false, true} {
			var buf bytes.Buffer
			if err := writeFrame(&buf, opText, true, payload, mask); err != nil {
				t.Fatal(err)
			}
			raw := buf.Bytes()
			if (raw[1]&0x80 != 0) != mask {
				t.Fatalf("n=%d mask=%v: mask bit %x", n, mask, raw[1])
			}
			hdr := 2
			switch {
			case n >= 65536:
				hdr += 8
			case n >= 126:
				hdr += 2
			}
			if mask {
				hdr += 4
				// A random key may begin with a zero, so one byte proves nothing: that failed once in 256 runs.
				if n >= 125 && bytes.Equal(raw[hdr:], payload) {
					t.Fatalf("n=%d: masked payload sent in clear", n)
				}
			}
			if len(raw) != hdr+n {
				t.Fatalf("n=%d mask=%v: %d bytes, want %d", n, mask, len(raw), hdr+n)
			}
			f, err := readFrame(bufio.NewReader(bytes.NewReader(raw)), DefaultMaxMessage)
			if err != nil || !f.fin || f.op != opText || f.masked != mask || !bytes.Equal(f.payload, payload) {
				t.Fatalf("n=%d mask=%v: %v %+v", n, mask, err, f)
			}
		}
	}
}

func TestMaskingUsesAFreshKeyPerFrame(t *testing.T) {
	keys := [][]byte{{1, 2, 3, 4}, {9, 9, 9, 9}}
	i := 0
	old := randRead
	randRead = func(b []byte) (int, error) { copy(b, keys[i%2]); i++; return len(b), nil }
	defer func() { randRead = old }()
	var a, b bytes.Buffer
	_ = writeFrame(&a, opText, true, []byte("abcd"), true)
	_ = writeFrame(&b, opText, true, []byte("abcd"), true)
	if !bytes.Equal(a.Bytes()[2:6], keys[0]) || !bytes.Equal(b.Bytes()[2:6], keys[1]) {
		t.Fatalf("keys %x %x", a.Bytes()[2:6], b.Bytes()[2:6])
	}
	want := []byte{'a' ^ 1, 'b' ^ 2, 'c' ^ 3, 'd' ^ 4}
	if !bytes.Equal(a.Bytes()[6:], want) {
		t.Fatalf("masked %x want %x", a.Bytes()[6:], want)
	}
}

func TestReadFrameRefusals(t *testing.T) {
	cases := map[string][]byte{
		"reserved bits":         {0x80 | 0x40 | 0x1, 0x00},
		"fragmented ping":       {0x09, 0x00},
		"long control frame":    {0x89, 126, 0, 200},
		"64-bit length top bit": {0x81, 127, 0x80, 0, 0, 0, 0, 0, 0, 0},
	}
	for name, raw := range cases {
		if _, err := readFrame(bufio.NewReader(bytes.NewReader(raw)), DefaultMaxMessage); !errors.Is(err, ErrProtocol) {
			t.Errorf("%s: %v", name, err)
		}
	}
	var buf bytes.Buffer
	_ = writeFrame(&buf, opText, true, make([]byte, 100), false)
	if _, err := readFrame(bufio.NewReader(&buf), 50); !errors.Is(err, ErrTooBig) {
		t.Errorf("too big: %v", err)
	}
}

// pipe is a client Conn and the raw server end.
func pipe(t *testing.T) (*Conn, net.Conn, *bufio.Reader) {
	t.Helper()
	c, s := net.Pipe()
	t.Cleanup(func() { c.Close(); s.Close() })
	return NewConn(c, nil, true), s, bufio.NewReader(s)
}

func TestFragmentedMessageWithAPingInTheMiddle(t *testing.T) {
	cl, srv, sr := pipe(t)
	go func() {
		_ = writeFrame(srv, opText, false, []byte(`{"t":"we`), false)
		_ = writeFrame(srv, opPing, true, []byte("p1"), false)
		_ = writeFrame(srv, opCont, false, []byte(`lc`), false)
		_ = writeFrame(srv, opCont, true, []byte(`ome"}`), false)
	}()
	pong := make(chan frame, 1)
	go func() {
		f, err := readFrame(sr, 1000)
		if err == nil {
			pong <- f
		}
	}()
	op, msg, err := cl.ReadMessage()
	if err != nil || op != opText || string(msg) != `{"t":"welcome"}` {
		t.Fatalf("%v %d %q", err, op, msg)
	}
	select {
	case f := <-pong:
		if f.op != opPong || string(f.payload) != "p1" || !f.masked {
			t.Fatalf("pong %+v", f)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no pong")
	}
}

func TestCloseIsAnsweredAndReturned(t *testing.T) {
	cl, srv, sr := pipe(t)
	go func() { _ = writeFrame(srv, opClose, true, closePayload(4001, "revoked"), false) }()
	echo := make(chan frame, 1)
	go func() {
		f, err := readFrame(sr, 1000)
		if err == nil {
			echo <- f
		}
	}()
	_, _, err := cl.ReadMessage()
	var ce *CloseError
	if !errors.As(err, &ce) || ce.Code != 4001 || ce.Reason != "revoked" {
		t.Fatalf("%v", err)
	}
	select {
	case f := <-echo:
		if code, _ := parseClose(f.payload); f.op != opClose || code != 4001 {
			t.Fatalf("echo %+v", f)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no close echo")
	}
	if err := cl.WriteText([]byte("x")); err == nil {
		t.Fatal("wrote after close")
	}
}

func TestProtocolErrorsCloseTheConnection(t *testing.T) {
	for name, send := range map[string]func(net.Conn){
		"masked from the server": func(s net.Conn) { _ = writeFrame(s, opText, true, []byte("x"), true) },
		"continuation first":     func(s net.Conn) { _ = writeFrame(s, opCont, true, []byte("x"), false) },
		"text inside a message": func(s net.Conn) {
			_ = writeFrame(s, opText, false, []byte("a"), false)
			_ = writeFrame(s, opText, true, []byte("b"), false)
		},
		"not UTF-8":      func(s net.Conn) { _ = writeFrame(s, opText, true, []byte{0xff, 0xfe}, false) },
		"unknown opcode": func(s net.Conn) { _ = writeFrame(s, 0x3, true, nil, false) },
	} {
		cl, srv, sr := pipe(t)
		go send(srv)
		go func() { _, _ = io.Copy(io.Discard, sr) }()
		if _, _, err := cl.ReadMessage(); !errors.Is(err, ErrProtocol) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestPongsReachOnPong(t *testing.T) {
	cl, srv, sr := pipe(t)
	got := make(chan string, 1)
	cl.OnPong = func(p []byte) { got <- string(p) }
	go func() {
		f, _ := readFrame(sr, 1000)
		_ = writeFrame(srv, opPong, true, f.payload, false)
		_ = writeFrame(srv, opText, true, []byte("after"), false)
	}()
	if err := cl.Ping([]byte("confirm-1")); err != nil {
		t.Fatal(err)
	}
	if _, msg, err := cl.ReadMessage(); err != nil || string(msg) != "after" {
		t.Fatal(err, string(msg))
	}
	if p := <-got; p != "confirm-1" {
		t.Fatal(p)
	}
}

func TestReadTimeoutEndsASilentConnection(t *testing.T) {
	cl, _, _ := pipe(t)
	cl.ReadTimeout = 50 * time.Millisecond
	_, _, err := cl.ReadMessage()
	var ne net.Error
	if !errors.As(err, &ne) || !ne.Timeout() {
		t.Fatalf("%v", err)
	}
}

// upgrade is the server side of the handshake (the test server's).
func upgrade(w http.ResponseWriter, r *http.Request) *Conn {
	key := r.Header.Get("Sec-WebSocket-Key")
	sum := sha1.Sum([]byte(key + wsGUID))
	c, rw, err := w.(http.Hijacker).Hijack()
	if err != nil {
		return nil
	}
	_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
		base64.StdEncoding.EncodeToString(sum[:]) + "\r\n\r\n")
	_ = rw.Flush()
	return NewConn(c, rw.Reader, false)
}

func TestDialHandshake(t *testing.T) {
	got := make(chan *http.Request, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got <- r
		if r.Header.Get("Authorization") != "Bearer good" {
			w.WriteHeader(401)
			_, _ = w.Write([]byte(`{"error":"unauthenticated"}`))
			return
		}
		c := upgrade(w, r)
		_ = c.WriteText([]byte("hi"))
		_, msg, _ := c.ReadMessage()
		_ = c.WriteText(append([]byte("echo "), msg...))
	}))
	defer srv.Close()
	d := &Dialer{Timeout: 5 * time.Second}
	_, err := d.DialWS(context.Background(), srv.URL+"/agent/v1/ws", [][2]string{{"Authorization", "Bearer bad"}})
	var he *HandshakeError
	if !errors.As(err, &he) || he.Code != 401 {
		t.Fatalf("%v", err)
	}
	<-got
	c, err := d.DialWS(context.Background(), srv.URL+"/agent/v1/ws", [][2]string{{"Authorization", "Bearer good"}})
	if err != nil {
		t.Fatal(err)
	}
	r := <-got
	if r.Header.Get("Upgrade") != "websocket" || r.Header.Get("Sec-WebSocket-Version") != "13" || r.URL.Path != "/agent/v1/ws" ||
		r.Header.Get("Origin") != "" || r.Header.Get("Sec-WebSocket-Extensions") != "" {
		t.Fatalf("headers %v", r.Header)
	}
	if _, msg, err := c.ReadMessage(); err != nil || string(msg) != "hi" {
		t.Fatal(err, string(msg))
	}
	_ = c.WriteText([]byte("there"))
	if _, msg, err := c.ReadMessage(); err != nil || string(msg) != "echo there" {
		t.Fatal(err, string(msg))
	}
	c.CloseNow()
}

func TestDialRefusesABadAccept(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, rw, _ := w.(http.Hijacker).Hijack()
		defer c.Close()
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: wrong\r\n\r\n")
		_ = rw.Flush()
	}))
	defer srv.Close()
	_, err := (&Dialer{Timeout: 5 * time.Second}).DialWS(context.Background(), srv.URL, nil)
	if err == nil || !strings.Contains(err.Error(), "accept key") {
		t.Fatalf("%v", err)
	}
}

func TestParseTarget(t *testing.T) {
	for in, want := range map[string]Target{
		"https://segap.tail1234.ts.net/agent/v1/ws": {Addr: "segap.tail1234.ts.net:443", Host: "segap.tail1234.ts.net", TLS: true, HostHeader: "segap.tail1234.ts.net", Path: "/agent/v1/ws"},
		"http://100.64.0.5:8080/x/agent/v1/enroll":  {Addr: "100.64.0.5:8080", Host: "100.64.0.5", HostHeader: "100.64.0.5:8080", Path: "/x/agent/v1/enroll"},
		"wss://[fd7a::1]/ws":                        {Addr: "[fd7a::1]:443", Host: "fd7a::1", TLS: true, HostHeader: "[fd7a::1]", Path: "/ws"},
	} {
		got, err := ParseTarget(in)
		if err != nil || got != want {
			t.Errorf("%s: %v %+v", in, err, got)
		}
	}
	for _, bad := range []string{"ftp://x", "https://user:pw@x", "nothing"} {
		if _, err := ParseTarget(bad); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}
