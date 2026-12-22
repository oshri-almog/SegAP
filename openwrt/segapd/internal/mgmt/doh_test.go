package mgmt

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// The public enrollment when the router's DNS answers the server's name with its tailnet address (an upstream
// resolver with MagicDNS): resolved over DNS over HTTPS instead, then reached with SNI and Host = the name.

type dohRig struct {
	mu      sync.Mutex
	target  *httptest.Server // the public enrollment (Funnel), a certificate for example.com
	doh     *httptest.Server // a DNS-over-HTTPS JSON API, the same certificate
	dohReqs []string         // "path?query accept"
	sni     []string
	hosts   []string
	dials   []string
	answer  string // the DoH JSON answer
	system  []string
	sysErr  error
	logs    *logCapture
}

func newDohRig(t *testing.T) *dohRig {
	r := &dohRig{logs: &logCapture{}, system: []string{"100.71.0.10"},
		answer: `{"Status":0,"Answer":[{"name":"example.com.","type":5,"TTL":300,"data":"funnel.example.net."},` +
			`{"name":"funnel.example.net.","type":1,"TTL":300,"data":"100.71.0.10"},{"name":"funnel.example.net.","type":1,"TTL":300,"data":"127.0.0.1"}]}`}
	tm := http.NewServeMux()
	tm.HandleFunc(PublicEnrollPath, func(w http.ResponseWriter, q *http.Request) {
		body, _ := io.ReadAll(q.Body)
		r.mu.Lock()
		r.hosts = append(r.hosts, q.Host)
		r.mu.Unlock()
		if !strings.Contains(string(body), "K7Q2-M9XD-4H") {
			w.WriteHeader(403)
			return
		}
		_, _ = w.Write([]byte(`{"deviceId":"dev-ar","token":"` + testToken + `","serverName":"SegAP management","tailscale":{"authKey":"` + testKey +
			`","expiresAt":"2099-01-01T00:00:00Z","hostname":"ar300m","server":{"name":"example.com","ips":["127.0.0.1"]}}}`))
	})
	r.target = httptest.NewUnstartedServer(tm)
	r.target.TLS = &tls.Config{GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
		r.mu.Lock()
		r.sni = append(r.sni, h.ServerName)
		r.mu.Unlock()
		return nil, nil
	}}
	r.target.StartTLS()
	t.Cleanup(r.target.Close)
	r.doh = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		r.mu.Lock()
		r.dohReqs = append(r.dohReqs, q.URL.Path+"?"+q.URL.RawQuery+" "+q.Header.Get("Accept"))
		answer := r.answer
		r.mu.Unlock()
		w.Header().Set("Content-Type", "application/dns-json")
		_, _ = w.Write([]byte(answer))
	}))
	t.Cleanup(r.doh.Close)
	return r
}

// seen are the dials and DoH requests so far.
func (r *dohRig) seen() ([]string, []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string{}, r.dials...), append([]string{}, r.dohReqs...)
}

func port(s *httptest.Server) string {
	u, _ := url.Parse(s.URL)
	return u.Port()
}

// publicURL is the public enrollment address by name (example.com, as in the test certificate).
func (r *dohRig) publicURL() string {
	return "https://example.com:" + port(r.target) + PublicEnrollPath
}

// dialer: the system resolver answers r.system; only 127.0.0.1 can be reached.
func (r *dohRig) dialer(doh ...DoHServer) *Dialer {
	if doh == nil {
		doh = []DoHServer{{Name: "example.com", Addrs: []string{"127.0.0.1:" + port(r.doh)}, Path: "/resolve"}}
	}
	return &Dialer{Timeout: 5 * time.Second, TLS: &tls.Config{RootCAs: r.target.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs},
		DoH: doh,
		Lookup: func(context.Context, string) ([]string, error) {
			r.mu.Lock()
			defer r.mu.Unlock()
			return r.system, r.sysErr
		},
		NetDial: func(ctx context.Context, network, addr string) (net.Conn, error) {
			r.mu.Lock()
			r.dials = append(r.dials, addr)
			r.mu.Unlock()
			if !strings.HasPrefix(addr, "127.0.0.1:") {
				return nil, &net.OpError{Op: "dial", Net: network, Err: errors.New("connection timed out")}
			}
			var d net.Dialer
			return d.DialContext(ctx, network, addr)
		}}
}

