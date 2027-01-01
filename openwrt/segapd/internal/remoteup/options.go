package remoteup

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/upgrade"
)

var releaseRe = regexp.MustCompile(`(?m)^DISTRIB_ARCH=['"]?([^'"\n]*)['"]?`)

// Defaults are this router's options: the package arch (DISTRIB_ARCH), SegAP storage when this segapd runs from it
// (the launcher's <storage>/segap/bin/segapd), and segapd's own version.
func Defaults(s system.System, version string) Options {
	o := Options{Paths: upgrade.DefaultPaths(), Current: version}
	if data, err := s.ReadFile("/etc/openwrt_release"); err == nil {
		if m := releaseRe.FindSubmatch(data); m != nil {
			o.Arch = strings.TrimSpace(string(m[1]))
		}
	}
	if exe, err := os.Executable(); err == nil {
		if real, err := filepath.EvalSymlinks(exe); err == nil {
			exe = real
		}
		bin := filepath.Dir(exe)
		if filepath.Base(bin) == "bin" && filepath.Base(filepath.Dir(bin)) == "segap" && !strings.HasPrefix(exe, "/usr/") {
			o.Storage = filepath.Dir(bin)
		}
	}
	return o
}

// Wait follows a started upgrade until its fetch is over (the CLI without the daemon: the fetch runs in this
// process, which must stay until the runner has the files).
func Wait(s system.System, o Options, max time.Duration) {
	if o.Elsewhere != nil {
		return
	}
	until := time.Now().Add(max)
	for time.Now().Before(until) {
		data, err := s.ReadFile(o.fetchPath())
		var f Fetch
		if err != nil || json.Unmarshal(data, &f) != nil || f.Phase != "fetching" {
			return
		}
		time.Sleep(time.Second)
	}
}
