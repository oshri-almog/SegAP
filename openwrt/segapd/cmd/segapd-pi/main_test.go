package main

import (
	"encoding/json"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func TestWatchdogTellsSystemd(t *testing.T) {
	if watchdog("") != nil {
		t.Fatal("a sign of life without a service manager")
	}
	name := filepath.Join(t.TempDir(), "notify")
	l, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: name, Net: "unixgram"})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	alive := watchdog(name)
	for range 2 {
		alive()
		buf := make([]byte, 100)
		_ = l.SetReadDeadline(time.Now().Add(5 * time.Second))
		n, err := l.Read(buf)
		if err != nil || string(buf[:n]) != "WATCHDOG=1" {
			t.Fatalf("%q %v", buf[:n], err)
		}
	}
}

// After a crash the access points must stay on.
func TestCrashed(t *testing.T) {
	for result, want := range map[string]bool{"": false, "success": false, "signal": true, "exit-code": true, "watchdog": true, "core-dump": true} {
		if crashed(result) != want {
			t.Errorf("%q: %v", result, !want)
		}
	}
}

// The upgrade's rules come before the daemon's own handlers, and the other methods still get through.
func TestExtraMethods(t *testing.T) {
	defer func(v string) { version = v }(version)
	version = "0.9.3-1"
	extra := newApp().Extra(system.NewFake(), nil)
	_, ok, err := extra("upgrade_release", json.RawMessage(`{"version":"0.9.2-1"}`))
	if !ok || err == nil || !strings.Contains(err.Error(), "older") {
		t.Errorf("older version: %v %v", ok, err)
	}
	if _, ok, _ := extra("upgrade_release", json.RawMessage(`{"version":"0.9.4-1"}`)); ok {
		t.Error("a newer version doesn't reach the daemon's handler")
	}
	if _, ok, _ := extra("net_info", nil); !ok {
		t.Error("net_info isn't answered")
	}
	if res, ok, err := extra("logs_before", nil); !ok || err != nil || res == nil {
		t.Errorf("logs_before: %v %v %v", res, ok, err)
	}
}
