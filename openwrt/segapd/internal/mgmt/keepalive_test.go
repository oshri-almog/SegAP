package mgmt

import (
	"context"
	"strings"
	"testing"
	"time"
)

// The keepalive: a ping every PingEvery keeps a quiet connection alive; no frame for SilentAfter means it is dead
// (the router's Tailscale restarted under it), and the next attempt is made at once, not after the backoff.
func TestKeepalivePingsAndASilentConnectionReconnectsAtOnce(t *testing.T) {
	const silentAfter = 400 * time.Millisecond
	fs := newFakeServer(t, false)
	logs := &logCapture{}
	a, _ := newAgent(newFakeHost(), logs, &Dialer{Timeout: 5 * time.Second})
	a.PingEvery, a.SilentAfter = 100*time.Millisecond, silentAfter
	if _, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "K7Q2-M9XD-4H"}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.Run(ctx)
	welcome := []byte(`{"t":"welcome","deviceId":"dev-1","name":"r","telemetry":{"intervalS":3600,"watchIntervalS":5}}`)

	// The server only answers (pongs): the agent's pings keep the connection alive well past silentAfter.
	c := fs.next(t)
	read(t, c, "hello", nil)
	_ = c.WriteText(welcome)
	go func() {
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	}()
	select {
	case <-fs.conns:
		t.Fatalf("reconnected although the pings were answered: %+v", a.Status())
	case <-time.After(4 * silentAfter):
	}
	if st := a.Status(); st.Phase != PhaseConnected {
		t.Fatalf("%+v", st)
	}

	// The server goes quiet (no pong, nothing): dead after silentAfter, and the next connection comes at once
	// (the backoff would wait at least 1.6 s: the first wait is 2 s, jitter -20 %).
	c.CloseNow()
	c2 := fs.next(t)
	read(t, c2, "hello", nil)
	_ = c2.WriteText(welcome)
	waitFor(t, "connected", func() bool { return a.Status().Phase == PhaseConnected })
	start := time.Now()
	var c3 *Conn
	select {
	case c3 = <-fs.conns:
	case <-time.After(10 * time.Second):
		t.Fatalf("no reconnect: %+v", a.Status())
	}
	took := time.Since(start)
	if took < silentAfter-50*time.Millisecond || took > silentAfter+time.Second {
		t.Fatalf("reconnected after %s (silent after %s)", took, silentAfter)
	}
	c3.CloseNow()
	if !strings.Contains(logs.text(), "The connection went silent") {
		t.Fatalf("logs:\n%s", logs.text())
	}
}

// Before GL's tethering is handed back (it restarts the Tailscale the connection runs over), the server is told.
func TestNotifyTellsTheServerOfTheReconnect(t *testing.T) {
	fs := newFakeServer(t, false)
	a, _ := newAgent(newFakeHost(), &logCapture{}, &Dialer{Timeout: 5 * time.Second})
	a.Notify("router.reconnecting", map[string]any{"reason": "tethering"}) // not connected: nothing, no panic
	if _, err := a.Enroll(EnrollParams{ServerURL: fs.srv.URL, Code: "K7Q2-M9XD-4H"}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.Run(ctx)
	c := fs.next(t)
	read(t, c, "hello", nil)
	_ = c.WriteText([]byte(`{"t":"welcome","deviceId":"dev-1","name":"r","telemetry":{"intervalS":3600,"watchIntervalS":5}}`))
	waitFor(t, "connected", func() bool { return a.Status().Phase == PhaseConnected })
	a.Notify("router.reconnecting", map[string]any{"reason": "tethering", "expectedS": 60})
	for {
		m := read(t, c, "evt", nil)
		if m["kind"] == "router.reconnecting" {
			if d, _ := m["data"].(map[string]any); d["reason"] != "tethering" || d["expectedS"] != 60.0 {
				t.Fatalf("%v", m)
			}
			return
		}
	}
}
