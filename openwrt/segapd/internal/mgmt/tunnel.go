package mgmt

import (
	"errors"
	"fmt"
	"net"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// Tunnels (server/PROTOCOL.md "Tunnels", HaLowRouter docs/MGMT.md §12): the via unit, the board on one of the router's
// USB links, opens the TCP connection to the destination from its own stack and splices the bytes. segapd connects to
// the via unit at the lease's port, sends one line "HLRT1 <token> <ip> <port>", waits for "HLRT1 OK" (or "HLRT1 ERR
// <code> <text>"), then sends the destination's signed request over that stream as to any other target. The token is
// a secret: never logged, never in an error message, nothing kept of it after the call.

// Tunnel limits (variables for the tests).
var (
	tunnelConnect = 5 * time.Second // to the via unit
	tunnelLine    = 5 * time.Second // for its answer line
)

const tunnelMaxLine = 128

var (
	tokenRe      = regexp.MustCompile(`^[0-9a-f]{32}$`)
	tunnelCodeRe = regexp.MustCompile(`^[a-z_]{1,16}$`)
)

// tunnelVia is a tunnel target's via part: the board on a USB link, the lease's port and token.
type tunnelVia struct {
	serial string
	port   int
	token  string
}

// TunnelError is a refusal of a tunnelled call before it reached the destination: the via unit's HLRT1 ERR code and
// text, or code "via" (no connection to the via unit, or no answer line in time). node.http answers it as unavailable
// with details {"tunnel": code}.
type TunnelError struct {
	Code string
	Text string
}

func (e *TunnelError) Error() string { return e.Text }

// tunnelOpError is the protocol's refusal for e, with the token taken out of the via unit's text (it never echoes it,
// but nothing of the secret may reach an error message).
func tunnelOpError(e *TunnelError, token string) *OpError {
	text := e.Text
	if token != "" {
		text = strings.ReplaceAll(text, token, "…")
	}
	return &OpError{Code: CodeUnavailable, Message: text, Details: map[string]any{"tunnel": e.Code}}
}

// TunnelLine is what the opener sends first.
func TunnelLine(token, ip string, port int) string {
	return "HLRT1 " + token + " " + ip + " " + strconv.Itoa(port) + "\r\n"
}

// ParseTunnelAnswer reads the via unit's answer line: nil for "HLRT1 OK", else its refusal (a line that isn't HLRT1's
// is code "via").
func ParseTunnelAnswer(line string) *TunnelError {
	line = strings.TrimRight(line, "\r\n")
	if line == "HLRT1 OK" {
		return nil
	}
	if rest, ok := strings.CutPrefix(line, "HLRT1 ERR "); ok {
		code, text, _ := strings.Cut(rest, " ")
		text = printableClip(text, 200)
		if !tunnelCodeRe.MatchString(code) {
			return &TunnelError{Code: "via", Text: "The tunnel unit's answer isn't valid"}
		}
		if text == "" {
			text = "The tunnel unit refused the connection (" + code + ")"
		}
		return &TunnelError{Code: code, Text: text}
	}
	return &TunnelError{Code: "via", Text: "The tunnel unit's answer isn't HLRT1's"}
}

// printableClip keeps the printable ASCII of s, at most n bytes.
func printableClip(s string, n int) string {
	var b strings.Builder
	for _, c := range s {
		if c >= ' ' && c <= '~' {
			b.WriteRune(c)
		}
	}
	return clip(b.String(), n)
}

// tunnelDial is a usb.HTTP dial that opens the tunnel instead: it connects to the via unit at peer:via.port (the
// address it is asked for is the destination's, which only the via unit reaches), sends the HLRT1 line and returns
// the stream once the via unit said OK. Its refusals are *TunnelError.
func tunnelDial(dial func(network, addr string, timeout time.Duration) (net.Conn, error), peer string, via tunnelVia, ip string,
	port int) func(network, addr string, timeout time.Duration) (net.Conn, error) {
	return func(network, _ string, _ time.Duration) (net.Conn, error) {
		if dial == nil {
			dial = net.DialTimeout
		}
		conn, err := dial(network, net.JoinHostPort(peer, strconv.Itoa(via.port)), tunnelConnect)
		if err != nil {
			return nil, &TunnelError{Code: "via", Text: "Can't reach the tunnel unit " + via.serial + ": " + plainNetError(err)}
		}
		_ = conn.SetDeadline(time.Now().Add(tunnelLine))
		if _, err := conn.Write([]byte(TunnelLine(via.token, ip, port))); err != nil {
			conn.Close()
			return nil, &TunnelError{Code: "via", Text: "The tunnel unit " + via.serial + " closed the connection"}
		}
		line, err := readLine(conn, tunnelMaxLine)
		if err != nil {
			conn.Close()
			return nil, &TunnelError{Code: "via", Text: "The tunnel unit " + via.serial + " didn't answer within 5 s"}
		}
		if te := ParseTunnelAnswer(line); te != nil {
			conn.Close()
			return nil, te
		}
		_ = conn.SetDeadline(time.Time{})
		return conn, nil
	}
}

// readLine reads one line (up to and including \n, at most max bytes) a byte at a time: nothing past it is consumed
// (the destination's answer follows on the same stream).
func readLine(conn net.Conn, max int) (string, error) {
	var b []byte
	one := make([]byte, 1)
	for len(b) < max {
		n, err := conn.Read(one)
		if n == 1 {
			b = append(b, one[0])
			if one[0] == '\n' {
				return string(b), nil
			}
			continue
		}
		if err != nil {
			return "", err
		}
	}
	return "", errors.New("line too long")
}

// plainNetError is a dial error without the address (it holds nothing secret, but the via unit is named already).
func plainNetError(err error) string {
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return "no answer within 5 s"
	}
	var oe *net.OpError
	if errors.As(err, &oe) && oe.Err != nil {
		return oe.Err.Error()
	}
	return err.Error()
}

// parseVia reads target.via: a board's serial, the lease's port (1-65535) and token (32 lowercase hex).
func parseVia(raw map[string]any) (tunnelVia, error) {
	var v tunnelVia
	s, _ := raw["serial"].(string)
	if v.serial = config.NormalizeSerial(s); v.serial == "" {
		return v, invalid("target.via.serial is not an RC32 serial number")
	}
	f, ok := raw["port"].(float64)
	if !ok || f != float64(int(f)) || f < 1 || f > 65535 {
		return v, invalid("target.via.port must be 1-65535")
	}
	v.port = int(f)
	tok, _ := raw["token"].(string)
	if !tokenRe.MatchString(tok) {
		return v, invalid("target.via.token must be 32 lowercase hex digits")
	}
	v.token = tok
	return v, nil
}

// String never shows the token.
func (v tunnelVia) String() string { return fmt.Sprintf("via %s:%d", v.serial, v.port) }