func TestPublicEnrollResolvedOverDoHWhenTheDNSGivesATailnetAddress(t *testing.T) {
	r := newDohRig(t)
	code, body, err := r.dialer().PostJSONPublic(context.Background(), r.publicURL(), []byte(`{"code":"BAD"}`), r.logs.logf)
	if err != nil || code != 403 {
		t.Fatal(code, string(body), err)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.dohReqs) != 1 || r.dohReqs[0] != "/resolve?name=example.com&type=A application/dns-json" {
		t.Fatalf("DoH requests %v", r.dohReqs)
	}
	for _, d := range r.dials {
		if strings.HasPrefix(d, "100.") {
			t.Fatalf("dialled the tailnet address: %v", r.dials)
		}
	}
	if len(r.sni) == 0 || r.sni[len(r.sni)-1] != "example.com" || len(r.hosts) != 1 || r.hosts[0] != "example.com:"+port(r.target) {
		t.Fatalf("SNI %v, Host %v", r.sni, r.hosts)
	}
	logs := r.logs.text()
	if !strings.Contains(logs, "only tailnet addresses (100.71.0.10): asking DNS over HTTPS") ||
		!strings.Contains(logs, "127.0.0.1, from DNS over HTTPS (example.com; connected in") {
		t.Fatalf("logs:\n%s", logs)
	}
}

func TestPublicEnrollTriesTheSecondDoHServerAndTheSystemsPublicAddressFirst(t *testing.T) {
	// The first DoH server can't be reached: the second answers.
	r := newDohRig(t)
	d := r.dialer(DoHServer{Name: "dns.google", Addrs: []string{"8.8.8.8:443", "8.8.4.4:443"}, Path: "/resolve"},
		DoHServer{Name: "example.com", Addrs: []string{"127.0.0.1:" + port(r.doh)}, Path: "/dns-query"})
	if code, _, err := d.PostJSONPublic(context.Background(), r.publicURL(), []byte(`{"code":"BAD"}`), r.logs.logf); err != nil || code != 403 {
		t.Fatal(code, err)
	}
	if dials, reqs := r.seen(); strings.Join(dials[:2], ",") != "8.8.8.8:443,8.8.4.4:443" || len(reqs) != 1 || !strings.HasPrefix(reqs[0], "/dns-query?") {
		t.Fatalf("%v %v", dials, reqs)
	}
	// Each provider's failure is logged, with why and how long it took.
	if logs := r.logs.text(); !strings.Contains(logs, "DNS over HTTPS dns.google (8.8.8.8:443) failed (") ||
		!strings.Contains(logs, "connect: dial tcp: connection timed out") || !strings.Contains(logs, "DNS over HTTPS dns.google (8.8.4.4:443) failed") {
		t.Fatalf("logs:\n%s", logs)
	}
	// The router's DNS gives a public address that answers: used, no DoH.
	r2 := newDohRig(t)
	r2.mu.Lock()
	r2.system = []string{"127.0.0.1"}
	r2.mu.Unlock()
	if code, _, err := r2.dialer().PostJSONPublic(context.Background(), r2.publicURL(), []byte(`{}`), r2.logs.logf); err != nil || code != 403 {
		t.Fatal(code, err)
	}
	if _, reqs := r2.seen(); len(reqs) != 0 || !strings.Contains(r2.logs.text(), "127.0.0.1, from the router's DNS") {
		t.Fatalf("%v\n%s", reqs, r2.logs.text())
	}
	// A public address that can't be reached, or no answer at all: DoH.
	for _, c := range []struct {
		system []string
		err    error
		why    string
	}{
		{[]string{"192.0.2.7"}, nil, "can't be reached (192.0.2.7"},
		{nil, &net.DNSError{Err: "no such host", IsNotFound: true}, "the router's DNS doesn't resolve it"},
	} {
		r3 := newDohRig(t)
		r3.mu.Lock()
		r3.system, r3.sysErr = c.system, c.err
		r3.mu.Unlock()
		if code, _, err := r3.dialer().PostJSONPublic(context.Background(), r3.publicURL(), []byte(`{}`), r3.logs.logf); err != nil || code != 403 {
			t.Fatal(code, err)
		}
		if _, reqs := r3.seen(); len(reqs) != 1 || !strings.Contains(r3.logs.text(), c.why) {
			t.Fatalf("%v\n%s", reqs, r3.logs.text())
		}
	}
}

