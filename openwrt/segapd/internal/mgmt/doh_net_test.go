package mgmt

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"net"
	"testing"
	"time"
)

// The real DNS-over-HTTPS providers (Google at 8.8.8.8, Cloudflare at 1.1.1.1), each on its own, resolving a real
// public name with SegAP's own HTTPS client. Skipped with -short and when they can't be reached (offline).
func TestRealDoHProviders(t *testing.T) {
	if testing.Short() {
		t.Skip("-short: no network")
	}
	if c, err := net.DialTimeout("tcp", "8.8.8.8:443", 3*time.Second); err != nil {
		t.Skipf("offline (%v)", err)
	} else {
		c.Close()
	}
	roots, err := x509.SystemCertPool()
	if err != nil || roots == nil {
		t.Skipf("no CA certificates here: %v", err)
	}
	logs := &logCapture{}
	for _, s := range DefaultDoH {
		for _, a := range s.Addrs {
			d := &Dialer{TLS: &tls.Config{RootCAs: roots}, DoH: []DoHServer{{Name: s.Name, Addrs: []string{a}, Path: s.Path}}}
			start := time.Now()
			ips, via, err := d.ResolveDoH(context.Background(), "example.com", logs.logf)
			if err != nil || len(ips) == 0 || via != s.Name {
				t.Errorf("%s (%s): %v %v", s.Name, a, ips, err)
				continue
			}
			t.Logf("%s (%s): example.com = %v in %s", s.Name, a, ips, time.Since(start).Round(time.Millisecond))
		}
	}
	t.Logf("log:\n%s", logs.text())
}
