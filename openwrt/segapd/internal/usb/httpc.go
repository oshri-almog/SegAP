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
	head, resp, err := h.Exchange(method, host, path, headers, body, MaxBody)
	if err != nil {
		return 0, nil, err
	}
	return head.Code, resp, nil
}

// Exchange sends one request and returns the answer's status and headers, and its body (at most max bytes).
func (h *HTTP) Exchange(method, host, path string, headers [][2]string, body []byte, max int) (*Head, []byte, error) {
	var src io.Reader
	if body != nil {
		src = bytes.NewReader(body)
	}
	return h.Stream(method, host, path, headers, src, int64(len(body)), max)
}

// Stream is Exchange with a body of length bytes read from body as it is sent (nil: none; a POST still says
// Content-Length: 0), for a firmware image that isn't held in memory. Read bounds the whole exchange after the
// connection is made (h.Dial's own time included in Connect).
func (h *HTTP) Stream(method, host, path string, headers [][2]string, body io.Reader, length int64, max int) (*Head, []byte, error) {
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
		return nil, nil, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(h.Read))
	var req bytes.Buffer
	hostHeader := host
	if port != 80 {
		hostHeader = net.JoinHostPort(host, strconv.Itoa(port))
	}
	fmt.Fprintf(&req, "%s %s HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n", method, path, hostHeader)
	for _, kv := range headers {
		fmt.Fprintf(&req, "%s: %s\r\n", kv[0], kv[1])
	}
	if body != nil || method == "POST" {
		fmt.Fprintf(&req, "Content-Length: %d\r\n", length)
	}
	req.WriteString("\r\n")
	if body != nil && length <= 64<<10 {
		// A small body goes in the same write as the head (one packet, as before).
		if _, err := io.CopyN(&req, body, length); err != nil {
			return nil, nil, err
		}
		body = nil
	}
	if _, err := conn.Write(req.Bytes()); err != nil {
		return nil, nil, err
	}
	if body != nil {
		if n, err := io.CopyN(conn, body, length); err != nil {
			return nil, nil, fmt.Errorf("sending the body (%d of %d bytes): %w", n, length, err)
		}
	}
	r := bufio.NewReader(conn)
	head, err := ReadHead(r)
	if err != nil {
		return nil, nil, err
	}
	resp, err := ReadBody(r, head, max)
	if err != nil {
		return nil, nil, err
	}
	return head, resp, nil
}

// Head is an HTTP answer's status code and headers (names in lower case; a repeated header keeps its last value).
type Head struct {
	Code   int
	Header map[string]string
}

// ReadHead reads an answer's status line and headers.
func ReadHead(r *bufio.Reader) (*Head, error) {
	status, err := r.ReadString('\n')
	if err != nil {
		return nil, err
	}
	f := strings.Fields(status)
	if len(f) < 2 || !strings.HasPrefix(f[0], "HTTP/") {
		return nil, fmt.Errorf("not an HTTP answer: %q", clip(strings.TrimSpace(status), 80))
	}
	code, err := strconv.Atoi(f[1])
	if err != nil {
		return nil, fmt.Errorf("bad status line %q", clip(strings.TrimSpace(status), 80))
	}
	h := &Head{Code: code, Header: map[string]string{}}
	for n := 0; ; n++ {
		line, err := r.ReadString('\n')
		if err != nil {
			return nil, err
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			return h, nil
		}
		if n > 100 {
			return nil, errors.New("too many headers")
		}
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		h.Header[strings.ToLower(strings.TrimSpace(k))] = strings.TrimSpace(v)
	}
}

// ReadBody reads the body that follows h: Content-Length, chunked, or up to the end of the connection. More than
// max bytes is an error.
func ReadBody(r *bufio.Reader, h *Head, max int) ([]byte, error) {
	if h.Code == 204 || h.Code == 304 || (h.Code >= 100 && h.Code < 200) {
		return []byte{}, nil
	}
	if strings.Contains(strings.ToLower(h.Header["transfer-encoding"]), "chunked") {
		return readChunked(r, max)
	}
	if v, ok := h.Header["content-length"]; ok {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			return nil, fmt.Errorf("bad Content-Length %q", v)
		}
		if n > max {
			return nil, errors.New("answer too large")
		}
		body := make([]byte, n)
		if _, err := io.ReadFull(r, body); err != nil {
			return nil, err
		}
		return body, nil
	}
	body, err := io.ReadAll(io.LimitReader(r, int64(max)+1))
	if err == nil && len(body) > max {
		err = errors.New("answer too large")
	}
	if err != nil {
		return nil, err
	}
	return body, nil
}

func readChunked(r *bufio.Reader, max int) ([]byte, error) {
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
		if len(out)+int(n) > max {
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
