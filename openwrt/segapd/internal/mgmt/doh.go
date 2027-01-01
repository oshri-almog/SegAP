package mgmt

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// The public enrollment address (Tailscale Funnel) as seen from a router without Tailscale: its name must resolve
// to Funnel's public addresses, but a resolver on the way that knows the tailnet (an upstream router's MagicDNS
// intercepting port 53) answers with the server's tailnet address, which this router can't reach. Then the name is
// resolved over DNS over HTTPS (Google's and Cloudflare's JSON APIs, reached at fixed addresses, their certificates
// checked), and the enrollment goes to a public address with TLS's server name and Host still the server's name.
//
// These connections offer only the classic key exchanges (X25519, P-256), as curl does: Go's default hybrid
// post-quantum key share makes the ClientHello about 1.5 KB (two TCP segments, a full-size first one), which a path
// with a smaller MTU or a middlebox may drop, and its key generation is slow on a small MIPS router.

// DoHServer is a DNS-over-HTTPS JSON API reached at fixed addresses.
type DoHServer struct {
	Name  string   // TLS server name and Host
	Addrs []string // host:port
	Path  string
}

// DefaultDoH are Google's and Cloudflare's.
var DefaultDoH = []DoHServer{
	{Name: "dns.google", Addrs: []string{"8.8.8.8:443", "8.8.4.4:443"}, Path: "/resolve"},
	{Name: "cloudflare-dns.com", Addrs: []string{"1.1.1.1:443", "1.0.0.1:443"}, Path: "/dns-query"},
}

// Time limits of the public enrollment's connection.
const (
	publicTimeout = 30 * time.Second
	publicDial    = 8 * time.Second
	postReserve   = 10 * time.Second // left for the connection to the public address and the enrollment itself
)

// dohTimeout is one DoH attempt, everything included (a variable for the tests).
var dohTimeout = 5 * time.Second

var classicCurves = []tls.CurveID{tls.X25519, tls.CurveP256}

// dialAt is TCP to addr (and TLS for name, classic key exchanges), within limit.
func (d *Dialer) dialAt(ctx context.Context, addr, name string, useTLS bool, limit time.Duration) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	dial := d.NetDial
	if dial == nil {
		nd := &net.Dialer{Timeout: limit}
		dial = nd.DialContext
	}
	c, err := dial(ctx, "tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("connect: %w", err)
	}
	if !useTLS {
		return c, nil
	}
	tc, err := d.tlsWith(ctx, c, name, classicCurves)
	if err != nil {
		return nil, fmt.Errorf("TLS: %w", err)
	}
	return tc, nil
}

// ResolveDoH is host's IPv4 addresses (tailnet addresses left out) from the first DNS-over-HTTPS server that
// answers, and its name. Each attempt is logged with its time (and why it failed).
func (d *Dialer) ResolveDoH(ctx context.Context, host string, logf func(string, ...any)) ([]string, string, error) {
	servers := d.DoH
	if servers == nil {
		servers = DefaultDoH
	}
	var errs []string
	for _, s := range servers {
		for _, a := range s.Addrs {
			if ctx.Err() != nil {
				errs = append(errs, "no time left")
				return nil, "", errors.New("DNS over HTTPS: " + strings.Join(errs, "; "))
			}
			ips, took, err := d.dohQuery(ctx, s, a, host)
			switch {
			case err == nil && len(ips) > 0:
				logf("mgmt: DNS over HTTPS %s (%s): %s (%s)", s.Name, a, strings.Join(ips, ", "), took)
				return ips, s.Name, nil
			case err == nil:
				err = errors.New("no public address")
			}
			logf("mgmt: DNS over HTTPS %s (%s) failed (%s): %v", s.Name, a, took, err)
			errs = append(errs, s.Name+" ("+a+"): "+clip(err.Error(), 120))
			if !strings.HasPrefix(err.Error(), "connect:") && !strings.HasPrefix(err.Error(), "TLS:") {
				break // the server answered: its other address would answer the same
			}
		}
	}
	return nil, "", errors.New("DNS over HTTPS: " + strings.Join(errs, "; "))
}