func TestPublicEnrollDoHFailures(t *testing.T) {
	// Every DoH server down: both named.
	r := newDohRig(t)
	d := r.dialer(DoHServer{Name: "dns.google", Addrs: []string{"8.8.8.8:443"}, Path: "/resolve"},
		DoHServer{Name: "cloudflare-dns.com", Addrs: []string{"1.1.1.1:443"}, Path: "/dns-query"})
	_, _, err := d.PostJSONPublic(context.Background(), r.publicURL(), []byte(`{}`), r.logs.logf)
	if err == nil || !strings.Contains(err.Error(), "dns.google (8.8.8.8:443)") || !strings.Contains(err.Error(), "cloudflare-dns.com (1.1.1.1:443)") ||
		!strings.Contains(err.Error(), "only tailnet addresses") {
		t.Fatal(err)
	}
	// NXDOMAIN, or only tailnet addresses over DoH too.
	for answer, want := range map[string]string{
		`{"Status":3}`: "DNS status 3",
		`{"Status":0,"Answer":[{"type":1,"data":"100.71.0.10"}]}`: "no public address",
		`not json`: "not a DNS JSON answer",
	} {
		r2 := newDohRig(t)
		r2.mu.Lock()
		r2.answer = answer
		r2.mu.Unlock()
		if _, _, err := r2.dialer().PostJSONPublic(context.Background(), r2.publicURL(), []byte(`{}`), r2.logs.logf); err == nil ||
			!strings.Contains(err.Error(), want) {
			t.Fatalf("%s: %v", answer, err)
		}
	}
}

func TestEnrollThroughFunnelWhenTheDNSGivesTheTailnetAddress(t *testing.T) {
	r := newDohRig(t)
	node := &fakeNode{}
	a, _ := newAgent(newFakeHost(), r.logs, r.dialer())
	a.Node = node
	res, err := a.Enroll(EnrollParams{ServerURL: "https://example.com:" + port(r.target), Code: "K7Q2-M9XD-4H", PublicURL: r.publicURL()})
	if err != nil || res.Via != "public" || !res.RouterNode || len(node.starts) != 1 {
		t.Fatal(res, err)
	}
	logs := r.logs.text()
	if !strings.Contains(logs, "from DNS over HTTPS (example.com;") || strings.Contains(logs, "K7Q2") || strings.Contains(logs, "tskey-") {
		t.Fatalf("logs:\n%s", logs)
	}
}

func TestAStuckDoHServerCostsOneAttemptAndTheNextOneAnswers(t *testing.T) {
	// It takes the TCP connection and never says anything (no TLS answer).
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	var held []net.Conn
	var hmu sync.Mutex
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			hmu.Lock()
			held = append(held, c)
			hmu.Unlock()
		}
	}()
	defer func() {
		hmu.Lock()
		for _, c := range held {
			c.Close()
		}
		hmu.Unlock()
	}()
	old := dohTimeout
	dohTimeout = 300 * time.Millisecond
	defer func() { dohTimeout = old }()
	r := newDohRig(t)
	d := r.dialer(DoHServer{Name: "example.com", Addrs: []string{ln.Addr().String()}, Path: "/resolve"},
		DoHServer{Name: "example.com", Addrs: []string{"127.0.0.1:" + port(r.doh)}, Path: "/dns-query"})
	start := time.Now()
	if code, _, err := d.PostJSONPublic(context.Background(), r.publicURL(), []byte(`{}`), r.logs.logf); err != nil || code != 403 {
		t.Fatal(code, err)
	}
	if took := time.Since(start); took > 3*time.Second {
		t.Fatalf("took %s", took)
	}
	if logs := r.logs.text(); !strings.Contains(logs, "failed (") || !strings.Contains(logs, "TLS: ") {
		t.Fatalf("logs:\n%s", logs)
	}
}
