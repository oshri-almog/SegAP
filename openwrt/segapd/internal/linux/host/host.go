// Package host is what SegAP changes on the device itself, outside its own networks, and how it is put back:
// NetworkManager's hold on a radio or board (hold.go), other firewalls (coexist.go), sysctls and power saving
// (sysctl.go), the country (country.go); and the guard over the device's own connections (routes.go, guard.go).
//
// A function here either does all of its work or, when it returns an error, leaves the device as it was. Everything
// that has to be put back later is written to platform.RunDir (or is readable from the device itself) before it is
// changed, so a crash at any point loses nothing.
package host

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const sysNet = "/sys/class/net"

// undo are the steps that take back what a function did so far.
type undo []func() error

func (u *undo) add(f func() error) { *u = append(*u, f) }

// run takes the steps back, the last one first, and returns err with what went wrong on the way.
func (u undo) run(err error) error {
	for i := len(u) - 1; i >= 0; i-- {
		if e := u[i](); e != nil {
			err = fmt.Errorf("%w (and undoing it: %v)", err, e)
		}
	}
	return err
}

// joined is one error for several ("" entries don't exist: callers add only failures).
func joined(errs []string) error {
	if len(errs) == 0 {
		return nil
	}
	return fmt.Errorf("%s", strings.Join(errs, "; "))
}

func readTrim(s system.System, path string) (string, error) {
	data, err := s.ReadFile(path)
	return strings.TrimSpace(string(data)), err
}

// setFile writes text to path, or removes the file when text is empty. If that fails, the old content is put back.
func setFile(s system.System, path, text string) error {
	old, err := s.ReadFile(path)
	if err != nil && !system.IsNotExist(err) {
		return err
	}
	if err := putFile(s, path, text); err != nil {
		return undo{func() error { return putFile(s, path, string(old)) }}.run(err)
	}
	return nil
}

func putFile(s system.System, path, text string) error {
	if text == "" {
		return s.Remove(path)
	}
	return s.WriteFile(path, []byte(text))
}

// queryJSON runs a command that prints JSON; no output is an empty answer.
func queryJSON(s system.System, into any, argv ...string) error {
	out, err := s.Query(argv...)
	if err != nil {
		return err
	}
	if strings.TrimSpace(out) == "" {
		return nil
	}
	if err := json.Unmarshal([]byte(out), into); err != nil {
		return fmt.Errorf("%s: %w", strings.Join(argv, " "), err)
	}
	return nil
}

// interfaces are the network interfaces by index. The index tells two interfaces apart that had the same name one after
// the other: names move between adapters when one is plugged in again.
func interfaces(s system.System) (map[int]string, error) {
	names, err := s.ListDir(sysNet)
	if err != nil {
		return nil, err
	}
	out := map[int]string{}
	for _, n := range names {
		if n == "bonding_masters" {
			continue // a file, not an interface
		}
		v, err := readTrim(s, sysNet+"/"+n+"/ifindex")
		if system.IsNotExist(err) {
			continue // it just went away
		}
		if err != nil {
			return nil, err
		}
		if i, err := strconv.Atoi(v); err == nil && i > 0 {
			out[i] = n
		}
	}
	return out, nil
}

var (
	devRe = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}$`)
	macRe = regexp.MustCompile(`^([0-9a-f]{2}:){5}[0-9a-f]{2}$`)
	sgRe  = regexp.MustCompile(`^sg[0-9]+$`)
)

// ownDev: an interface SegAP makes (a network's bridge, an access point or its port, a Tailscale link).
func ownDev(name string) bool {
	return strings.HasPrefix(name, "br-sg") || strings.HasPrefix(name, "segap-") || sgRe.MatchString(name)
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}
