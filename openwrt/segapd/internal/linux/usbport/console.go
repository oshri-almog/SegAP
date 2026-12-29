package usbport

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// The console speaks the HaLowRouter's protocol as far as it is about USB, so the SegAP apps on phones and routers talk
// to a board as they talk to that: a line in, an answer of lines out, "OK ..." or "ERR ..." for a change, a JSON object
// for a question. It doesn't echo and never speaks unasked, so nothing old gets into an answer.
//
// There is no login for the role: the cable is the proof, as on the HaLowRouter, and the owner can switch it off. What
// else the board has is behind `login`, the normal password prompt.

const (
	maxLine = 6000

	hint = "This is the USB console of a SegAP board. Commands (you don't see what you type): help, status, login"
	help = "commands: status | config | config set {json} | login | help\n" +
		"login: the board's normal login prompt. config set takes usb.mode (off, lan, wan), usb.lan.ip, usb.wan_admin and wan.ifs.usb."
)

// lineReader cuts what comes in into lines. Terminals end a line with CR, programs with LF, some with both.
type lineReader struct {
	r   io.Reader
	buf []byte
	cr  bool
	in  []byte
}

func (l *lineReader) next() (string, error) {
	for {
		for i, c := range l.in {
			if c == '\n' && l.cr {
				l.cr = false
				continue
			}
			l.cr = c == '\r'
			if c == '\r' || c == '\n' {
				line := strings.TrimSpace(string(l.buf))
				l.buf, l.in = l.buf[:0], l.in[i+1:]
				return line, nil
			}
			switch {
			case c == 8 || c == 127: // a person types
				if len(l.buf) > 0 {
					l.buf = l.buf[:len(l.buf)-1]
				}
			case len(l.buf) < maxLine:
				l.buf = append(l.buf, c)
			}
		}
		b := make([]byte, 512)
		n, err := l.r.Read(b)
		l.in = b[:n]
		if n == 0 {
			if err == nil {
				err = io.EOF // a terminal says so when the cable is out
			}
			return "", err
		}
	}
}

// errLogin: the person wants the login prompt.
var errLogin = errors.New("login")

// console answers on rw until it ends, or until login is wanted.
func (p *Port) console(rw io.ReadWriter) error {
	in := &lineReader{r: rw}
	empty := 0
	for {
		line, err := in.next()
		if err != nil {
			return err
		}
		if line == "" {
			// Programs send an empty line first, to end a broken one. Somebody who presses Enter again is a person.
			if empty++; empty == 2 {
				empty = 0
				line = "?"
			} else {
				continue
			}
		}
		empty = 0
		if line == "login" {
			return errLogin
		}
		if _, err := io.WriteString(rw, strings.ReplaceAll(p.answer(line), "\n", "\r\n")+"\r\n"); err != nil {
			return err
		}
	}
}

func (p *Port) answer(line string) string {
	set, isSet := strings.CutPrefix(line, "config set ")
	switch {
	case line == "?":
		return hint
	case line == "help":
		return help
	case line == "status":
		return oneLine(p.consoleStatus())
	case line == "config":
		return oneLine(p.consoleConfig())
	case isSet:
		text, err := p.consoleSet([]byte(set))
		if err != nil {
			return "ERR " + strings.ReplaceAll(err.Error(), "\n", " ")
		}
		return "OK " + text
	}
	return "ERR unknown command (try: help)"
}

func oneLine(v any) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return strings.TrimSpace(b.String())
}

type obj = map[string]any

// consoleStatus has the HaLowRouter's keys. There is no "halow" and no "wifi": a reader takes them as absent.
func (p *Port) consoleStatus() obj {
	s := p.Get()
	id, _ := p.identity()
	mac := strings.ToUpper(id.mac().String())
	mask := ""
	if s.State.Address != "" {
		mask = config.FormatIPv4(config.Mask(s.State.Prefix))
	}
	internet := s.State.Internet // here: what the board gives the host
	if s.State.Role == Wan {
		internet = "none"
	}
	usb := obj{"mode": s.State.Role, "link": s.State.Link == "seen", "ip": s.State.Address, "mask": mask, "gw": "",
		"wan_admin": s.Config.Manage, "offer_gateway": s.Config.Lan.OfferGateway, "internet": internet,
		"host_may_switch": s.Config.HostMaySwitch, "notice": s.State.Notice}
	if id.valid() {
		usb["lan_default"] = fmt.Sprintf("192.168.%d.1", lanThird(id.mac()))
	}
	if st := p.state(); st != nil {
		usb["mac"], usb["host_mac"] = strings.ToUpper(st.Board), strings.ToUpper(st.Host)
	}
	lans := []obj{}
	switch s.State.Role {
	case Lan:
		lans = append(lans, obj{"iface": "usb", "up": true, "ip": s.State.Address, "mask": mask, "dhcp": true, "nat": true})
	case Wan:
		usb["gw"], usb["dhcp"] = s.State.HostAddress, s.Config.Wan.DHCP
	}
	if s.Pending != nil {
		usb["pending"] = s.Pending
	}
	return obj{
		"sys": obj{"fw": p.Version, "kind": "linux", "hostname": p.hostname(), "board": p.model(), "mac": mac,
			"uptime": int64(p.uptime()), "caps": obj{"usb_modes": []string{Lan, Wan}}},
		"usb": usb, "lans": lans,
	}
}

