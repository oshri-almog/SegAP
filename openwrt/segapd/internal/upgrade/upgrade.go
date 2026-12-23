// Package upgrade replaces the segap package on a router whose flash can't hold the old and the new one at once
// (opkg counts the whole new package and ignores the old one it replaces): checks first, then a detached runner
// (runner.sh) removes the old package and installs the new one, putting the old one back when that fails.
package upgrade

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

//go:embed runner.sh
var runner string

// Paths are the upgrade's places.
type Paths struct {
	Work    string // /tmp/segap-upgrade: the runner, its log, result.json, the backup, the previous package
	Info    string // /usr/lib/opkg/info
	Overlay string // the flash the package goes to
	Tmp     string
}

// DefaultPaths are the router's.
func DefaultPaths() Paths {
	return Paths{Work: "/tmp/segap-upgrade", Info: "/usr/lib/opkg/info", Overlay: "/overlay", Tmp: "/tmp"}
}

// MarginKB is the least flash left over after the install (jffs2 keeps erase blocks in reserve).
const MarginKB = 256

// Plan is a checked upgrade.
type Plan struct {
	IPK       string `json:"ipk"`
	From      string `json:"from"`
	To        string `json:"to"`
	Arch      string `json:"arch"`
	FreeKB    int64  `json:"freeKB"`    // flash free now
	OldKB     int64  `json:"oldKB"`     // the installed segap (freed by its removal)
	NewKB     int64  `json:"newKB"`     // the new one
	MarginKB  int64  `json:"marginKB"`  // left over at least
	TmpFreeKB int64  `json:"tmpFreeKB"` // RAM for the copy of the old package
	Started   bool   `json:"started,omitempty"`
	// Extras are packages installed after a good upgrade (the LuCI pages and the GL page of the new version, from a
	// release); their failure is logged, the upgrade stands.
	Extras []string `json:"extras,omitempty"`
	Log       string `json:"log"`
	Result    string `json:"result"`
}

// control reads a package's control fields (the first of each).
func control(text string) map[string]string {
	out := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		k, v, ok := strings.Cut(line, ":")
		if !ok || strings.ContainsAny(k, " \t") {
			continue
		}
		if _, seen := out[k]; !seen {
			out[k] = strings.TrimSpace(v)
		}
	}
	return out
}

func kb(bytes string) int64 {
	n, _ := strconv.ParseInt(strings.TrimSpace(bytes), 10, 64)
	return (n + 1023) / 1024
}

