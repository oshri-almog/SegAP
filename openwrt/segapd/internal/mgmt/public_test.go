package mgmt

import (
	"context"
	"crypto/tls"
	"encoding/json"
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

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
)

// P5b: a router without Tailscale enrolls through the server's public address (Tailscale Funnel), gets a one-off
// key for SegAP's router node, and connects over the tailnet by the server's tailnet IPs with SNI = its name.

// fakeNode is the router node as the agent sees it.
type fakeNode struct {
	mu       sync.Mutex
	why      string
	own      bool
	ready    bool
	wanted   bool
	starts   []string // "key|hostname"
	resumed  []string // "key|hostname" (RouterResume at boot)
	until    time.Time
	removed  int
	removing int // RouterRemoving answers true this many times
}

func (n *fakeNode) RouterPossible() (string, bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.why, n.own
}

func (n *fakeNode) RouterStart(key, hostname string, until time.Time) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.starts, n.until, n.wanted = append(n.starts, key+"|"+hostname), until, true
}

func (n *fakeNode) RouterResume(key, hostname string, until time.Time) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.resumed = append(n.resumed, key+"|"+hostname)
	n.wanted = true
}

func (n *fakeNode) RouterWant(on bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.wanted = on
}

func (n *fakeNode) RouterReady() (bool, string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.ready {
		return true, ""
	}
	return false, "the router's Tailscale is NeedsLogin"
}

func (n *fakeNode) RouterRemove() bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.removed++
	n.wanted = false
	return true
}

func (n *fakeNode) RouterRemoving() bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.removing > 0 {
		n.removing--
		return true
	}
	return false
}

func (n *fakeNode) RouterStatus() *ts.RouterNodeStatus {
	n.mu.Lock()
	defer n.mu.Unlock()
	if !n.wanted {
		return nil
	}
	return &ts.RouterNodeStatus{State: "Running", IP: "100.70.1.2", StartedBy: "segap"}
}

func (n *fakeNode) setReady(on bool) {
	n.mu.Lock()
	n.ready = on
	n.mu.Unlock()
}

// publicServer is the server's public enrollment (Funnel) and its tailnet side (TLS, a certificate for
// example.com, reached at 127.0.0.1 only).
type publicServer struct {
	pub     *httptest.Server
	tailnet *httptest.Server
	mu      sync.Mutex
	bodies  []string
	sni     []string
	hosts   []string
	conns   chan *Conn
	answer  string
}

func newPublicServer(t *testing.T) *publicServer {
	ps := &publicServer{conns: make(chan *Conn, 4)}
	pm := http.NewServeMux()
	pm.HandleFunc(PublicEnrollPath, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		ps.mu.Lock()
		ps.bodies = append(ps.bodies, string(body))
		answer := ps.answer
		ps.mu.Unlock()
		if !strings.Contains(string(body), "K7Q2-M9XD-4H") {
			w.WriteHeader(403)
			return
		}
		_, _ = w.Write([]byte(answer))
	})
	ps.pub = httptest.NewServer(pm)
	t.Cleanup(ps.pub.Close)
	tm := http.NewServeMux()
	// Over the tailnet only (by name, example.com doesn't resolve: reached by its tailnet IP).
	tm.HandleFunc("/agent/v1/enroll", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"deviceId":"dev-ar2","token":"` + testToken + `","serverName":"SegAP management"}`))
	})
	tm.HandleFunc("/agent/v1/ws", func(w http.ResponseWriter, r *http.Request) {
		ps.mu.Lock()
		ps.hosts = append(ps.hosts, r.Host)
		ps.mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer "+testToken {
			w.WriteHeader(401)
			return
		}
		if c := upgrade(w, r); c != nil {
			ps.conns <- c
		}
	})
	ps.tailnet = httptest.NewUnstartedServer(tm)
	ps.tailnet.TLS = &tls.Config{GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
		ps.mu.Lock()
		ps.sni = append(ps.sni, h.ServerName)
		ps.mu.Unlock()
		return nil, nil
	}}
	ps.tailnet.StartTLS()
	t.Cleanup(ps.tailnet.Close)
	ps.answer = `{"deviceId":"dev-ar","token":"` + testToken + `","serverName":"SegAP management","tailscale":{"authKey":"` + testKey +
		`","tags":["tag:segap-node"],"expiresAt":"2099-01-01T00:00:00Z","hostname":"ar300m",` +
		`"server":{"name":"example.com","ips":["127.0.0.1","fd7a:115c:a1e0::9"]}}}`
	return ps
}

// tailnetURL is the server's tailnet address: its name (example.com, as in the test certificate) and its port.
func (ps *publicServer) tailnetURL() string {
	u, _ := url.Parse(ps.tailnet.URL)
	return "https://example.com:" + u.Port()
}

// dialer reaches only 127.0.0.1 (the name example.com doesn't resolve; nothing else answers).
func (ps *publicServer) dialer(lookups *[]string) *Dialer {
	roots := ps.tailnet.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs
	var mu sync.Mutex
	return &Dialer{Timeout: 5 * time.Second, TLS: &tls.Config{RootCAs: roots},
		Lookup: func(ctx context.Context, host string) ([]string, error) {
			mu.Lock()
			*lookups = append(*lookups, host)
			mu.Unlock()
			return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
		},
		NetDial: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if !strings.HasPrefix(addr, "127.0.0.1:") {
				return nil, &net.DNSError{Err: "no such host", Name: addr, IsNotFound: true}
			}
			var d net.Dialer
			return d.DialContext(ctx, network, addr)
		}}
}

