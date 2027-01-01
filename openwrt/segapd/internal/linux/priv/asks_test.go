package priv_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/api"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/debup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/priv"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/remoteup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// asks is a System without root's rights that only notes what it asks the helper.
type asks struct {
	*system.Fake
	answers map[string]string
}

func (asks) AsksRoot() {}

func newAsks(answers map[string]string) asks {
	a := asks{system.NewFake(), answers}
	a.OnQuery = func(argv []string) (string, bool) {
		if argv[0] != platform.RootHelper {
			return "", false
		}
		a.Calls = append(a.Calls, strings.Join(argv, " "))
		out, ok := answers[argv[1]]
		return out, ok
	}
	return a
}

func TestTheUsbPortIsChangedByRoot(t *testing.T) {
	s := newAsks(map[string]string{platform.ActPortSet: `{"pending":{"from":"off","to":"lan","secondsLeft":180,"newAddress":"192.168.180.1"}}`})
	call := api.New(s, nil)
	res, ok, err := call("usb_port_set", json.RawMessage(`{"config":{"role":"lan"}}`))
	if set, is := res.(api.UsbPortSet); !ok || err != nil || !is || set.Pending == nil || set.Pending.To != "lan" {
		t.Errorf("%+v %v %v", res, ok, err)
	}
	for _, m := range []string{"usb_port_keep", "usb_port_revert"} {
		if _, ok, err := call(m, nil); !ok || err != nil {
			t.Errorf("%s: %v %v", m, ok, err)
		}
	}
	want := []string{`segap-root usbport_set {"config":{"role":"lan"}}`, "segap-root usbport_keep", "segap-root usbport_revert"}
	if !slices.Equal(s.Calls, want) {
		t.Errorf("%q", s.Calls)
	}
	if _, ok, err := call("usb_port_set", json.RawMessage(`{}`)); !ok || err == nil {
		t.Error("without settings")
	}
	if _, ok, err := call("usb_port_get", nil); !ok || err != nil || len(s.Calls) != 3 {
		t.Errorf("looking asks nobody: %v %q", err, s.Calls)
	}
}

func TestAnUpgradeIsRoots(t *testing.T) {
	s := newAsks(map[string]string{platform.ActUpgrade: `{"phase":"fetching","version":"0.9.9-1","from":"0.9.5-1"}`, platform.ActUpgrading: `{"running":true,"result":{"ok":true,"from":"x"}}`})
	o := debup.Options(s, "0.9.5-1")
	f, err := remoteup.Start(s, o, "0.9.9-1", "")
	if err != nil || f.Version != "0.9.9-1" || f.Phase != "fetching" {
		t.Errorf("%+v %v", f, err)
	}
	if st := remoteup.Status(s, o); st["running"] != true || fmt.Sprintf("%s", st["result"]) != `{"ok":true,"from":"x"}` {
		t.Errorf("%v", st)
	}
	remoteup.Wait(s, o, time.Hour)
	if _, err := remoteup.Start(s, o, "0.9.9-1", "https://example.org/x"); err == nil {
		t.Error("from elsewhere")
	}
	if want := []string{`segap-root upgrade {"version":"0.9.9-1"}`, "segap-root upgrade_status"}; !slices.Equal(s.Calls, want) {
		t.Errorf("%q", s.Calls)
	}
	delete(s.answers, platform.ActUpgrading)
	if st := remoteup.Status(s, o); st["running"] != false || st["error"] == nil {
		t.Errorf("no helper: %v", st)
	}
	if debup.Options(system.NewFake(), "0.9.5-1").Elsewhere != nil {
		t.Error("root asks somebody else")
	}
}

// closedTty is a console that can be opened only after the helper gave it to segapduser.
type closedTty struct{ s asks }

func (c closedTty) Talk(tty, line string, _ time.Duration, _ func(string) bool) (string, error) {
	if len(c.s.Calls) == 0 {
		return "", fmt.Errorf("/dev/%s: %w", tty, fs.ErrPermission)
	}
	return "OK " + line, nil
}

func TestABoardsConsole(t *testing.T) {
	s := newAsks(nil)
	c := priv.Console{Console: closedTty{s}, Sys: s}
	if out, err := c.Talk("ttyACM0", "status", time.Second, nil); err != nil || out != "OK status" {
		t.Errorf("%q %v", out, err)
	}
	if len(s.Calls) != 1 || !strings.Contains(s.Calls[0], "ttyACM0") {
		t.Errorf("%q", s.Calls)
	}
	s = newAsks(nil)
	s.Fail[platform.RootHelper] = errors.New("it isn't a board's")
	if _, err := (priv.Console{Console: closedTty{s}, Sys: s}).Talk("ttyACM1", "x", 0, nil); err == nil || !strings.Contains(err.Error(), "board's") {
		t.Error(err)
	}
}
