package ts

import (
	"encoding/json"
	"fmt"
	"net"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// LocalAPI reads a node's state from its tailscaled over the LocalAPI on its unix socket (what `tailscale status
// --json` and `tailscale debug prefs` read): no CLI run every 5 s, which on a MIPS router costs a second and
// 20 MB of RAM per call.
type LocalAPI interface {
	// Get is GET <path> on the socket; an answer other than 200 is an error.
	Get(sock, path string) ([]byte, error)
}

// LocalHTTP is the LocalAPI over SegAP's small HTTP client (usb.HTTP), dialling the unix socket.
type LocalHTTP struct{ Timeout time.Duration }

// localHost is the Host the LocalAPI wants (apitype.LocalAPIHost).
const localHost = "local-tailscaled.sock"

func (l LocalHTTP) Get(sock, path string) ([]byte, error) {
	read := l.Timeout
	if read == 0 {
		read = 5 * time.Second
	}
	h := &usb.HTTP{Port: 80, Connect: 2 * time.Second, Read: read,
		Dial: func(_, _ string, t time.Duration) (net.Conn, error) { return net.DialTimeout("unix", sock, t) }}
	code, body, err := h.Do("GET", localHost, path, nil, nil)
	if err != nil {
		return nil, err
	}
	if code != 200 {
		return nil, fmt.Errorf("LocalAPI %s: HTTP %d: %s", path, code, strings.TrimSpace(string(body)))
	}
	return body, nil
}

// Status is what segapd reads of `tailscale status --json` (ipnstate.Status).
type Status struct {
	Version        string           `json:"Version"`
	BackendState   string           `json:"BackendState"`
	AuthURL        string           `json:"AuthURL"`
	Self           *Peer            `json:"Self"`
	Peer           map[string]*Peer `json:"Peer"`
	ExitNodeStatus *ExitNodeStatus  `json:"ExitNodeStatus"`
	Health         []string         `json:"Health"`
}

// Peer is a node of the tailnet (or Self).
type Peer struct {
	ID             string   `json:"ID"`
	HostName       string   `json:"HostName"`
	DNSName        string   `json:"DNSName"`
	OS             string   `json:"OS"`
	TailscaleIPs   []string `json:"TailscaleIPs"`
	Online         bool     `json:"Online"`
	ExitNode       bool     `json:"ExitNode"`
	ExitNodeOption bool     `json:"ExitNodeOption"`
	PrimaryRoutes  []string `json:"PrimaryRoutes"`
}

// ExitNodeStatus is the exit node in use.
type ExitNodeStatus struct {
	ID           string   `json:"ID"`
	Online       bool     `json:"Online"`
	TailscaleIPs []string `json:"TailscaleIPs"`
}

// Prefs is what segapd reads of the node's preferences (ipn.Prefs).
type Prefs struct {
	Hostname               string   `json:"Hostname"`
	ExitNodeID             string   `json:"ExitNodeID"`
	ExitNodeIP             string   `json:"ExitNodeIP"`
	ExitNodeAllowLANAccess bool     `json:"ExitNodeAllowLANAccess"`
	AdvertiseRoutes        []string `json:"AdvertiseRoutes"`
	WantRunning            bool     `json:"WantRunning"`
	CorpDNS                bool     `json:"CorpDNS"` // --accept-dns
	LoggedOut              bool     `json:"LoggedOut"`
}

// ParseStatus reads a status answer.
func ParseStatus(data []byte) (*Status, error) {
	var s Status
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, fmt.Errorf("tailscale status: %w", err)
	}
	if s.BackendState == "" {
		return nil, fmt.Errorf("tailscale status: no BackendState")
	}
	return &s, nil
}

// ParsePrefs reads a prefs answer.
func ParsePrefs(data []byte) (*Prefs, error) {
	var p Prefs
	if err := json.Unmarshal(data, &p); err != nil {
		return nil, fmt.Errorf("tailscale prefs: %w", err)
	}
	return &p, nil
}

// IPv4 is the first IPv4 address of a TailscaleIPs list ("100.x.y.z" or "100.x.y.z/32"), "" if none.
func IPv4(ips []string) string {
	for _, a := range ips {
		a, _, _ = strings.Cut(a, "/")
		if strings.Count(a, ".") == 3 {
			return a
		}
	}
	return ""
}

func hasIP(ips []string, ip string) bool {
	for _, a := range ips {
		if a, _, _ = strings.Cut(a, "/"); a == ip {
			return true
		}
	}
	return false
}

// Name is how a node is shown: its MagicDNS name's first label, else its host name.
func (p *Peer) Name() string {
	if p == nil {
		return ""
	}
	if n, _, _ := strings.Cut(p.DNSName, "."); n != "" {
		return n
	}
	return p.HostName
}

// ExitNode is a node of the tailnet offering itself as an exit node.
type ExitNode struct {
	Name   string `json:"name"`
	IP     string `json:"ip"`
	Online bool   `json:"online"`
	OS     string `json:"os,omitempty"`
	InUse  bool   `json:"inUse,omitempty"`
}

// ExitNodes are the peers that offer themselves as exit nodes (what `tailscale exit-node list` shows): online
// first, then by name.
func (s *Status) ExitNodes() []ExitNode {
	var out []ExitNode
	if s == nil {
		return out
	}
	for _, p := range s.Peer {
		if p == nil || !p.ExitNodeOption {
			continue
		}
		ip := IPv4(p.TailscaleIPs)
		if ip == "" {
			continue
		}
		out = append(out, ExitNode{Name: p.Name(), IP: ip, Online: p.Online, OS: p.OS, InUse: p.ExitNode})
	}
	sortExitNodes(out)
	return out
}

func sortExitNodes(list []ExitNode) {
	less := func(a, b ExitNode) bool {
		if a.Online != b.Online {
			return a.Online
		}
		if x, y := strings.ToLower(a.Name), strings.ToLower(b.Name); x != y {
			return x < y
		}
		return a.IP < b.IP
	}
	for i := 1; i < len(list); i++ {
		for j := i; j > 0 && less(list[j], list[j-1]); j-- {
			list[j], list[j-1] = list[j-1], list[j]
		}
	}
}

// exitUsable is Android's "active" test: the node runs, its exit node is the one configured, online, and still
// offers itself as an exit node (online alone isn't enough: a node that stopped offering sends 0/0 nowhere).
func exitUsable(st *Status, ip string) bool {
	if st == nil || ip == "" || st.BackendState != "Running" || st.ExitNodeStatus == nil || !st.ExitNodeStatus.Online {
		return false
	}
	if !hasIP(st.ExitNodeStatus.TailscaleIPs, ip) {
		return false
	}
	for _, p := range st.Peer {
		if p != nil && p.ExitNodeOption && hasIP(p.TailscaleIPs, ip) {
			return true
		}
	}
	return false
}

// exitPeer is the peer with ip ("" none).
func (s *Status) peerByIP(ip string) *Peer {
	if s == nil || ip == "" {
		return nil
	}
	for _, p := range s.Peer {
		if p != nil && hasIP(p.TailscaleIPs, ip) {
			return p
		}
	}
	return nil
}