func TestEnrollThroughThePublicAddressThenConnectByTailnetIP(t *testing.T) {
	ps := newPublicServer(t)
	var lookups []string
	logs := &logCapture{}
	node := &fakeNode{}
	a, f := newAgent(newFakeHost(), logs, ps.dialer(&lookups))
	a.Node = node
	res, err := a.Enroll(EnrollParams{ServerURL: ps.tailnetURL(), Code: "K7Q2-M9XD-4H", PublicURL: ps.pub.URL + PublicEnrollPath})
	if err != nil {
		t.Fatal(err)
	}
	if res.Via != "public" || !res.RouterNode || res.DeviceID != "dev-ar" || res.ServerURL != ps.tailnetURL() || res.Message != "" {
		t.Fatalf("%+v", res)
	}
	// The request: the router's device, needsTailnet.
	var body struct {
		Code         string         `json:"code"`
		NeedsTailnet bool           `json:"needsTailnet"`
		Device       map[string]any `json:"device"`
	}
	if len(ps.bodies) != 1 || json.Unmarshal([]byte(ps.bodies[0]), &body) != nil || !body.NeedsTailnet || body.Device["platform"] != "openwrt" {
		t.Fatalf("%v", ps.bodies)
	}
	// The router node got the key and the suggested name. The key is never logged; mgmt.json (root only, with the
	// token) keeps it with the name only until the router node has reached the server, so a restart before its
	// first login still signs it in.
	if len(node.starts) != 1 || node.starts[0] != testKey+"|ar300m" || node.until.IsZero() || node.until.After(time.Now().Add(time.Hour+time.Minute)) {
		t.Fatalf("%v %v", node.starts, node.until)
	}
	saved := string(f.Files["/etc/segap/mgmt.json"])
	if ks := (&Store{Sys: f, File: "/etc/segap/mgmt.json"}).Load(); strings.Contains(logs.text(), "tskey-") || ks == nil || ks.RouterKey != testKey || ks.RouterHostname != "ar300m" || ks.RouterKeyUntil.IsZero() {
		t.Fatalf("the key was logged, or not kept until the first login:\n%s\n%s", saved, logs.text())
	}
	// A restart before that: the router node resumes with the key and its name, and isn't signed out.
	{
		f2 := system.NewFake()
		f2.Files["/etc/segap/mgmt.json"] = []byte(saved)
		n0 := &fakeNode{}
		a0 := &Agent{Host: newFakeHost(), Sys: f2, Paths: a.Paths, Node: n0}
		a0.Init()
		if len(n0.resumed) != 1 || n0.resumed[0] != testKey+"|ar300m" || len(n0.starts) != 0 || !n0.wanted {
			t.Fatalf("resumed %v, started %v", n0.resumed, n0.starts)
		}
	}
	s := (&Store{Sys: f, File: "/etc/segap/mgmt.json"}).Load()
	if s == nil || !s.RouterNode || strings.Join(s.ServerIPs, ",") != "127.0.0.1,fd7a:115c:a1e0::9" {
		t.Fatalf("%+v", s)
	}
	if st := a.Status(); st.RouterNode == nil || st.RouterNode.IP != "100.70.1.2" {
		t.Fatalf("%+v", st)
	}
	// The connection waits for the router node, then goes to the tailnet IP with SNI and Host = the name.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.Run(ctx)
	waitFor(t, "waiting", func() bool { return strings.Contains(a.Status().Message, "Waiting for the router's Tailscale") })
	node.setReady(true)
	var c *Conn
	select {
	case c = <-ps.conns:
	case <-time.After(10 * time.Second):
		t.Fatalf("not connected: %+v", a.Status())
	}
	c.ReadTimeout = 10 * time.Second
	read(t, c, "hello", nil)
	// The server's welcome: the router node has reached it, the key goes from mgmt.json (the name stays).
	_ = c.WriteText([]byte(`{"t":"welcome","deviceId":"dev-ar","name":"ar300m","telemetry":{"intervalS":3600,"watchIntervalS":5}}`))
	waitFor(t, "the key forgotten", func() bool {
		s := (&Store{Sys: f, File: "/etc/segap/mgmt.json"}).Load()
		return s != nil && s.RouterKey == "" && s.RouterHostname == "ar300m"
	})
	if saved2 := string(f.Files["/etc/segap/mgmt.json"]); strings.Contains(saved2, "tskey-") {
		t.Fatalf("the key is still kept:\n%s", saved2)
	}
	ps.mu.Lock()
	sni, hosts := ps.sni, ps.hosts
	ps.mu.Unlock()
	u, _ := url.Parse(ps.tailnet.URL)
	if len(sni) == 0 || sni[len(sni)-1] != "example.com" || len(hosts) == 0 || hosts[len(hosts)-1] != "example.com:"+u.Port() {
		t.Fatalf("SNI %v, Host %v", sni, hosts)
	}
	if len(lookups) == 0 || lookups[len(lookups)-1] != "example.com" {
		t.Fatalf("lookups %v", lookups)
	}
	// Enrolling again (a new code) reaches the server over the router node by its tailnet IP: nothing changes.
	res, err = a.Enroll(EnrollParams{ServerURL: ps.tailnetURL(), Code: "K7Q2-M9XD-4H", PublicURL: ps.pub.URL})
	if err != nil || res.Via != "tailnet" || !res.RouterNode || res.DeviceID != "dev-ar2" || len(node.starts) != 1 || len(ps.bodies) != 1 {
		t.Fatal(res, err, node.starts, len(ps.bodies))
	}
	if s := (&Store{Sys: f, File: "/etc/segap/mgmt.json"}).Load(); s == nil || !s.RouterNode || len(s.ServerIPs) != 2 {
		t.Fatalf("%+v", s)
	}
	// Removing the enrollment removes the router node.
	cancel()
	node.removing = 2
	if err := a.Remove(); err != nil || node.removed != 1 || node.removing != 0 {
		t.Fatal(err, node.removed, node.removing)
	}
	// After a restart, an enrollment with the router node wants it at once.
	f.Files["/etc/segap/mgmt.json"] = []byte(saved)
	node2 := &fakeNode{}
	a2 := &Agent{Host: newFakeHost(), Sys: f, Paths: a.Paths, Node: node2}
	a2.Init()
	if !node2.wanted || len(node2.resumed) != 1 || node2.resumed[0] != testKey+"|ar300m" || len(node2.starts) != 0 {
		t.Fatalf("the router node is not resumed at boot: %v %v", node2.resumed, node2.starts)
	}
}

