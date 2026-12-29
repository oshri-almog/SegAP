package wifi

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestRealHostapd talks to a real hostapd, which needs root and an interface but no radio: with driver=wired it has
// the same control socket, and NEW_STA makes devices for the list. Run it in a debian:trixie container:
//
//	ip link add dum0 type dummy; SEGAP_HOSTAPD=/usr/sbin/hostapd SEGAP_HOSTAPD_IF=dum0 ./wifi.test -test.run RealHostapd -test.v
func TestRealHostapd(t *testing.T) {
	prog, ifname := os.Getenv("SEGAP_HOSTAPD"), os.Getenv("SEGAP_HOSTAPD_IF")
	if prog == "" || ifname == "" {
		t.Skip("SEGAP_HOSTAPD and SEGAP_HOSTAPD_IF aren't set")
	}
	dir, err := os.MkdirTemp("", "h")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	psk := filepath.Join(dir, "psk")
	write := func(file, text string) {
		if err := os.WriteFile(file, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(psk, "vlanid=1 00:00:00:00:00:00 "+pwA+"\nkeyid=g2 vlanid=2 00:00:00:00:00:00 "+pwB+"\n")
	write(dir+"/conf", "interface="+ifname+"\ndriver=wired\nctrl_interface="+dir+"/ctl\nssid=test\nwpa=2\nwpa_key_mgmt=WPA-PSK\n"+
		"rsn_pairwise=CCMP\nwpa_psk_file="+psk+"\n")
	cmd := exec.Command(prog, dir+"/conf")
	var out strings.Builder
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		if o := out.String(); t.Failed() {
			t.Log(o[:min(len(o), 3000)])
		}
	}()
	var mu sync.Mutex
	var events []string
	var c *ctrl
	eventually(t, "the socket", func() bool {
		c, err = dialCtrl(dir+"/ctl/"+ifname, dir, ifname, func(e string) { mu.Lock(); events = append(events, e); mu.Unlock() })
		return err == nil
	})
	defer func() { c.close() }()
	l := DefaultLimits()
	ok := func(cmd string) {
		t.Helper()
		if err := c.do(cmd, l.Command); err != nil {
			t.Errorf("%s: %v", cmd, err)
		}
	}
	ok("ATTACH")
	ok("DETACH")
	if err := c.do("DETACH", l.Command); !errors.Is(err, errRefused) {
		t.Error("a second DETACH: ", err)
	}
	ok("ATTACH")
	ok("SET track_sta_max_num 32")
	text, err := c.ask("STATUS", l.Command)
	kv, _, _ := kvLines(text)
	t.Logf("state %q, %v; its answer has %d bytes", kv["state"], err, len(text))
	if kv["state"] != "ENABLED" {
		t.Error(text)
	}
	if r, err := c.ask("TRACK_STA_LIST", l.Command); err != nil || r != "" {
		t.Errorf("%q %v", r, err)
	}
	if list, err := walk(c, l); err != nil || len(list) != 0 {
		t.Errorf("an empty list: %v %v", list, err)
	}
	if r, err := c.ask("STA-NEXT "+devA, l.Command); err != nil || strings.TrimSpace(r) != "FAIL" {
		t.Errorf("after a device that isn't there: %q %v", r, err)
	}
	const n = 300
	for i := 0; i < n; i++ {
		ok(fmt.Sprintf("NEW_STA 02:00:00:00:%02x:%02x", i>>8, i&255))
	}
	list, err := walk(c, l)
	if err != nil || len(list) != n {
		t.Fatalf("%d devices, %v", len(list), err)
	}
	text, _ = c.ask("STA "+list[7].MAC, l.Command)
	t.Logf("one device:\n%s", text)
	// With debug messages as events, every command's answer comes after an event.
	ok("LEVEL 1")
	for _, s := range list[:50] {
		ok("DEAUTHENTICATE " + s.MAC)
	}
	ok("RELOAD_WPA_PSK")
	write(psk, "vlanid=1 00:00:00:00:00:00 short\n")
	if err := c.do("RELOAD_WPA_PSK", l.Command); !errors.Is(err, errRefused) {
		t.Error("a bad list: ", err)
	}
	ok("DISABLE")
	seen := func(name string) bool {
		mu.Lock()
		defer mu.Unlock()
		return slices.ContainsFunc(events, func(e string) bool { return strings.HasPrefix(e, name) })
	}
	eventually(t, "the event of DISABLE", func() bool { return seen("AP-DISABLED") })
	mu.Lock()
	t.Logf("%d events, for example %q", len(events), events[:min(len(events), 3)])
	if len(events) < 50 {
		t.Error("too few")
	}
	mu.Unlock()

	_ = cmd.Process.Kill()
	_ = cmd.Wait()
	begun := time.Now()
	if _, err := c.ask("STATUS", l.Command); !errors.Is(err, errGone) {
		t.Errorf("a killed hostapd: %v after %v", err, time.Since(begun))
	}
	if _, err := dialCtrl(dir+"/ctl/"+ifname, dir, ifname, nil); !errors.Is(err, errGone) {
		t.Error(err)
	}
}