// dohQuery asks s at addr for host's A records; dohTimeout covers the whole attempt. took says how long each step
// took (for the log: a slow TLS handshake on a small router shows there).
func (d *Dialer) dohQuery(ctx context.Context, s DoHServer, addr, host string) (ips []string, took string, err error) {
	ctx, cancel := context.WithTimeout(ctx, dohTimeout)
	defer cancel()
	start, last := time.Now(), time.Now()
	var steps []string
	step := func(what string) {
		now := time.Now()
		steps = append(steps, what+" "+now.Sub(last).Round(time.Millisecond).String())
		last = now
	}
	defer func() {
		took = time.Since(start).Round(time.Millisecond).String() + ": " + strings.Join(steps, ", ")
	}()
	dial := d.NetDial
	if dial == nil {
		nd := &net.Dialer{Timeout: dohTimeout}
		dial = nd.DialContext
	}
	raw, err := dial(ctx, "tcp", addr)
	step("TCP")
	if err != nil {
		return nil, "", fmt.Errorf("connect: %w", err)
	}
	c, err := d.tlsWith(ctx, raw, s.Name, classicCurves)
	step("TLS")
	if err != nil {
		return nil, "", fmt.Errorf("TLS: %w", err)
	}
	defer c.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = c.SetDeadline(dl)
	}
	req := "GET " + s.Path + "?name=" + url.QueryEscape(host) + "&type=A HTTP/1.1\r\nHost: " + s.Name +
		"\r\nAccept: application/dns-json\r\nUser-Agent: segapd\r\nConnection: close\r\n\r\n"
	if _, err := io.WriteString(c, req); err != nil {
		return nil, "", fmt.Errorf("request: %w", err)
	}
	r := bufio.NewReader(c)
	h, err := usb.ReadHead(r)
	if err != nil {
		step("answer")
		return nil, "", fmt.Errorf("answer: %w", err)
	}
	body, err := usb.ReadBody(r, h, MaxAnswer)
	step("answer")
	if err != nil {
		return nil, "", fmt.Errorf("answer body: %w", err)
	}
	if h.Code != 200 {
		return nil, "", fmt.Errorf("HTTP %d", h.Code)
	}
	var o struct {
		Status int `json:"Status"`
		Answer []struct {
			Type int    `json:"type"`
			Data string `json:"data"`
		} `json:"Answer"`
	}
	if err := json.Unmarshal(body, &o); err != nil {
		return nil, "", fmt.Errorf("not a DNS JSON answer: %v", err)
	}
	if o.Status != 0 {
		return nil, "", fmt.Errorf("DNS status %d", o.Status)
	}
	for _, a := range o.Answer {
		if ip := net.ParseIP(strings.TrimSpace(a.Data)); a.Type == 1 && ip.To4() != nil && !TailnetAddr(a.Data) {
			ips = append(ips, ip.String())
		}
	}
	return ips, "", nil
}

// PostJSONPublic is PostJSON to the server's public enrollment address: to the address the router's DNS gives
// unless it gives only tailnet addresses, nothing, or addresses that can't be reached; then to one from DNS over
// HTTPS. logf says which (never the request).
func (d *Dialer) PostJSONPublic(ctx context.Context, rawURL string, body []byte, logf func(string, ...any)) (int, []byte, error) {
	t, err := ParseTarget(rawURL)
	if err != nil {
		return 0, nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, publicTimeout)
	defer cancel()
	c, err := d.connectPublic(ctx, t, logf)
	if err != nil {
		return 0, nil, err
	}
	return d.post(ctx, c, t, body)
}

// within is the dial limit for one address: publicDial, or less when the deadline comes sooner.
func within(ctx context.Context, limit time.Duration) time.Duration {
	if dl, ok := ctx.Deadline(); ok && time.Until(dl) < limit {
		return time.Until(dl)
	}
	return limit
}

func (d *Dialer) connectPublic(ctx context.Context, t Target, logf func(string, ...any)) (net.Conn, error) {
	if net.ParseIP(t.Host) != nil {
		return d.dialAt(ctx, t.Addr, t.Host, t.TLS, within(ctx, publicDial))
	}
	_, port, _ := net.SplitHostPort(t.Addr)
	lookup := d.Lookup
	if lookup == nil {
		lookup = net.DefaultResolver.LookupHost
	}
	lctx, lcancel := context.WithTimeout(ctx, dohTimeout)
	found, lerr := lookup(lctx, t.Host)
	lcancel()
	why := "the " + config.DeviceWord + "'s DNS doesn't resolve it"
	var dialErr error
	if lerr == nil {
		why = "the " + config.DeviceWord + "'s DNS gives only tailnet addresses (" + strings.Join(found, ", ") + ")"
		for _, a := range found {
			if net.ParseIP(a) == nil || TailnetAddr(a) {
				continue
			}
			c, err := d.dialAt(ctx, net.JoinHostPort(a, port), t.Host, t.TLS, within(ctx, publicDial))
			if err == nil {
				logf("mgmt: public enrollment address %s: %s, from the router's DNS", t.Host, a)
				return c, nil
			}
			why, dialErr = "its address from the "+config.DeviceWord+"'s DNS can't be reached ("+a+": "+clip(err.Error(), 120)+")", err
		}
	}
	logf("mgmt: public enrollment address %s: %s: asking DNS over HTTPS", t.Host, why)
	// DNS over HTTPS gets the time but what the connection and the enrollment need.
	dctx := ctx
	if dl, ok := ctx.Deadline(); ok && time.Until(dl) > postReserve+dohTimeout {
		var dcancel context.CancelFunc
		dctx, dcancel = context.WithDeadline(ctx, dl.Add(-postReserve))
		defer dcancel()
	}
	ips, via, err := d.ResolveDoH(dctx, t.Host, logf)
	if err != nil {
		if dialErr != nil {
			return nil, fmt.Errorf("%v; %v", dialErr, err)
		}
		return nil, fmt.Errorf("%s; %v", why, err)
	}
	for _, ip := range ips {
		start := time.Now()
		c, derr := d.dialAt(ctx, net.JoinHostPort(ip, port), t.Host, t.TLS, within(ctx, publicDial))
		took := time.Since(start).Round(time.Millisecond)
		if derr == nil {
			logf("mgmt: public enrollment address %s: %s, from DNS over HTTPS (%s; connected in %s)", t.Host, ip, via, took)
			return c, nil
		}
		logf("mgmt: public enrollment address %s: %s (from DNS over HTTPS) can't be reached after %s: %v", t.Host, ip, took, derr)
		err = derr
	}
	return nil, err
}
