package wifi

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
)

// station is a device as hostapd's STA command describes it.
type station struct {
	status.HostapdClient
	keyID    string
	assoc    bool          // it is associated: the password exchange can begin
	known    bool          // it is authenticated or associated (else: a leftover hostapd is about to drop)
	inactive time.Duration // since the driver last heard it; -1: not reported
	cut      bool          // the answer was cut off: what is missing isn't known
}

// replyMax is the size of hostapd's answer buffer: an answer that fills it is cut off.
const replyMax = 4096

// kvLines are an answer's "name=value" lines. The last line of a cut off answer is left out.
func kvLines(text string) (kv map[string]string, first string, cut bool) {
	cut = len(text) >= replyMax-1 && !strings.HasSuffix(text, "\n")
	if cut {
		text = text[:strings.LastIndexByte(text, '\n')+1]
	}
	kv = map[string]string{}
	for i, l := range strings.Split(text, "\n") {
		if i == 0 {
			first = strings.TrimSpace(l)
		}
		if k, v, ok := strings.Cut(l, "="); ok {
			kv[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return kv, first, cut
}

// parseStation reads one device; ok is false for an answer that isn't one.
func parseStation(text string) (station, bool) {
	kv, first, cut := kvLines(text)
	mac, ok := config.NormalizeMAC(first)
	if !ok {
		return station{}, false
	}
	s := station{HostapdClient: status.HostapdClient{MAC: mac, ConnectedSec: -1}, keyID: kv["keyid"], inactive: -1, cut: cut}
	s.Authorized = strings.Contains(kv["flags"], "[AUTHORIZED]")
	s.assoc = strings.Contains(kv["flags"], "[ASSOC]")
	s.known = strings.Contains(kv["flags"], "[AUTH]") || strings.Contains(kv["flags"], "[ASSOC]")
	s.VlanID, _ = strconv.Atoi(kv["vlan_id"])
	if v, err := strconv.Atoi(kv["signal"]); err == nil && v < 0 {
		s.Signal = &v
	}
	s.RxBytes, s.TxBytes = count(kv["rx_bytes"]), count(kv["tx_bytes"])
	s.RxRate, s.TxRate = rate(kv["rx_rate_info"]), rate(kv["tx_rate_info"])
	if v, err := strconv.ParseInt(kv["connected_time"], 10, 64); err == nil {
		s.ConnectedSec = v
	}
	// hostapd prints an unknown time as the largest number there is.
	if v, err := strconv.ParseInt(kv["inactive_msec"], 10, 64); err == nil && v >= 0 && v < 1<<31 {
		s.inactive = time.Duration(v) * time.Millisecond
	}
	return s, true
}

func count(v string) *int64 {
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return nil
	}
	return &n
}

// rate is "866 vhtmcs 9 vhtnss 2" (units of 100 kbit/s) in kbit/s; 0 is "not known".
func rate(v string) *int64 {
	f := strings.Fields(v)
	if len(f) == 0 {
		return nil
	}
	n := count(f[0])
	if n == nil || *n <= 0 {
		return nil
	}
	*n *= 100
	return n
}

// errPartial: the list of devices changed too often while it was read; what was read is still returned.
var errPartial = errors.New("hostapd's list of devices kept changing")

const (
	walkTries = 4
	walkMax   = 2100 // hostapd gives out at most 2007 numbers
)

// walk reads all devices. hostapd gives them one at a time, each by the MAC of the one before; when that one has just
// left, the answer is FAIL and the walk begins again.
func walk(c *ctrl, l Limits) ([]station, error) {
	end := time.Now().Add(l.Walk)
	var out []station
	at := map[string]int{}
	for try := 0; try < walkTries; try++ {
		cmd := "STA-FIRST"
		round := map[string]bool{}
		for {
			left := time.Until(end)
			if left <= 0 {
				return out, errTimeout
			}
			text, err := c.ask(cmd, min(l.Command, left))
			if err != nil {
				return out, err
			}
			if strings.TrimSpace(text) == "" {
				// The end. A device only an earlier round saw has left since.
				return slices.DeleteFunc(out, func(s station) bool { return !round[s.MAC] }), nil
			}
			s, ok := parseStation(text)
			if !ok {
				break
			}
			if round[s.MAC] || len(round) >= walkMax {
				return out, nil // it left and came back meanwhile: the list goes in a circle
			}
			round[s.MAC] = true
			if i, had := at[s.MAC]; had {
				out[i] = s
			} else {
				at[s.MAC] = len(out)
				out = append(out, s)
			}
			cmd = "STA-NEXT " + s.MAC
		}
	}
	return out, errPartial
}

// ---------------------------------------------------------------- passwords

// pass is one line of a password file, with the password hashed: this is kept in a file of segapd's own.
type pass struct {
	Vlan  int    `json:"vlan,omitempty"`
	KeyID string `json:"keyid,omitempty"`
	MAC   string `json:"mac,omitempty"` // "": any device
	Hash  string `json:"hash"`
}

// pskLine is the longest line hostapd reads in one piece.
const pskLine = 126

// parsePSK reads a wpa_psk_file as hostapd does. It refuses what hostapd would refuse: a reload first forgets every
// password, so one bad line would leave the access point without any. Errors never contain a password.
func parsePSK(text string) ([]pass, error) {
	var out []pass
	for i, line := range strings.Split(text, "\n") {
		if line == "" || line[0] == '#' {
			continue
		}
		bad := func(why string) error { return fmt.Errorf("line %d of the password list: %s", i+1, why) }
		if len(line) > pskLine {
			return nil, bad("it is too long")
		}
		var p pass
		rest := line
		for {
			tok, r, _ := strings.Cut(rest, " ")
			k, v, isOpt := strings.Cut(tok, "=")
			if !isOpt {
				break
			}
			switch k {
			case "vlanid":
				n, err := strconv.Atoi(v)
				if err != nil {
					return nil, bad("its network number isn't a number")
				}
				p.Vlan = n
			case "keyid":
				p.KeyID = v
			case "wps":
			default:
				return nil, bad("unknown option " + k)
			}
			rest = r
		}
		mac, psk, _ := strings.Cut(rest, " ")
		m, ok := config.NormalizeMAC(mac)
		if !ok {
			return nil, bad("it has no MAC address")
		}
		if m != "00:00:00:00:00:00" {
			p.MAC = m
		}
		if len(psk) < 8 || len(psk) > 64 {
			return nil, bad("the password must have 8 to 63 characters")
		}
		if _, err := hex.DecodeString(psk); len(psk) == 64 && err != nil {
			return nil, bad("64 characters must be a key in hexadecimal digits")
		}
		sum := sha256.Sum256([]byte(psk))
		p.Hash = hex.EncodeToString(sum[:])
		out = append(out, p)
	}
	return out, nil
}

// removed are the lines of old that are not in now.
func removed(old, now []pass) []pass {
	var out []pass
	for _, p := range old {
		if !slices.Contains(now, p) {
			out = append(out, p)
		}
	}
	return out
}

// affected reports whether s may have come in with one of the removed passwords. hostapd says a device's network, not
// its password: where one of a network's passwords goes, all its devices have to come again (SegAP has one each).
func affected(s station, gone []pass) bool {
	for _, p := range gone {
		if p.MAC != "" && p.MAC != s.MAC {
			continue
		}
		if s.cut && s.VlanID == 0 {
			return true // its network is not known: rather once too often
		}
		if p.Vlan == s.VlanID && (p.KeyID == "" || s.keyID == "" || p.KeyID == s.keyID) {
			return true
		}
	}
	return false
}
