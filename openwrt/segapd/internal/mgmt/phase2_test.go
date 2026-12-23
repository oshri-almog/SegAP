package mgmt

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// HaLowRouter 1.10 relaying (server/PROTOCOL.md): tunnels (node.tunnel), firmware images (node.blob), pre-signed
// confirms (node.confirm). Test data is fictional (0E:5E:A1 serials, private test ranges).

const (
	viaSerial = "0E5EA1000042"
	viaToken  = "00112233445566778899aabbccddeeff"
)

func p2Agent(t *testing.T, h *fakeHost) (*Agent, *logCapture) {
	t.Helper()
	logs := &logCapture{}
	a, _ := newAgent(h, logs, &Dialer{Timeout: 5 * time.Second})
	a.BlobDir = t.TempDir()
	a.Init()
	return a, logs
}

func p2Req(op string, args any, timeoutMs int) Req {
	data, _ := json.Marshal(args)
	var m map[string]json.RawMessage
	_ = json.Unmarshal(data, &m)
	return Req{ID: "r-1", Op: op, Args: m, TimeoutMs: int64(timeoutMs)}
}

func p2Run(a *Agent, op string, args any, timeoutMs int) outcome {
	r := p2Req(op, args, timeoutMs)
	timeout := time.Duration(timeoutMs) * time.Millisecond
	return a.runOp(r, &reqState{}, timeout, time.Now().Add(timeout))
}

func outCode(o outcome) string {
	if o.err == nil {
		return ""
	}
	return asOpError(o.err).Code
}

func viaTarget(port int, ip string) map[string]any {
	return map[string]any{"via": map[string]any{"serial": viaSerial, "port": port, "token": viaToken}, "ip": ip, "port": 80}
}

// fakeVia is a via unit: it checks the HLRT1 line, answers it (ok or a refusal), then answers one HTTP request.
type fakeVia struct {
	ln     net.Listener
	mu     sync.Mutex
	lines  []string
	reqs   []*http.Request
	bodies [][]byte
	refuse string // "token not ..." → HLRT1 ERR token not ...
	silent bool
}

func newFakeVia(t *testing.T) *fakeVia {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	v := &fakeVia{ln: ln}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go v.serve(c)
		}
	}()
	return v
}

func (v *fakeVia) port() int { return v.ln.Addr().(*net.TCPAddr).Port }

func (v *fakeVia) serve(c net.Conn) {
	defer c.Close()
	br := bufio.NewReader(c)
	line, err := br.ReadString('\n')
	if err != nil {
		return
	}
	v.mu.Lock()
	v.lines = append(v.lines, line)
	refuse, silent := v.refuse, v.silent
	v.mu.Unlock()
	if silent {
		time.Sleep(2 * time.Second)
		return
	}
	if refuse != "" {
		_, _ = c.Write([]byte("HLRT1 ERR " + refuse + "\r\n"))
		return
	}
	_, _ = c.Write([]byte("HLRT1 OK\r\n"))
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	body, _ := io.ReadAll(req.Body)
	v.mu.Lock()
	v.reqs = append(v.reqs, req)
	v.bodies = append(v.bodies, body)
	v.mu.Unlock()
	answer := `{"ok":true}`
	fmt.Fprintf(c, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-HLR-RSig: %s\r\nX-HLR-Next: 112233445566778899aabbcc\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
		strings.Repeat("e", 64), len(answer), answer)
}

func p2Host(peer string) *fakeHost {
	h := newFakeHost()
	h.relay = []usb.RelayBoard{
		{LinkID: "u1", Serial: viaSerial, Up: true, Peer: peer, OwnIP: "192.168.4.2", Subnet: "192.168.4.0/24", Remotes: []string{"192.168.150.0/24"}},
		{LinkID: "u2", Serial: "0E5EA1000043", Up: false, Subnet: "10.48.2.0/24"},
	}
	return h
}