// consoleConfig is the USB part of the settings and nothing else of the board's.
func (p *Port) consoleConfig() obj {
	c := Current(p.Sys)
	ip := c.Lan.IP
	if ip == "" {
		if id, err := p.identity(); err == nil {
			ip = fmt.Sprintf("192.168.%d.1", lanThird(id.mac()))
		}
		if st := p.state(); st != nil && st.Role == Lan {
			ip = st.Address
		}
	}
	net := ip[:strings.LastIndexByte(ip, '.')+1]
	w := c.Wan
	return obj{
		"usb": obj{"mode": c.Role, "offer_gateway": c.Lan.OfferGateway, "wan_admin": c.Manage,
			"lan": obj{"ip": ip, "mask": "255.255.255.0", "dhcp": true, "dhcp_start": net + fmt.Sprint(dhcpFirst),
				"dhcp_end": net + fmt.Sprint(dhcpLast), "lease_min": leaseMinutes, "nat": true}},
		"wan": obj{"ifs": obj{"usb": obj{"dhcp": w.DHCP, "ip": w.IP, "mask": config.FormatIPv4(config.Mask(w.Prefix)), "gw": w.Gateway,
			"dns1": w.DNS1, "dns2": w.DNS2}}},
	}
}

// consoleSet changes the role and its addresses. Everything else is refused by not being here: the home network, SegAP's
// networks, hostMaySwitch, any password.
func (p *Port) consoleSet(data []byte) (string, error) {
	var in struct {
		Usb *struct {
			Mode *string `json:"mode"`
			Lan  *struct {
				IP    *string `json:"ip"`
				Mask  *string `json:"mask"`
				DHCP  *bool   `json:"dhcp"`
				Start *string `json:"dhcp_start"`
				End   *string `json:"dhcp_end"`
				Lease *int    `json:"lease_min"`
				NAT   *bool   `json:"nat"`
			} `json:"lan"`
			WanAdmin *bool `json:"wan_admin"`
		} `json:"usb"`
		Wan *struct {
			Ifs *struct {
				Usb *struct {
					DHCP *bool   `json:"dhcp"`
					IP   *string `json:"ip"`
					Mask *string `json:"mask"`
					Gw   *string `json:"gw"`
					DNS1 *string `json:"dns1"`
					DNS2 *string `json:"dns2"`
				} `json:"usb"`
			} `json:"ifs"`
		} `json:"wan"`
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		if key, ok := strings.CutPrefix(err.Error(), "json: unknown field "); ok {
			return "", fmt.Errorf("%s can't be set over USB on this board", key)
		}
		return "", errors.New("not valid JSON")
	}
	if dec.More() {
		return "", errors.New("not valid JSON")
	}
	c := Current(p.Sys)
	if !c.HostMaySwitch {
		return "", errors.New("the board's owner has switched off changes by the connected device")
	}
	text := func(to *string, from *string) {
		if from != nil {
			*to = strings.TrimSpace(*from)
		}
	}
	if u := in.Usb; u != nil {
		text(&c.Role, u.Mode)
		if u.WanAdmin != nil {
			c.Manage = *u.WanAdmin
		}
		if l := u.Lan; l != nil {
			text(&c.Lan.IP, l.IP)
			// The rest is fixed here. A program that sends the whole block back must not be refused for it.
			net := c.Lan.IP[:strings.LastIndexByte(c.Lan.IP, '.')+1]
			if l.Mask != nil && *l.Mask != "255.255.255.0" || l.DHCP != nil && !*l.DHCP || l.NAT != nil && !*l.NAT ||
				l.Lease != nil && *l.Lease != leaseMinutes || l.Start != nil && *l.Start != net+fmt.Sprint(dhcpFirst) ||
				l.End != nil && *l.End != net+fmt.Sprint(dhcpLast) {
				return "", fmt.Errorf("usb.lan is always a /24 with addresses .%d to .%d by DHCP on this board", dhcpFirst, dhcpLast)
			}
		}
	}
	if in.Wan != nil && in.Wan.Ifs != nil && in.Wan.Ifs.Usb != nil {
		w := in.Wan.Ifs.Usb
		if w.DHCP != nil {
			c.Wan.DHCP = *w.DHCP
		}
		text(&c.Wan.IP, w.IP)
		text(&c.Wan.Gateway, w.Gw)
		text(&c.Wan.DNS1, w.DNS1)
		text(&c.Wan.DNS2, w.DNS2)
		if w.Mask != nil && (*w.Mask != "" || !c.Wan.DHCP) {
			if c.Wan.Prefix = prefixOf(*w.Mask); c.Wan.Prefix == 0 {
				return "", errors.New("wan.ifs.usb.mask is not a netmask")
			}
		}
	}
	pd, err := p.Set(c, ByHost)
	if err != nil {
		return "", err
	}
	if pd == nil {
		if p.Warning != "" {
			return "saved. " + p.Warning, nil
		}
		return "saved, applied", nil
	}
	// The apps know this text of the HaLowRouter: the board goes off the cable and comes back.
	return "saved, rebooting", nil
}
