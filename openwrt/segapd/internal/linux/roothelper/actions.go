package roothelper

import (
	"encoding/json"
	"net"
	"net/netip"
	"regexp"
)

// FromCable is a login over the USB console. Any other source is the web page's: the address that asks.
const FromCable = "cable"

// zoneRe is the name of an interface, as it stands behind a link-local address.
var zoneRe = regexp.MustCompile(`^[!-~]{0,15}$`)

// source is one source of tries: the cable, an IPv4 address or an IPv6 /64, which one device elsewhere has as a whole. In
// the board's own networks all devices share it: there each address counts, or one of them could keep the owner out.
func (h *Helper) source(from string) (string, error) {
	if from == FromCable {
		return from, nil
	}
	a, err := netip.ParseAddr(from)
	if err != nil {
		return "", errRequest
	}
	if a = a.Unmap(); a.Is4() {
		return a.String(), nil
	}
	if a.IsLinkLocalUnicast() { // the same address may be another device on another interface
		if !zoneRe.MatchString(a.Zone()) {
			return "", errRequest
		}
		return a.String(), nil
	}
	a = a.WithZone("")
	whole := netip.PrefixFrom(a, 64).Masked()
	for _, own := range h.own() {
		if whole.Contains(own) {
			return a.String(), nil
		}
	}
	return whole.String(), nil
}

// ownAddresses are the addresses of the board's interfaces now. Without them every /64 counts as somebody else's.
func ownAddresses() (own []netip.Addr) {
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok {
			if ip, ok := netip.AddrFromSlice(n.IP); ok {
				own = append(own, ip.Unmap())
			}
		}
	}
	return own
}

type checkParams struct {
	User     string `json:"user"`
	Password string `json:"password"`
	From     string `json:"from"`
}

// Set is a change of a password.
type Set struct {
	User string `json:"user"`
	By   string `json:"by"` // web | console | server

	// web, console: the new password in plain text, the present one if there is one, and where they were typed.
	Password string `json:"password,omitempty"`
	Old      string `json:"old,omitempty"`
	From     string `json:"from,omitempty"`

	// server: the ready hash, the request's id, and the record and change number the server last heard.
	Hash   string `json:"hash,omitempty"`
	Op     string `json:"op,omitempty"`
	Record string `json:"record,omitempty"`
	N      int    `json:"n,omitempty"`
}

func (h *Helper) passwordState(_ peer, params json.RawMessage) (any, error) {
	if len(params) != 0 {
		return nil, errRequest
	}
	return h.pw.State()
}

func (h *Helper) passwordCheck(p peer, params json.RawMessage) (any, error) {
	var in checkParams
	if err := decode(params, &in); err != nil || !validUser(in.User) {
		return nil, errRequest
	}
	from, err := h.source(in.From)
	if err != nil {
		return nil, err
	}
	// segapd logs in for its web page only. The console is a root program of its own.
	if !p.root() && (in.User != Segapd || from == FromCable) {
		return nil, errForbidden
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	acc, err := h.check(in.User, in.Password, from)
	if err != nil {
		return nil, err
	}
	return acc, nil
}

var errForbidden = refuse(CodeForbidden, "The helper doesn't do this for segapd.")

// check is one try, with h.mu held: the waits and limits of limiter come first.
func (h *Helper) check(user, password, from string) (Account, error) {
	rep, err := h.pw.State()
	if err != nil {
		return Account{}, err
	}
	acc := rep.Users[user]
	switch acc.State {
	case StateMissing:
		return acc, errMissing(user)
	case StateNone:
		return acc, refuse(CodeNone, "%s has no password yet.", user)
	}
	known := false
	if from != FromCable {
		if known, err = h.pw.known(from); err != nil {
			return acc, err
		}
	}
	if e := h.limit.allow(from, user, known); e != nil {
		return acc, e
	}
	right, err := h.pw.verify(user, password)
	if err != nil {
		return acc, err
	}
	if !right {
		h.logf("password of %s: wrong, from %s", user, from)
		return acc, h.limit.wrong(from, user)
	}
	h.limit.right(from, user)
	if from != FromCable {
		if err := h.pw.remember(from); err != nil {
			h.logf("%v", err)
		}
	}
	return acc, nil
}

func (h *Helper) passwordSet(p peer, params json.RawMessage) (any, error) {
	var in Set
	if err := decode(params, &in); err != nil || !validUser(in.User) {
		return nil, errRequest
	}
	switch in.By {
	case ByServer:
		if in.Password != "" || in.Old != "" || in.From != "" {
			return nil, errRequest
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		return h.pw.SetHash(in.User, in.Hash, in.Op, in.Record, in.N)
	case ByWeb, ByConsole:
	default: // also "board": who has sudo doesn't need the helper
		return nil, errRequest
	}
	if in.Hash != "" || in.Op != "" || in.Record != "" || in.N != 0 {
		return nil, errRequest
	}
	from, err := h.source(in.From)
	if err != nil {
		return nil, err
	}
	if (in.By == ByConsole) != (from == FromCable) {
		return nil, errRequest
	}
	if in.By == ByWeb && in.User != Segapd || in.By == ByConsole && !p.root() {
		return nil, errForbidden
	}
	if err := CheckRule(in.Password); err != nil {
		return nil, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	rep, err := h.pw.State()
	if err != nil {
		return nil, err
	}
	seen := rep.Users[in.User]
	switch seen.State {
	case StateSet:
		if in.Old == "" {
			return nil, refuse(CodeOldNeeded, "Type the present password as well.")
		}
		if seen, err = h.check(in.User, in.Old, from); err != nil {
			return nil, err
		}
	case StateNone:
		// The first one. The web page asks for its setup code before; the cable alone never sets one.
		if in.By == ByConsole {
			return nil, refuse(CodeNone, "%s has no password yet.", in.User)
		}
	}
	return h.pw.SetPlain(in.User, in.Password, in.By, &seen)
}