func TestTunnelTargetChecks(t *testing.T) {
	ok := func(target map[string]any, extra map[string]any) error {
		args := map[string]any{"target": target, "method": "GET", "path": "/api/status", "headers": map[string]any{"X-HLR-Auth": testSigned}}
		for k, v := range extra {
			args[k] = v
		}
		data, _ := json.Marshal(args)
		_, err := parseRelay(relayArgs(t, string(data)), 15*time.Second)
		return err
	}
	if err := ok(viaTarget(8080, "192.168.150.7"), nil); err != nil {
		t.Fatal(err)
	}
	// port 80 may be left out (it is the only one)
	if err := ok(map[string]any{"via": map[string]any{"serial": viaSerial, "port": 8080, "token": viaToken}, "ip": "10.1.2.3"}, nil); err != nil {
		t.Fatal(err)
	}
	bad := []map[string]any{
		{"via": map[string]any{"serial": viaSerial, "port": 8080, "token": strings.ToUpper(viaToken)}, "ip": "192.168.150.7", "port": 80},
		{"via": map[string]any{"serial": viaSerial, "port": 8080, "token": viaToken[:31]}, "ip": "192.168.150.7", "port": 80},
		{"via": map[string]any{"serial": viaSerial, "port": 0, "token": viaToken}, "ip": "192.168.150.7", "port": 80},
		{"via": map[string]any{"serial": viaSerial, "port": 65536, "token": viaToken}, "ip": "192.168.150.7", "port": 80},
		{"via": map[string]any{"serial": viaSerial, "port": 80.5, "token": viaToken}, "ip": "192.168.150.7", "port": 80},
		{"via": map[string]any{"serial": "nope", "port": 8080, "token": viaToken}, "ip": "192.168.150.7", "port": 80},
		{"via": map[string]any{"serial": viaSerial, "port": 8080, "token": viaToken}, "ip": "8.8.8.8", "port": 80},
		{"via": map[string]any{"serial": viaSerial, "port": 8080, "token": viaToken}, "ip": "192.168.150.7", "port": 8080},
		{"via": map[string]any{"serial": viaSerial, "port": 8080, "token": viaToken}, "ip": "192.168.150.07", "port": 80},
		{"via": "x", "ip": "192.168.150.7", "port": 80},
	}
	for i, b := range bad {
		if err := ok(b, nil); relayCode(err) != "invalid" {
			t.Errorf("%d: %v", i, err)
		}
	}
	// signed only, never Basic
	data, _ := json.Marshal(map[string]any{"target": viaTarget(8080, "192.168.150.7"), "path": "/api/status"})
	if _, err := parseRelay(relayArgs(t, string(data)), 15*time.Second); relayCode(err) != "invalid" {
		t.Fatal(err)
	}
	if err := ok(viaTarget(8080, "192.168.150.7"), map[string]any{"auth": map[string]any{"user": "admin", "pass": "x"}}); relayCode(err) != "invalid" {
		t.Fatal(err)
	}
	// dangerous as for any target
	if err := ok(viaTarget(8080, "192.168.150.7"), map[string]any{"method": "POST", "path": "/api/factory"}); relayCode(err) != "forbidden" {
		t.Fatal(err)
	}
	if ParseTunnelAnswer("HLRT1 OK\r\n") != nil || ParseTunnelAnswer("HLRT1 ERR busy max_conns reached\r\n").Code != "busy" ||
		ParseTunnelAnswer("HTTP/1.1 400 Bad\r\n").Code != "via" || ParseTunnelAnswer("HLRT1 ERR BAD! x").Code != "via" {
		t.Fatal("answer parsing")
	}
	if TunnelLine(viaToken, "192.168.150.7", 80) != "HLRT1 "+viaToken+" 192.168.150.7 80\r\n" {
		t.Fatal("line")
	}
}