func TestEnrollThroughALinkWithThePublicAddress(t *testing.T) {
	ps := newPublicServer(t)
	var lookups []string
	node := &fakeNode{}
	a, _ := newAgent(newFakeHost(), &logCapture{}, ps.dialer(&lookups))
	a.Node = node
	link := "segap://mgmt/enroll?u=" + url.QueryEscape(ps.tailnetURL()) + "&c=K7Q2-M9XD-4H&p=" + url.QueryEscape(ps.pub.URL+PublicEnrollPath)
	res, err := a.Enroll(EnrollParams{Link: link})
	if err != nil || res.Via != "public" || len(node.starts) != 1 {
		t.Fatal(res, err, node.starts)
	}
	// The public address alone (no tailnet address): the server's answer names it.
	ps2 := newPublicServer(t)
	ps2.answer = strings.Replace(ps2.answer, `"name":"example.com"`, `"name":"segap-mgmt.tail1234.ts.net"`, 1)
	a2, _ := newAgent(newFakeHost(), &logCapture{}, ps2.dialer(&lookups))
	a2.Node = &fakeNode{}
	res, err = a2.Enroll(EnrollParams{PublicURL: ps2.pub.URL, Code: "K7Q2-M9XD-4H"})
	if err != nil || res.ServerURL != "https://segap-mgmt.tail1234.ts.net" {
		t.Fatal(res, err)
	}
}

func TestEnrollOverTheTailnetChangesNothing(t *testing.T) {
	// The router reaches the server's own address (its own Tailscale): no public enrollment, no key, no router node.
	fs := newFakeServer(t, false)
	ps := newPublicServer(t)
	node := &fakeNode{}
	a, _ := newAgent(newFakeHost(), &logCapture{}, &Dialer{Timeout: 5 * time.Second})
	a.Node = node
	res, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "K7Q2-M9XD-4H", PublicURL: ps.pub.URL})
	if err != nil || res.Via != "tailnet" || res.RouterNode || len(node.starts) != 0 || len(ps.bodies) != 0 {
		t.Fatal(res, err, node.starts, ps.bodies)
	}
	if strings.Contains(fs.enrolls[0], "needsTailnet") {
		t.Fatal(fs.enrolls[0])
	}
	// A refused code over the tailnet is the answer: the public address isn't tried.
	if _, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "WRONG-CODE", PublicURL: ps.pub.URL}); err == nil ||
		!strings.Contains(err.Error(), "doesn't accept") || len(ps.bodies) != 0 {
		t.Fatal(err)
	}
}

