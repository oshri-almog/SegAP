package users

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/roothelper"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
)

const record = "00112233445566778899aabbccddeeff"

// Made up: the form of a hash, of no password.
var hash = "$6$rounds=5000$fakeSaltfakeSalt$" + strings.Repeat("x", 85) + "/"

// helper is a made-up root helper: it gives every request the same answer ("": none at all).
type helper struct {
	mu     sync.Mutex
	answer string
	asked  []string
}

func newHelper(t *testing.T) (*helper, Accounts, *[]string) {
	t.Helper()
	h := &helper{}
	path := t.TempDir() + "/helper.sock"
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				line, _ := bufio.NewReader(c).ReadString('\n')
				h.mu.Lock()
				h.asked = append(h.asked, line)
				answer := h.answer
				h.mu.Unlock()
				if answer != "" {
					fmt.Fprintln(c, answer)
					c.Close()
				}
			}()
		}
	}()
	logs := &[]string{}
	return h, Accounts{Helper: roothelper.Client{Path: path}, Logf: func(f string, a ...any) { *logs = append(*logs, fmt.Sprintf(f, a...)) }}, logs
}

func (h *helper) says(v any) {
	data, _ := json.Marshal(v)
	h.mu.Lock()
	h.answer = string(data)
	h.mu.Unlock()
}

func (h *helper) refuses(code string) {
	h.says(map[string]any{"error": roothelper.Error{Code: code, Message: "about " + code}})
}

func report(server bool) map[string]any {
	return map[string]any{"result": roothelper.Report{Record: record, Server: server, Users: map[string]roothelper.Account{
		roothelper.Segapd:  {State: roothelper.StateSet, N: 7, By: roothelper.ByServer, At: 1765300000000, Op: "op-7"},
		roothelper.Manager: {State: roothelper.StateMissing},
	}}}
}

func TestWhatTheHelperReports(t *testing.T) {
	h, a, _ := newHelper(t)
	h.says(report(true))
	want := mgmt.LinuxUsers{Record: record, Segapd: mgmt.LinuxUser{State: "set", N: 7, By: "server", At: 1765300000000, Op: "op-7"},
		Mgmt: mgmt.LinuxUser{State: "missing"}}
	if got := a.LinuxUsers(); got != want {
		t.Errorf("%+v", got)
	}
	h.says(report(false))
	want.Segapd.Refused, want.Mgmt.Refused = mgmt.RefusedOff, mgmt.RefusedOff
	if got := a.LinuxUsers(); got != want {
		t.Errorf("switched off: %+v", got)
	}
	// It answers, but can't read its record; then nobody answers at all.
	down := mgmt.LinuxUser{Refused: mgmt.RefusedHelper}
	h.refuses(roothelper.CodeFailed)
	if got := a.LinuxUsers(); got != (mgmt.LinuxUsers{Segapd: down, Mgmt: down}) {
		t.Errorf("a helper that fails: %+v", got)
	}
	a.Helper.Path += ".gone"
	if got := a.LinuxUsers(); got != (mgmt.LinuxUsers{Segapd: down, Mgmt: down}) {
		t.Errorf("no helper: %+v", got)
	}
}

func TestSetAsksForTheStateTheRequestNames(t *testing.T) {
	h, a, logs := newHelper(t)
	h.says(report(true))
	p := mgmt.LinuxPasswd{User: mgmt.UserSegapd, Hash: hash, Op: "op-7", Record: record, IfN: 6}
	soon := func() time.Time { return time.Now().Add(5 * time.Second) }
	if err := a.SetLinuxPasswd(p, soon()); err != nil {
		t.Fatal(err)
	}
	var asked struct {
		Action string         `json:"action"`
		Params roothelper.Set `json:"params"`
	}
	if err := json.Unmarshal([]byte(h.asked[0]), &asked); err != nil || asked.Action != "password_set" ||
		asked.Params != (roothelper.Set{User: roothelper.Segapd, By: roothelper.ByServer, Hash: hash, Op: "op-7", Record: record, N: 6}) {
		t.Errorf("%+v %v", asked, err)
	}
	for code, want := range map[string]string{
		roothelper.CodeConflict: "", roothelper.CodeMissing: "", roothelper.CodeServerOff: mgmt.CodeForbidden,
		roothelper.CodeHash: mgmt.CodeInvalid, roothelper.CodeBusy: mgmt.CodeUnavailable, roothelper.CodeFailed: "not an OpError", roothelper.CodeOpen: "not an OpError",
	} {
		h.refuses(code)
		err := a.SetLinuxPasswd(p, soon())
		got := "not an OpError"
		var e *mgmt.OpError
		if errors.As(err, &e) {
			got = e.Code
		}
		if errors.Is(err, mgmt.ErrLinuxUserChanged) {
			got = ""
		}
		if err == nil || got != want {
			t.Errorf("%s: %v", code, err)
		}
	}
	if len(*logs) != 1 || (*logs)[0] != "mgmt: about open_account" {
		t.Errorf("%q", *logs)
	}
}

func TestSetEndsInTime(t *testing.T) {
	h, a, _ := newHelper(t)
	p := mgmt.LinuxPasswd{User: mgmt.UserSegapd, Hash: hash, Op: "op-7", Record: record, IfN: 6}
	start := time.Now()
	var e *mgmt.OpError
	if err := a.SetLinuxPasswd(p, start.Add(300*time.Millisecond)); !errors.As(err, &e) || e.Code != mgmt.CodeUnavailable || time.Since(start) > 4*time.Second {
		t.Errorf("a helper that doesn't answer: %v after %v", err, time.Since(start))
	}
	n := len(h.asked)
	if err := a.SetLinuxPasswd(p, time.Now().Add(-time.Second)); !errors.As(err, &e) || e.Code != mgmt.CodeTimeout || len(h.asked) != n {
		t.Errorf("too late: %v", err)
	}
	a.Helper.Path += ".gone"
	if err := a.SetLinuxPasswd(p, time.Now().Add(5*time.Second)); !errors.As(err, &e) || e.Code != mgmt.CodeUnavailable {
		t.Errorf("no helper: %v", err)
	}
}

// The daemon with the accounts still does all the rest that segapd's host does (mgmt looks for these by type).
func TestHostKeepsWhatItWraps(t *testing.T) {
	h := NewHost(&mgmt.RouterHost{}, t.Logf)
	if _, ok := h.(mgmt.LinuxUserHost); !ok {
		t.Error("no accounts")
	}
	if _, ok := h.(mgmt.Upgrader); !ok {
		t.Error("no upgrade")
	}
	if _, ok := h.(mgmt.BlobPlacer); !ok {
		t.Error("no place for images")
	}
}