func TestTunnelRelay(t *testing.T) {
	v := newFakeVia(t)
	a, logs := p2Agent(t, p2Host("127.0.0.1"))
	args := map[string]any{"target": viaTarget(v.port(), "192.168.150.7"), "method": "POST", "path": "/api/config/confirm",
		"query": map[string]any{"rev": "1a2b3c4d5e6f7081", "a": "x y"}, "headers": map[string]any{"X-HLR-Auth": testSigned}, "timeoutMs": 5000}
	o := p2Run(a, "node.http", args, 10000)
	if o.err != nil {
		t.Fatal(o.err)
	}
	data := o.data.(map[string]any)
	if data["status"] != 200 || data["body"] != `{"ok":true}` || data["headers"].(map[string]string)["X-HLR-RSig"] != strings.Repeat("e", 64) {
		t.Fatalf("%v", data)
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if len(v.lines) != 1 || v.lines[0] != "HLRT1 "+viaToken+" 192.168.150.7 80\r\n" {
		t.Fatalf("%q", v.lines)
	}
	req := v.reqs[0]
	if req.Host != "192.168.150.7" || req.URL.RawQuery != "a=x%20y&rev=1a2b3c4d5e6f7081" || req.Header.Get("X-HLR-Auth") != testSigned ||
		req.Header.Get("Authorization") != "" || req.Header.Get("Accept-Encoding") != "identity" || req.Header.Get("Content-Type") != "application/json" ||
		req.ContentLength != 0 || req.Header.Get("X-Requested-With") != "SegAP" {
		t.Fatalf("%+v", req)
	}
	if strings.Contains(logs.text(), viaToken) || strings.Contains(logs.text(), testSigned) {
		t.Fatal("a secret was logged")
	}
}

func TestTunnelRefusals(t *testing.T) {
	saved := tunnelLine
	tunnelLine = 300 * time.Millisecond
	defer func() { tunnelLine = saved }()
	v := newFakeVia(t)
	a, _ := p2Agent(t, p2Host("127.0.0.1"))
	call := func(target map[string]any) outcome {
		return p2Run(a, "node.http", map[string]any{"target": target, "path": "/api/status", "headers": map[string]any{"X-HLR-Auth": testSigned}}, 10000)
	}
	tunnelCode := func(o outcome) string {
		if o.err == nil {
			return ""
		}
		oe := asOpError(o.err)
		if d, ok := oe.Details.(map[string]any); ok && oe.Code == CodeUnavailable {
			return fmt.Sprint(d["tunnel"])
		}
		return oe.Code
	}
	for _, code := range []string{"token", "dest", "busy", "memory", "connect"} {
		v.mu.Lock()
		v.refuse = code + " the via unit says no (" + viaToken + ")"
		v.mu.Unlock()
		o := call(viaTarget(v.port(), "192.168.150.7"))
		if tunnelCode(o) != code {
			t.Fatalf("%s: %v", code, o.err)
		}
		if m := asOpError(o.err).Message; strings.Contains(m, viaToken) || !strings.Contains(m, "the via unit says no") {
			t.Fatalf("message %q", m)
		}
	}
	v.mu.Lock()
	v.refuse, v.silent = "", true
	v.mu.Unlock()
	if o := call(viaTarget(v.port(), "192.168.150.7")); tunnelCode(o) != "via" {
		t.Fatal(o.err)
	}
	// nothing listens there
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	closed := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	if o := call(viaTarget(closed, "192.168.150.7")); tunnelCode(o) != "via" || strings.Contains(asOpError(o.err).Message, viaToken) {
		t.Fatal(o.err)
	}
	// the via board is on a link that is down; not on any link
	down := viaTarget(v.port(), "192.168.150.7")
	down["via"].(map[string]any)["serial"] = "0E5EA1000043"
	if o := call(down); tunnelCode(o) != "via" {
		t.Fatal(o.err)
	}
	unknown := viaTarget(v.port(), "192.168.150.7")
	unknown["via"].(map[string]any)["serial"] = "0E5EA1000044"
	if o := call(unknown); outCode(o) != "invalid" {
		t.Fatal(o.err)
	}
}

// ---------------------------------------------------------------- firmware images

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func sha(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func TestBlobPutChecks(t *testing.T) {
	a, _ := p2Agent(t, newFakeHost())
	img := []byte(strings.Repeat("HaLowRouter image ", 1000))
	put := func(id string, offset int, data []byte, extra map[string]any) outcome {
		args := map[string]any{"blobId": id, "size": len(img), "sha256": sha(img), "offset": offset, "data": b64(data)}
		for k, v := range extra {
			args[k] = v
		}
		return p2Run(a, "node.blob.put", args, 10000)
	}
	for i, extra := range []map[string]any{
		{"blobId": ""}, {"blobId": "a/b"}, {"blobId": strings.Repeat("x", 65)},
		{"size": 0}, {"size": MaxBlobSize + 1}, {"size": 1.5},
		{"sha256": strings.ToUpper(sha(img))}, {"sha256": "abc"},
		{"offset": -1}, {"data": "not base64!"}, {"data": ""}, {"data": b64(make([]byte, MaxBlobPiece+1))},
	} {
		if o := put("fw1", 0, img[:100], extra); outCode(o) != "invalid" {
			t.Errorf("%d %v: %v", i, extra, o.err)
		}
	}
	// pieces in order: a new blob starts at 0; the next piece starts where the last ended
	if o := put("fw1", 100, img[100:200], nil); outCode(o) != "invalid" || asOpError(o.err).Details.(map[string]any)["received"] != 0 {
		t.Fatal(o.err)
	}
	if o := put("fw1", 0, img[:5000], nil); o.err != nil || o.data.(map[string]any)["received"] != int64(5000) || o.data.(map[string]any)["complete"] != false {
		t.Fatal(o)
	}
	o := put("fw1", 4000, img[4000:6000], nil)
	if outCode(o) != "invalid" || asOpError(o.err).Details.(map[string]any)["received"] != int64(5000) {
		t.Fatal(o.err)
	}
	if o := put("fw1", 5000, img[5000:], map[string]any{"size": len(img) + 1}); outCode(o) != "invalid" {
		t.Fatal(o.err)
	}
	if o := put("fw1", 5000, append(append([]byte{}, img[5000:]...), 'x'), nil); outCode(o) != "invalid" {
		t.Fatal("past its size", o.err)
	}
	o = put("fw1", 5000, img[5000:], nil)
	if o.err != nil || o.data.(map[string]any)["complete"] != true || o.data.(map[string]any)["received"] != int64(len(img)) {
		t.Fatal(o)
	}
	// a wrong hash: invalid at the last piece, and the blob is gone
	bad := append([]byte{}, img...)
	bad[10] = 'X'
	if o := p2Run(a, "node.blob.put", map[string]any{"blobId": "fw2", "size": len(img), "sha256": sha(img), "offset": 0, "data": b64(bad)}, 10000); outCode(o) != "invalid" {
		t.Fatal(o)
	}
	if a.blobs.Len() != 1 {
		t.Fatal(a.blobs.Len())
	}
	// at most 2: a third new one is busy
	if o := put("fw2", 0, img[:10], nil); o.err != nil {
		t.Fatal(o.err)
	}
	if o := put("fw3", 0, img[:10], nil); outCode(o) != "busy" {
		t.Fatal(o.err)
	}
	if o := p2Run(a, "node.blob.drop", map[string]any{"blobId": "fw2"}, 10000); o.err != nil || o.data.(map[string]any)["dropped"] != true {
		t.Fatal(o)
	}
	if o := p2Run(a, "node.blob.drop", map[string]any{"blobId": "fw2"}, 10000); o.data.(map[string]any)["dropped"] != false {
		t.Fatal(o)
	}
	if o := p2Run(a, "node.blob.drop", map[string]any{"blobId": "../x"}, 10000); outCode(o) != "invalid" {
		t.Fatal(o)
	}
	// idle for 15 minutes: dropped
	now := time.Now()
	a.blobs.Now = func() time.Time { return now.Add(BlobIdle) }
	a.blobs.Sweep()
	if a.blobs.Len() != 0 {
		t.Fatal("not swept")
	}
}

// fakeOTA is a unit's web server taking the signed upload: it parses the multipart body.
func fakeOTA(t *testing.T) (net.Listener, chan map[string]any) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	got := make(chan map[string]any, 4)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		info := map[string]any{"path": r.URL.Path, "query": r.URL.RawQuery, "auth": r.Header.Get("X-HLR-Auth"), "basic": r.Header.Get("Authorization"),
			"length": r.ContentLength, "chunked": len(r.TransferEncoding) > 0, "host": r.Host}
		mt, params, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		info["type"] = mt
		if mt == "multipart/form-data" {
			mr := multipart.NewReader(r.Body, params["boundary"])
			p, err := mr.NextPart()
			if err == nil {
				data, _ := io.ReadAll(p)
				info["field"], info["filename"], info["data"] = p.FormName(), p.FileName(), data
				info["partType"] = p.Header.Get("Content-Type")
				if _, err := mr.NextPart(); err != io.EOF {
					info["extra"] = true
				}
			}
		}
		got <- info
		w.Header().Set("X-HLR-RSig", strings.Repeat("f", 64))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"msg":"rebooting into the new image"}`))
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { srv.Close() })
	return ln, got
}

func TestBlobUpload(t *testing.T) {
	ln, got := fakeOTA(t)
	h := p2Host("192.168.4.1")
	a, _ := p2Agent(t, h)
	a.BoardDial = func(network, addr string, timeout time.Duration) (net.Conn, error) {
		if addr != "192.168.150.7:80" {
			return nil, fmt.Errorf("unexpected dial %s", addr)
		}
		return net.DialTimeout(network, ln.Addr().String(), timeout)
	}
	img := make([]byte, 300000)
	for i := range img {
		img[i] = byte(i * 7)
	}
	for off := 0; off < len(img); off += MaxBlobPiece {
		end := min(off+MaxBlobPiece, len(img))
		if o := p2Run(a, "node.blob.put", map[string]any{"blobId": "rc32-1.10.0", "size": len(img), "sha256": sha(img), "offset": off, "data": b64(img[off:end])}, 10000); o.err != nil {
			t.Fatal(o.err)
		}
	}
	upload := func(extra map[string]any) outcome {
		args := map[string]any{"target": map[string]any{"ip": "192.168.150.7"}, "method": "POST", "path": "/api/ota",
			"query":    map[string]any{"size": fmt.Sprint(len(img)), "sha256": sha(img), "confirm_s": "300"},
			"bodyBlob": map[string]any{"blobId": "rc32-1.10.0", "field": "firmware", "filename": "rc32-1.10.0.bin"},
			"headers":  map[string]any{"X-HLR-Auth": testSigned}, "timeoutMs": 120000}
		for k, v := range extra {
			if v == nil {
				delete(args, k)
			} else {
				args[k] = v
			}
		}
		return p2Run(a, "node.http", args, 130000)
	}
	o := upload(nil)
	if o.err != nil {
		t.Fatal(o.err)
	}
	if d := o.data.(map[string]any); d["status"] != 200 || d["headers"].(map[string]string)["X-HLR-RSig"] != strings.Repeat("f", 64) {
		t.Fatalf("%v", d)
	}
	info := <-got
	data, _ := info["data"].([]byte)
	if info["path"] != "/api/ota" || info["query"] != "confirm_s=300&sha256="+sha(img)+"&size=300000" || info["auth"] != testSigned || info["basic"] != "" ||
		info["type"] != "multipart/form-data" || info["field"] != "firmware" || info["filename"] != "rc32-1.10.0.bin" || info["chunked"] != false ||
		info["partType"] != "application/octet-stream" || info["extra"] != nil || string(data) != string(img) || info["host"] != "192.168.150.7" {
		t.Fatalf("%v", info)
	}
	if info["length"].(int64) <= int64(len(img)) {
		t.Fatal(info["length"])
	}
	// the blob stays (the server drops it)
	if a.blobs.Len() != 1 {
		t.Fatal("dropped")
	}
	for i, extra := range []map[string]any{
		{"path": "/api/config"}, {"method": "GET"}, {"body": "{}"}, {"headers": nil},
		{"bodyBlob": map[string]any{"blobId": "rc32-1.10.0", "field": "firm ware", "filename": "x.bin"}},
		{"bodyBlob": map[string]any{"blobId": "rc32-1.10.0", "field": "firmware", "filename": "x\".bin"}},
		{"bodyBlob": map[string]any{"blobId": "other", "field": "firmware", "filename": "x.bin"}},
	} {
		if o := upload(extra); outCode(o) != "invalid" {
			t.Errorf("%d %v: %v", i, extra, o.err)
		}
	}
	// an incomplete blob can't be sent
	_ = p2Run(a, "node.blob.put", map[string]any{"blobId": "half", "size": 10, "sha256": sha([]byte("0123456789")), "offset": 0, "data": b64([]byte("01234"))}, 10000)
	if o := upload(map[string]any{"bodyBlob": map[string]any{"blobId": "half", "field": "firmware", "filename": "x.bin"}}); outCode(o) != "invalid" {
		t.Fatal(o.err)
	}
	// the upload's timeout may be up to 300 s
	r, err := parseRelay(relayArgs(t, `{"target":{"ip":"192.168.150.7"},"method":"POST","path":"/api/ota","bodyBlob":{"blobId":"a","field":"f","filename":"f.bin"},"headers":{"X-HLR-Auth":"`+testSigned+`"},"timeoutMs":600000}`), 400*time.Second)
	if err != nil || r.timeout != 300*time.Second {
		t.Fatal(r, err)
	}
}

func TestBlobUploadThroughATunnel(t *testing.T) {
	v := newFakeVia(t)
	a, _ := p2Agent(t, p2Host("127.0.0.1"))
	img := []byte("a tiny fictional image")
	if o := p2Run(a, "node.blob.put", map[string]any{"blobId": "tiny", "size": len(img), "sha256": sha(img), "offset": 0, "data": b64(img)}, 10000); o.err != nil {
		t.Fatal(o.err)
	}
	o := p2Run(a, "node.http", map[string]any{"target": viaTarget(v.port(), "192.168.150.9"), "method": "POST", "path": "/api/ota",
		"query": map[string]any{"size": fmt.Sprint(len(img)), "sha256": sha(img)}, "headers": map[string]any{"X-HLR-Auth": testSigned},
		"bodyBlob": map[string]any{"blobId": "tiny", "field": "firmware", "filename": "tiny.bin"}}, 30000)
	if o.err != nil {
		t.Fatal(o.err)
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if len(v.bodies) != 1 || !strings.Contains(string(v.bodies[0]), string(img)) || !strings.HasPrefix(v.reqs[0].Header.Get("Content-Type"), "multipart/form-data; boundary=segap-") {
		t.Fatalf("%q", v.bodies)
	}
}

// ---------------------------------------------------------------- pre-signed confirms

func confirmArgs(target any, rev string) map[string]any {
	return map[string]any{"target": target, "method": "POST", "path": "/api/config/confirm", "query": map[string]any{"rev": rev},
		"contentType": "application/json", "body": "", "headers": map[string]any{"X-HLR-Auth": testSigned + rev[:2]}, "timeoutMs": 5000}
}

func TestArmChecks(t *testing.T) {
	a, _ := p2Agent(t, p2Host("192.168.4.1"))
	good := func() map[string]any {
		return map[string]any{"armId": "job17-lq3k2x", "downMs": 15000, "validMs": 92000, "confirms": []any{
			confirmArgs(map[string]any{"serial": viaSerial}, "1a2b3c4d5e6f7081"),
			confirmArgs(map[string]any{"ip": "192.168.150.100"}, "77aa01c3e9d2b456"),
			confirmArgs(viaTarget(8080, "10.42.0.9"), "99bb01c3e9d2b456"),
		}}
	}
	if o := p2Run(a, "node.confirm.arm", good(), 10000); o.err != nil || o.data.(map[string]any)["armed"] != 3 {
		t.Fatal(o)
	}
	mutate := func(f func(m map[string]any, c map[string]any)) map[string]any {
		m := good()
		f(m, m["confirms"].([]any)[1].(map[string]any))
		return m
	}
	for i, m := range []map[string]any{
		mutate(func(m, c map[string]any) { m["armId"] = "a b" }),
		mutate(func(m, c map[string]any) { m["downMs"] = 999 }),
		mutate(func(m, c map[string]any) { m["downMs"] = 60001 }),
		mutate(func(m, c map[string]any) { m["validMs"] = 120001 }),
		mutate(func(m, c map[string]any) { m["confirms"] = []any{} }),
		mutate(func(m, c map[string]any) {
			var l []any
			for j := 0; j < 17; j++ {
				l = append(l, confirmArgs(map[string]any{"serial": viaSerial}, "1a2b3c4d5e6f7081"))
			}
			m["confirms"] = l
		}),
		mutate(func(m, c map[string]any) { c["method"] = "GET" }),
		mutate(func(m, c map[string]any) { c["method"] = "post" }),
		mutate(func(m, c map[string]any) { c["path"] = "/api/config" }),
		mutate(func(m, c map[string]any) { c["path"] = "/api/config/confirm/" }),
		mutate(func(m, c map[string]any) { delete(c, "headers") }),
		mutate(func(m, c map[string]any) { c["auth"] = map[string]any{"user": "admin", "pass": "x"} }),
		mutate(func(m, c map[string]any) { c["dangerous"] = false }),
		mutate(func(m, c map[string]any) { c["body"] = "{}" }),
		mutate(func(m, c map[string]any) { c["target"] = map[string]any{"ip": "192.168.77.1"} }),     // not routed: node.http says forbidden
		mutate(func(m, c map[string]any) { c["target"] = map[string]any{"serial": "0E5EA1000043"} }), // its link is down
	} {
		if o := p2Run(a, "node.confirm.arm", m, 10000); outCode(o) != "invalid" {
			t.Errorf("%d: %v", i, o.err)
		}
	}
	// at most 8 arms: a ninth new id is busy, the same id replaces
	for i := 2; i <= 8; i++ {
		m := good()
		m["armId"] = fmt.Sprintf("arm-%d", i)
		if o := p2Run(a, "node.confirm.arm", m, 10000); o.err != nil {
			t.Fatal(o.err)
		}
	}
	m := good()
	m["armId"] = "arm-9"
	if o := p2Run(a, "node.confirm.arm", m, 10000); outCode(o) != "busy" {
		t.Fatal(o.err)
	}
	if o := p2Run(a, "node.confirm.arm", good(), 10000); o.err != nil {
		t.Fatal(o.err)
	}
	if o := p2Run(a, "node.confirm.cancel", map[string]any{"armId": "arm-2"}, 10000); o.data.(map[string]any)["cancelled"] != true {
		t.Fatal(o)
	}
	if o := p2Run(a, "node.confirm.cancel", map[string]any{"armId": "arm-2"}, 10000); o.data.(map[string]any)["cancelled"] != false || o.data.(map[string]any)["delivered"] != nil {
		t.Fatal(o)
	}
}

// pump reads a server-side connection (answering the agent's pings) and hands its messages over.
func pump(c *Conn) chan msg {
	ch := make(chan msg, 64)
	go func() {
		defer close(ch)
		for {
			_, data, err := c.ReadMessage()
			if err != nil {
				return
			}
			var m msg
			if json.Unmarshal(data, &m) == nil {
				ch <- m
			}
		}
	}()
	return ch
}

func await(t *testing.T, ch chan msg, ok func(msg) bool) msg {
	t.Helper()
	timer := time.After(10 * time.Second)
	for {
		select {
		case m, open := <-ch:
			if !open {
				t.Fatal("the connection ended")
			}
			if ok(m) {
				return m
			}
		case <-timer:
			t.Fatal("timed out")
		}
	}
}

func pcall(t *testing.T, c *Conn, ch chan msg, op string, args any) msg {
	t.Helper()
	reqN++
	id := fmt.Sprintf("p-%d", reqN)
	data, _ := json.Marshal(map[string]any{"t": "req", "id": id, "op": op, "args": args, "timeoutMs": 10000})
	if err := c.WriteText(data); err != nil {
		t.Fatal(err)
	}
	return await(t, ch, func(m msg) bool { return m["t"] == "res" && m["id"] == id })
}

func confirmCalls(h *fakeHost) []string {
	var out []string
	h.locked(func() {
		for _, c := range h.httpCalls {
			if strings.Contains(c, "/api/config/confirm") {
				out = append(out, c)
			}
		}
	})
	return out
}

func TestArmDeliveryWhenTheServerGoesSilent(t *testing.T) {
	fs := newFakeServer(t, false)
	h := p2Host("192.168.4.1")
	h.status = map[string]int{"192.168.150.101": 409}
	logs := &logCapture{}
	a, _ := newAgent(h, logs, &Dialer{Timeout: 5 * time.Second})
	a.BlobDir = t.TempDir()
	if _, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "K7Q2-M9XD-4H"}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.Run(ctx)
	welcome := []byte(`{"t":"welcome","deviceId":"dev-1","name":"r","telemetry":{"intervalS":3600,"watchIntervalS":5}}`)
	c := fs.next(t)
	read(t, c, "hello", nil)
	_ = c.WriteText(welcome)
	ch := pump(c)
	arm := map[string]any{"armId": "job17-a", "downMs": 1000, "validMs": 60000, "confirms": []any{
		confirmArgs(map[string]any{"ip": "192.168.150.100"}, "1a2b3c4d5e6f7081"),
		confirmArgs(map[string]any{"ip": "192.168.150.101"}, "77aa01c3e9d2b456"),
		confirmArgs(map[string]any{"ip": "192.168.150.102"}, "99bb01c3e9d2b456"),
	}}
	if res := pcall(t, c, ch, "node.confirm.arm", arm); res["ok"] != true {
		t.Fatalf("%v", res)
	}
	// A healthy connection: the server sends nothing for 3 downMs, but answers the agent's pings: nothing is delivered.
	time.Sleep(3 * time.Second)
	if n := len(confirmCalls(h)); n != 0 {
		t.Fatalf("delivered on a healthy connection: %d", n)
	}
	if res := pcall(t, c, ch, "node.confirm.cancel", map[string]any{"armId": "job17-a"}); res["data"].(map[string]any)["cancelled"] != true {
		t.Fatalf("%v", res)
	}
	arm["armId"] = "job17-b"
	if res := pcall(t, c, ch, "node.confirm.arm", arm); res["ok"] != true {
		t.Fatalf("%v", res)
	}
	// The server goes silent (it stops reading: no pongs either): delivered after downMs, stopping at the 409.
	silentSince := time.Now()
	c.CloseNow() // from the agent's side the connection just stops answering until it notices
	waitFor(t, "delivery", func() bool { return len(confirmCalls(h)) == 2 })
	if took := time.Since(silentSince); took > 5*time.Second {
		t.Fatalf("delivered after %s", took)
	}
	calls := confirmCalls(h)
	if !strings.Contains(calls[0], "192.168.150.100:80/api/config/confirm?rev=1a2b3c4d5e6f7081") || !strings.Contains(calls[0], testSigned+"1a") ||
		strings.Contains(calls[0], "Authorization") || !strings.Contains(calls[1], "192.168.150.101") {
		t.Fatalf("%q", calls)
	}
	// After the next welcome: the event with what the units answered.
	c2 := fs.next(t)
	read(t, c2, "hello", nil)
	_ = c2.WriteText(welcome)
	ch2 := pump(c2)
	ev := await(t, ch2, func(m msg) bool { return m["t"] == "evt" && m["kind"] == "node.confirm.delivered" })
	d := ev["data"].(map[string]any)
	results := d["results"].([]any)
	if d["armId"] != "job17-b" || d["reason"] != "silent" || len(results) != 2 {
		t.Fatalf("%v", d)
	}
	r0, r1 := results[0].(map[string]any), results[1].(map[string]any)
	if r0["index"] != 0.0 || r0["status"] != 200.0 || r0["body"] != `{"ok":true}` || r0["headers"].(map[string]any)["X-HLR-Next"] != "112233445566778899aabbcc" ||
		r1["index"] != 1.0 || r1["status"] != 409.0 {
		t.Fatalf("%v", results)
	}
	if res := pcall(t, c2, ch2, "node.confirm.cancel", map[string]any{"armId": "job17-b"}); res["data"].(map[string]any)["cancelled"] != false ||
		res["data"].(map[string]any)["delivered"] != 2.0 {
		t.Fatalf("%v", res)
	}
	// Revoked (4001): every arm is dropped without sending anything.
	arm["armId"] = "job17-c"
	if res := pcall(t, c2, ch2, "node.confirm.arm", arm); res["ok"] != true {
		t.Fatalf("%v", res)
	}
	c2.Close(4001, "revoked")
	waitFor(t, "removed", func() bool { return a.Status().Phase == PhaseRemoved })
	time.Sleep(1500 * time.Millisecond)
	if n := len(confirmCalls(h)); n != 2 || a.arms.count() != 0 {
		t.Fatalf("after revocation: %d calls, %d arms", n, a.arms.count())
	}
	if text := logs.text(); strings.Contains(text, testSigned) {
		t.Fatal("an X-HLR-Auth value was logged")
	}
}

func TestArmExpires(t *testing.T) {
	a, _ := p2Agent(t, p2Host("192.168.4.1"))
	if o := p2Run(a, "node.confirm.arm", map[string]any{"armId": "short", "downMs": 1000, "validMs": 1000, "confirms": []any{
		confirmArgs(map[string]any{"ip": "192.168.150.100"}, "1a2b3c4d5e6f7081")}}, 10000); o.err != nil {
		t.Fatal(o.err)
	}
	// no frame ever came (never connected): nothing to deliver; past validMs it is gone
	time.Sleep(1100 * time.Millisecond)
	a.arms.due(time.Now())
	if a.arms.count() != 0 {
		t.Fatal("kept past validMs")
	}
	if o := p2Run(a, "node.confirm.cancel", map[string]any{"armId": "short"}, 10000); o.data.(map[string]any)["delivered"] != nil {
		t.Fatal(o)
	}
}

func TestCapsHavePhase2(t *testing.T) {
	for _, c := range []string{"node.tunnel", "node.confirm", "node.blob"} {
		found := false
		for _, x := range Caps {
			found = found || x == c
		}
		if !found {
			t.Fatal(c)
		}
	}
}

// ---------------------------------------------------------------- review fixes

func TestBlobFilesAreOnePerID(t *testing.T) {
	ids := []string{"a:", "a_c", "a.", "a_d", "a_", "a__"}
	seen := map[string]string{}
	for _, id := range ids {
		f := blobFile("/tmp/x", id)
		if o, dup := seen[f]; dup {
			t.Fatalf("%q and %q share %s", o, id, f)
		}
		seen[f] = id
	}
	a, _ := p2Agent(t, newFakeHost())
	one, two := []byte("first fictional image"), []byte("second fictional image!")
	for _, x := range []struct {
		id  string
		img []byte
	}{{"a:", one}, {"a_c", two}} {
		if o := p2Run(a, "node.blob.put", map[string]any{"blobId": x.id, "size": len(x.img), "sha256": sha(x.img), "offset": 0, "data": b64(x.img)}, 10000); o.err != nil {
			t.Fatal(x.id, o.err)
		}
	}
	for id, img := range map[string][]byte{"a:": one, "a_c": two} {
		f, size, done, err := a.blobs.openBlob(id)
		if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(f)
		done()
		if size != int64(len(img)) || string(data) != string(img) {
			t.Fatalf("%s: %q", id, data)
		}
	}
}

func TestBlobPlacementCountsWhatHeldImagesStillWrite(t *testing.T) {
	a, _ := p2Agent(t, newFakeHost())
	dir := a.BlobDir
	var seen []map[string]int64
	a.blobs.Dir = func(size int64, pending map[string]int64) (string, error) {
		seen = append(seen, pending)
		return dir, nil
	}
	big := make([]byte, 400000)
	if o := p2Run(a, "node.blob.put", map[string]any{"blobId": "fw1", "size": len(big), "sha256": sha(big), "offset": 0, "data": b64(big[:100000])}, 10000); o.err != nil {
		t.Fatal(o.err)
	}
	if o := p2Run(a, "node.blob.put", map[string]any{"blobId": "fw2", "size": 10, "sha256": sha(big[:10]), "offset": 0, "data": b64(big[:10])}, 10000); o.err != nil {
		t.Fatal(o.err)
	}
	if len(seen) != 2 || len(seen[0]) != 0 || seen[1][dir] != 300000 {
		t.Fatalf("%v", seen)
	}

	// The router: two 8 MiB images started together don't both go to a /tmp with room for one.
	f := system.NewFake()
	f.Files["/proc/meminfo"] = []byte("MemTotal: 125000 kB\nMemAvailable: 60000 kB\n")
	f.Queries["df -Pk /tmp"] = "Filesystem 1024-blocks Used Available Capacity Mounted on\ntmpfs 62000 1000 61000 2% /tmp\n"
	f.Files["/proc/mounts"] = []byte("/dev/sda1 /mnt/sda1 ext4 rw,relatime 0 0\n")
	f.Dirs["/mnt/sda1"] = []string{"segap"}
	f.Queries["df -Pk /mnt/sda1"] = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 30000000 1000 29999000 1% /mnt/sda1\n"
	h := &RouterHost{Sys: f}
	const mib = 1 << 20
	if d, err := h.BlobDir(8*mib, nil); err != nil || d != blobTmpDir {
		t.Fatal(d, err)
	}
	if d, err := h.BlobDir(8*mib, map[string]int64{blobTmpDir: 8 * mib}); err != nil || d != "/mnt/sda1/segap/blobs" {
		t.Fatal(d, err)
	}
	// without SegAP storage: /tmp while it still fits tightly, else no room
	f.Files["/proc/mounts"] = []byte("")
	if d, err := h.BlobDir(8*mib, map[string]int64{blobTmpDir: 8 * mib}); err != nil || d != blobTmpDir {
		t.Fatal(d, err)
	}
	f.Files["/proc/meminfo"] = []byte("MemAvailable: 30000 kB\n")
	if _, err := h.BlobDir(8*mib, map[string]int64{blobTmpDir: 8 * mib}); relayCode(err) != "unavailable" {
		t.Fatal(err)
	}
}

func TestOnlyTheSilentConnectionIsClosedAfterADelivery(t *testing.T) {
	h := p2Host("192.168.4.1")
	a, _ := p2Agent(t, h)
	pipe := func() (*session, net.Conn) {
		x, y := net.Pipe()
		ses := &session{conn: NewConn(x, nil, true), welcomed: true}
		return ses, y
	}
	silent, silentPeer := pipe()
	fresh, freshPeer := pipe()
	a.mu.Lock()
	a.ses = fresh // welcomed during the delivery
	a.mu.Unlock()
	r, err := parseArmedConfirm(relayArgs(t, mustJSON(confirmArgs(map[string]any{"ip": "192.168.150.100"}, "1a2b3c4d5e6f7081"))), h.relay)
	if err != nil {
		t.Fatal(err)
	}
	a.deliverArms([]*arm{{id: "j1", down: time.Second, valid: time.Minute, received: time.Now(), reqs: []*relayReq{r}}}, silent)
	closed := func(c net.Conn) bool {
		_ = c.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
		_, err := c.Read(make([]byte, 1))
		var ne net.Error
		return !(errors.As(err, &ne) && ne.Timeout())
	}
	if !closed(silentPeer) {
		t.Fatal("the silent connection stayed open")
	}
	if closed(freshPeer) {
		t.Fatal("the connection welcomed meanwhile was closed")
	}
	if len(confirmCalls(h)) != 1 {
		t.Fatal(confirmCalls(h))
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
