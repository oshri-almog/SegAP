package usb

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// HTTP is a small HTTP/1.1 client for the boards' API: one request per connection ("Connection: close"),
// Content-Length or chunked answers. net/http would add about 2 MB to segapd (it pulls in TLS); the boards speak
// plain HTTP on port 80 of an address on the router's own USB link.
type HTTP struct {
	Port    int // 80
	Connect time.Duration
	Read    time.Duration
	Dial    func(network, addr string, timeout time.Duration) (net.Conn, error)
}

// MaxBody is the most a board's answer may be.
const MaxBody = 2 << 20

// NewHTTP is the client with the app's timeouts: 3 s to connect, 5 s to read; 8 s on the slow big-endian MIPS
// routers (the GL-AR300M class).
func NewHTTP() *HTTP {
	read := 5 * time.Second
	if runtime.GOARCH == "mips" {
		read = 8 * time.Second
	}
	return &HTTP{Port: 80, Connect: 3 * time.Second, Read: read, Dial: net.DialTimeout}
}

// Do sends one request and returns the status code and body.
func (h *HTTP) Do(method, host, path string, headers [][2]string, body []byte) (int, []byte, error) {
	port := h.Port
	if port == 0 {
		port = 80
	}
	dial := h.Dial
	if dial == nil {
		dial = net.DialTimeout
	}
	conn, err := dial("tcp", net.JoinHostPort(host, strconv.Itoa(port)), h.Connect)
	if err != nil {
		return 0, nil, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(h.Read))
	var req bytes.Buffer
	fmt.Fprintf(&req, "%s %s HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n", method, path, host)
	for _, kv := range headers {
		fmt.Fprintf(&req, "%s: %s\r\n", kv[0], kv[1])
	}
	if body != nil || method == "POST" {
		fmt.Fprintf(&req, "Content-Length: %d\r\n", len(body))
	}
	req.WriteString("\r\n")
	req.Write(body)
	if _, err := conn.Write(req.Bytes()); err != nil {
		return 0, nil, err
	}
	return readResponse(bufio.NewReader(conn))
}

func readResponse(r *bufio.Reader) (int, []byte, error) {
	status, err := r.ReadString('\n')
	if err != nil {
		return 0, nil, err
	}
	f := strings.Fields(status)
	if len(f) < 2 || !strings.HasPrefix(f[0], "HTTP/") {
		return 0, nil, fmt.Errorf("not an HTTP answer: %q", strings.TrimSpace(status))
	}
	code, err := strconv.Atoi(f[1])
	if err != nil {
		return 0, nil, fmt.Errorf("bad status line %q", strings.TrimSpace(status))
	}
	length, chunked := -1, false
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return 0, nil, err
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			break
		}
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		v = strings.TrimSpace(v)
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "content-length":
			if n, err := strconv.Atoi(v); err == nil && n >= 0 {
				length = n
			}
		case "transfer-encoding":
			chunked = strings.Contains(strings.ToLower(v), "chunked")
		}
	}
	var body []byte
	switch {
	case chunked:
		body, err = readChunked(r)
	case length >= 0:
		if length > MaxBody {
			return 0, nil, errors.New("answer too large")
		}
		body = make([]byte, length)
		_, err = io.ReadFull(r, body)
	default:
		body, err = io.ReadAll(io.LimitReader(r, MaxBody+1))
		if err == nil && len(body) > MaxBody {
			err = errors.New("answer too large")
		}
	}
	if err != nil {
		return 0, nil, err
	}
	return code, body, nil
}

func readChunked(r *bufio.Reader) ([]byte, error) {
	var out []byte
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return nil, err
		}
		line = strings.TrimSpace(line)
		if i := strings.IndexByte(line, ';'); i >= 0 {
			line = line[:i]
		}
		n, err := strconv.ParseInt(line, 16, 32)
		if err != nil || n < 0 {
			return nil, fmt.Errorf("bad chunk size %q", line)
		}
		if n == 0 {
			// Trailers, up to the empty line (or the end).
			for {
				t, err := r.ReadString('\n')
				if err != nil || strings.TrimSpace(t) == "" {
					return out, nil
				}
			}
		}
		if len(out)+int(n) > MaxBody {
			return nil, errors.New("answer too large")
		}
		chunk := make([]byte, n)
		if _, err := io.ReadFull(r, chunk); err != nil {
			return nil, err
		}
		out = append(out, chunk...)
		if _, err := r.ReadString('\n'); err != nil {
			return nil, err
		}
	}
}
