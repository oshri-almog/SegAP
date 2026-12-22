package usb

import (
	"bytes"
	"encoding/json"
	"strconv"
	"strings"
	"time"
)

// The board's serial console (CDC-ACM, /dev/ttyACM*): it works in every USB mode, also as 303a:1001, and needs no
// login. 115200 raw, never 1200 baud (that speed reboots the ESP32-S3 into its bootloader). The console also
// prints the firmware's log lines, interleaved with the answer: the answer is the last OK/ERR line or the last
// JSON line (ConsoleReply.kt). A leading newline ends any partial line an interrupted write left in the
// firmware's buffer; on 1.8.1 it answers "ERR unknown command", which is ignored that way.

// ConsoleWait is how long a conversation reads at most.
const ConsoleWait = 4 * time.Second

// Console is one conversation with a board: write "\n<line>\n" to its tty and read what it prints for up to wait
// (less once done says the answer is complete).
type Console interface {
	Talk(tty, line string, wait time.Duration, done func(out string) bool) (string, error)
}

// Reply is what a board answered.
type Reply struct {
	Result string          // the last line "OK…" or "ERR…" ("" if none)
	JSON   json.RawMessage // the last line that is a JSON object (nil if none)
	Raw    string          // everything the console printed
}

// OK is a confirmed "config set" ("OK saved, rebooting", "OK saved, applied").
func (r Reply) OK() bool { return r.Result == "OK" || strings.HasPrefix(r.Result, "OK ") }

// Err is the board's message after "ERR", or "" when it didn't refuse.
func (r Reply) Err() (string, bool) {
	if r.Result == "ERR" || strings.HasPrefix(r.Result, "ERR ") {
		return strings.TrimSpace(strings.TrimPrefix(r.Result, "ERR")), true
	}
	return "", false
}

// ParseReply picks the answer out of everything the console printed.
func ParseReply(out string) Reply {
	r := Reply{Raw: strings.ReplaceAll(out, "\r", "")}
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r", ""), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if line == "OK" || strings.HasPrefix(line, "OK ") || line == "ERR" || strings.HasPrefix(line, "ERR ") {
			r.Result = line
		}
		if j := jsonObject(line); j != nil {
			r.JSON = j
		}
	}
	return r
}

// jsonObject is the line as a JSON object, also when a log line's start got glued in front of it.
func jsonObject(line string) json.RawMessage {
	if !strings.HasSuffix(line, "}") {
		return nil
	}
	i := strings.IndexByte(line, '{')
	if i < 0 {
		return nil
	}
	b := []byte(line[i:])
	if !json.Valid(b) {
		return nil
	}
	return json.RawMessage(bytes.Clone(b))
}

// doneJSON: a JSON answer has come.
func doneJSON(out string) bool {
	for _, line := range strings.Split(out, "\n") {
		if jsonObject(strings.TrimSpace(strings.TrimRight(line, "\r"))) != nil {
			return true
		}
	}
	return false
}

// doneResult: an OK line, or a second ERR line (the first one answers the leading newline).
func doneResult(out string) bool {
	errs := 0
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(strings.TrimRight(line, "\r"))
		if line == "OK" || strings.HasPrefix(line, "OK ") {
			return true
		}
		if line == "ERR" || strings.HasPrefix(line, "ERR ") {
			errs++
		}
	}
	return errs >= 2
}

// marshalNoEscape is JSON without HTML escaping (a password may hold < > &).
func marshalNoEscape(v any) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return strings.TrimSpace(buf.String())
}

// ModeCommand puts the board in a direction (UsbOps.modeCommand). Router is the router: its USB uplink ("wan")
// with the link's static address, always given in full so no older uplink setting is used, and admin from the
// router over the uplink when the board has no such setting yet. The board is the router: its USB LAN ("lan").
func ModeCommand(mode, peerIP, netmask, gateway, dns1, dns2 string, sendWanAdmin bool) string {
	if mode == "PHONE_ROUTER" {
		usbo := map[string]any{"mode": "wan"}
		if sendWanAdmin {
			usbo["wan_admin"] = true
		}
		return "config set " + marshalNoEscape(map[string]any{
			"usb": usbo,
			"wan": map[string]any{"ifs": map[string]any{"usb": map[string]any{
				"dhcp": false, "ip": peerIP, "mask": netmask, "gw": gateway, "dns1": dns1, "dns2": dns2,
			}}},
		})
	}
	return `config set {"usb":{"mode":"lan"}}`
}

// MoveSubnetCommand moves the board's USB LAN to 192.168.k.0/24 (router .1, DHCP .100-.199, as its own default).
func MoveSubnetCommand(k int) string {
	n := func(x int) string { return "192.168." + strconv.Itoa(k) + "." + strconv.Itoa(x) }
	return "config set " + marshalNoEscape(map[string]any{"usb": map[string]any{"lan": map[string]any{
		"ip": n(1), "mask": "255.255.255.0", "dhcp_start": n(100), "dhcp_end": n(199),
	}}})
}

// PasswordCommand sets the board's admin password.
func PasswordCommand(pass string) string {
	return "config set " + marshalNoEscape(map[string]any{"sys": map[string]any{"admin_pass": pass}})
}

// AdminPassProblem is HaLowRouter's rule for its admin password: 4-63 printable ASCII characters.
func AdminPassProblem(pass string) string {
	switch {
	case len(pass) < 4:
		return "At least 4 characters"
	case len(pass) > 63:
		return "At most 63 characters"
	}
	for _, c := range pass {
		if c < 32 || c > 126 {
			return "Use plain ASCII characters only"
		}
	}
	return ""
}