// freeKB is the free space at path (df -Pk), -1 if unknown.
func freeKB(s system.System, p string) int64 {
	out, err := s.Query("df", "-Pk", p)
	if err != nil {
		return -1
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	f := strings.Fields(lines[len(lines)-1])
	if len(lines) < 2 || len(f) < 4 {
		return -1
	}
	n, err := strconv.ParseInt(f[3], 10, 64)
	if err != nil {
		return -1
	}
	return n
}

// readIPKControl is the control file of an .ipk (a gzip'd tar holding control.tar.gz), read with the router's tar.
func readIPKControl(s system.System, ipk string) (map[string]string, error) {
	out, err := s.Query("sh", "-c", `(tar -xzOf "$1" ./control.tar.gz 2>/dev/null || tar -xzOf "$1" control.tar.gz) | tar -xzOf -`, "sh", ipk)
	c := control(out)
	if err != nil || c["Package"] == "" {
		return nil, fmt.Errorf("%s is not an OpenWrt package (.ipk)", ipk)
	}
	return c, nil
}

// Check checks an upgrade of the segap package to ipk: a segap package for this router's architecture, another
// version than the installed one, room on flash once the old one is removed, room in RAM for a copy of the old one,
// no upgrade running.
func Check(s system.System, p Paths, ipk string) (*Plan, error) {
	if !path.IsAbs(ipk) || !strings.HasSuffix(ipk, ".ipk") {
		return nil, errors.New("give the package's full path, e.g. /tmp/segap_0.5.0-1_mipsel_24kc.ipk")
	}
	if _, err := s.ReadFile(ipk); err != nil {
		return nil, fmt.Errorf("%s: %v", ipk, err)
	}
	if Running(s, p) {
		return nil, errors.New("an upgrade is running already (" + p.Work + "/log)")
	}
	nc, err := readIPKControl(s, ipk)
	if err != nil {
		return nil, err
	}
	data, err := s.ReadFile(p.Info + "/segap.control")
	if err != nil {
		for _, other := range []string{"segap-launcher", "segap-lite"} {
			if _, e := s.ReadFile(p.Info + "/" + other + ".control"); e == nil {
				return nil, fmt.Errorf("this router runs %s, not segap: upgrade it with opkg (segap-launcher: and copy the new segapd to <storage>/segap/bin/segapd)", other)
			}
		}
		return nil, errors.New("segap is not installed here: install it with opkg install")
	}
	oc := control(string(data))
	pl := &Plan{IPK: ipk, From: oc["Version"], To: nc["Version"], Arch: oc["Architecture"], OldKB: kb(oc["Installed-Size"]),
		NewKB: kb(nc["Installed-Size"]), Log: p.Work + "/log", Result: p.Work + "/result.json"}
	switch {
	case nc["Package"] != "segap":
		return nil, fmt.Errorf("%s is %s, not segap", ipk, nc["Package"])
	case pl.To == "":
		return nil, fmt.Errorf("%s has no version", ipk)
	case nc["Architecture"] != pl.Arch:
		return nil, fmt.Errorf("%s is for %s; this router's segap is %s", ipk, nc["Architecture"], pl.Arch)
	case pl.To == pl.From:
		return nil, fmt.Errorf("segap %s is installed already", pl.From)
	}
	pl.MarginKB = max(MarginKB, pl.NewKB/10)
	if pl.FreeKB = freeKB(s, p.Overlay); pl.FreeKB < 0 {
		pl.FreeKB = freeKB(s, "/") // no overlay (an image without one)
	}
	if pl.FreeKB < 0 {
		return nil, errors.New("can't read the free flash (df " + p.Overlay + ")")
	}
	if have, need := pl.FreeKB+pl.OldKB, pl.NewKB+pl.MarginKB; have < need {
		return nil, fmt.Errorf("not enough flash: %d KB free + %d KB of segap %s = %d KB, segap %s needs %d KB + %d KB to spare",
			pl.FreeKB, pl.OldKB, pl.From, have, pl.To, pl.NewKB, pl.MarginKB)
	}
	if pl.TmpFreeKB = freeKB(s, p.Tmp); pl.TmpFreeKB >= 0 && pl.TmpFreeKB < pl.OldKB+1024 {
		return nil, fmt.Errorf("not enough RAM in %s for a copy of segap %s: %d KB free, %d KB needed", p.Tmp, pl.From, pl.TmpFreeKB, pl.OldKB+1024)
	}
	return pl, nil
}

// Running reports whether an upgrade runs (its pid file names a live process).
func Running(s system.System, p Paths) bool {
	data, err := s.ReadFile(p.Work + "/pid")
	if err != nil {
		return false
	}
	_, err = s.ReadFile("/proc/" + strings.TrimSpace(string(data)) + "/cmdline")
	return err == nil
}

// Start runs the upgrade detached (its own session, SIGHUP ignored): it goes on when segapd stops, and when the
// management connection or an SSH session over the tailnet drops.
func Start(s system.System, p Paths, pl *Plan) error {
	if err := s.MkdirAll(p.Work); err != nil {
		return err
	}
	for _, f := range []string{"result.json", "log"} {
		_ = s.Remove(p.Work + "/" + f)
	}
	script := p.Work + "/run.sh"
	if err := s.WriteFile(script, []byte(runner)); err != nil {
		return err
	}
	if len(pl.Extras) > 0 {
		if err := s.WriteFile(p.Work+"/extras", []byte(strings.Join(pl.Extras, "\n")+"\n")); err != nil {
			return err
		}
	} else {
		_ = s.Remove(p.Work + "/extras")
	}
	i := func(n int64) string { return strconv.FormatInt(n, 10) }
	if _, err := s.Spawn("sh", "-c", `exec sh "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$8" "$9" </dev/null >/dev/null 2>&1`, "sh", script,
		pl.IPK, p.Work, pl.From, pl.To, i(pl.NewKB), i(pl.OldKB), i(pl.MarginKB), i(pl.FreeKB)); err != nil {
		return err
	}
	pl.Started = true
	return nil
}

// Status is upgrade_status: whether one runs, and the last one's result (nil before any).
type Status struct {
	Running bool            `json:"running"`
	Result  json.RawMessage `json:"result,omitempty"`
	Log     []string        `json:"log,omitempty"` // its last lines
}

// GetStatus reads it.
func GetStatus(s system.System, p Paths) Status {
	st := Status{Running: Running(s, p)}
	if data, err := s.ReadFile(p.Work + "/result.json"); err == nil && json.Valid(data) {
		st.Result = json.RawMessage(strings.TrimSpace(string(data)))
	}
	if data, err := s.ReadFile(p.Work + "/log"); err == nil {
		lines := strings.Split(strings.TrimSpace(string(data)), "\n")
		if len(lines) > 20 {
			lines = lines[len(lines)-20:]
		}
		st.Log = lines
	}
	return st
}