func TestPublicEnrollmentWithTheRoutersOwnTailscaleOrWithoutStorage(t *testing.T) {
	ps := newPublicServer(t)
	var lookups []string
	// The router runs its own Tailscale: enrolled without a key; it must be signed in to the server's tailnet.
	node := &fakeNode{why: "the router's own Tailscale runs (tailscaled, pid 412)", own: true}
	a, _ := newAgent(newFakeHost(), &logCapture{}, ps.dialer(&lookups))
	a.Node = node
	res, err := a.Enroll(EnrollParams{ServerURL: ps.tailnetURL(), Code: "K7Q2-M9XD-4H", PublicURL: ps.pub.URL})
	if err != nil || res.RouterNode || len(node.starts) != 0 || !strings.Contains(res.Message, "own Tailscale") ||
		strings.Contains(ps.bodies[0], "needsTailnet") {
		t.Fatal(res, err, ps.bodies)
	}
	// No SegAP storage: refused before the server is asked (the code stays usable).
	node2 := &fakeNode{why: "the router's Tailscale needs SegAP storage"}
	a2, _ := newAgent(newFakeHost(), &logCapture{}, ps.dialer(&lookups))
	a2.Node = node2
	if _, err := a2.Enroll(EnrollParams{ServerURL: ps.tailnetURL(), Code: "K7Q2-M9XD-4H", PublicURL: ps.pub.URL}); err == nil ||
		!strings.Contains(err.Error(), "SegAP storage") || len(ps.bodies) != 1 {
		t.Fatal(err, ps.bodies)
	}
	// The server can't mint a key: enrolled, the router node waits for a login with its link.
	ps.answer = `{"deviceId":"dev-ar","token":"` + testToken + `","tailscale":null,"tailscaleReason":"the server has no Tailscale API key"}`
	node3 := &fakeNode{}
	a3, _ := newAgent(newFakeHost(), &logCapture{}, ps.dialer(&lookups))
	a3.Node = node3
	res, err = a3.Enroll(EnrollParams{ServerURL: ps.tailnetURL(), Code: "K7Q2-M9XD-4H", PublicURL: ps.pub.URL})
	if err != nil || !res.RouterNode || len(node3.starts) != 1 || node3.starts[0] != "|GL-MT1300" ||
		!strings.Contains(res.Message, "no Tailscale API key") || !strings.Contains(res.Message, "login link") {
		t.Fatal(res, err, node3.starts)
	}
	// The public address can't be reached either.
	a4, _ := newAgent(newFakeHost(), &logCapture{}, ps.dialer(&lookups))
	a4.Node = &fakeNode{}
	if _, err := a4.Enroll(EnrollParams{ServerURL: ps.tailnetURL(), Code: "K7Q2-M9XD-4H", PublicURL: "https://funnel.example.net:8443"}); err == nil ||
		!strings.Contains(err.Error(), "public enrollment address funnel.example.net") {
		t.Fatal(err)
	}
}

func TestDialByTheTailnetIPOnlyWhenTheNameGivesNone(t *testing.T) {
	d := &Dialer{}
	tgt, _ := ParseTarget("https://segap-mgmt.tail1234.ts.net/agent/v1/ws")
	ips := []string{"fd7a:115c:a1e0::9", "100.101.102.103"}
	for _, c := range []struct {
		found []string
		err   error
		want  string
	}{
		{nil, errors.New("no such host"), "100.101.102.103:443,[fd7a:115c:a1e0::9]:443"},
		{[]string{"203.0.113.7"}, nil, "100.101.102.103:443,[fd7a:115c:a1e0::9]:443"}, // the public DNS: Funnel's address
		{[]string{"100.101.102.103"}, nil, "segap-mgmt.tail1234.ts.net:443"},          // MagicDNS (the router's own Tailscale)
	} {
		d.Lookup = func(context.Context, string) ([]string, error) { return c.found, c.err }
		if got := strings.Join(d.addrs(context.Background(), tgt, ips), ","); got != c.want {
			t.Errorf("%v %v: %s", c.found, c.err, got)
		}
	}
	// Without known IPs, or to an address: as before.
	if got := d.addrs(context.Background(), tgt, nil); len(got) != 1 || got[0] != "segap-mgmt.tail1234.ts.net:443" {
		t.Fatal(got)
	}
	tgt, _ = ParseTarget("https://100.101.102.103:8443/x")
	if got := d.addrs(context.Background(), tgt, ips); len(got) != 1 || got[0] != "100.101.102.103:8443" {
		t.Fatal(got)
	}
}
