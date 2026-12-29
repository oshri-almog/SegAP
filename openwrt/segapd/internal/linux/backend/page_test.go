package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/daemon"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/api"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/gate"
)

// page is a logged-in browser: the gate, the daemon's methods and the controller are the real ones.
type page struct {
	p *pi
	g *gate.Gate
}

func (p *pi) page() *page {
	d := &daemon.Daemon{Ctl: p.c, Log: daemon.NewLogBuf(10), Extra: api.New(p, p.c)}
	return &page{p, gate.New(gate.Options{Keep: p.c.ConfirmID, Handle: func(m string, in json.RawMessage) (any, error) {
		return d.Handle(daemon.Request{Method: m, Params: in})
	}})}
}

// call returns the answer, or the refusal's code.
func (b *page) call(method string, args map[string]any) (map[string]any, string) {
	b.p.t.Helper()
	if args == nil {
		args = map[string]any{}
	}
	in, _ := json.Marshal(args)
	out, refused := b.g.Call(context.Background(), method, in)
	if refused != nil {
		b.p.t.Logf("%s: %s: %s", method, refused.Code, refused.Message)
		return nil, refused.Code
	}
	var tree map[string]any
	if err := json.Unmarshal(out, &tree); err != nil {
		b.p.t.Fatalf("%s: %v", method, err)
	}
	return tree, ""
}

func (b *page) must(method string, args map[string]any) map[string]any {
	b.p.t.Helper()
	out, code := b.call(method, args)
	if code != "" {
		b.p.t.Fatalf("%s: %s", method, code)
	}
	return out
}

// settle waits as the page does after a change (server/pi-web/src/draft.tsx), and keeps it.
func (b *page) settle(id any) {
	b.p.t.Helper()
	st := b.must("status", nil)
	pend, _ := st["pending"].(map[string]any)
	if pend == nil || pend["id"] != id || pend["confirmed"] != false || st["state"] != "running" || st["error"] != nil {
		b.p.t.Fatalf("the page would not keep it: state %v, error %v, pending %v (want %v)", st["state"], st["error"], pend, id)
	}
	if err := b.g.Keep(context.Background(), fmt.Sprint(id)); err != nil {
		b.p.t.Fatal(err)
	}
	st = b.must("status", nil)
	if pend, _ = st["pending"].(map[string]any); pend == nil || pend["confirmed"] != true {
		b.p.t.Fatalf("after keep: %v", st["pending"])
	}
}

// What the web page does on a new device, with everything behind it but the login: first steps, a change, one that can't be
// made at once, a conflict, a way back, stop and start.
func TestTheWebPage(t *testing.T) {
	wide := dual()
	wide.Widths = map[string][]int{"2g": {20, 40}, "5g": {20, 40, 80}}
	p := newPi(t, wide, only2g()).daemon()
	p.c.Init()
	b := p.page()

	// First steps: the default networks, with the passwords masked.
	was := b.must("config_get", nil)
	conf := was["config"].(map[string]any)
	first := conf["groups"].([]any)[0].(map[string]any)
	if first["password"] != gate.Mask {
		t.Fatalf("a password: %v", first["password"])
	}
	info := b.must("platform_get", nil)
	if r := info["radios"].([]any); len(r) != 2 || info["platform"].(map[string]any)["country"] != "" || !strings.Contains(fmt.Sprint(info["countries"]), "US") {
		t.Fatalf("%v", info)
	}
	conf["ssid"], conf["bands"] = "Test", []string{"5g"}
	own := map[string]any{"country": "US", "radios": map[string]any{}}
	if v := b.must("validate", map[string]any{"config": conf, "platform": own}); v["ok"] != true {
		t.Fatalf("%v", v)
	}
	a := b.must("apply", map[string]any{"config": conf, "platform": own, "baseRev": was["rev"]})
	if a["ok"] != true || a["token"] != nil {
		t.Fatalf("%v", a)
	}
	p.up("5g")
	info = b.must("platform_get", nil)
	if w := fmt.Sprint(info["radios"].([]any)[0].(map[string]any)["widths"]); !strings.Contains(w, "5g:[20 40 80]") {
		t.Errorf("widths: %s", w)
	}
	b.settle(a["id"])

	// The connection check goes on: another change has to wait, also a link.
	now := b.must("config_get", nil)
	if now["rev"] != a["rev"] || now["applied"] != true {
		t.Errorf("revision %v, applied %v", now["rev"], now["applied"])
	}
	conf = now["config"].(map[string]any)
	conf["groups"].([]any)[0].(map[string]any)["name"] = "Family"
	if _, code := b.call("apply", map[string]any{"config": conf, "baseRev": now["rev"]}); code != gate.CodeBusy {
		t.Errorf("while the connection is checked: %q", code)
	}
	link := map[string]any{"id": "l1", "name": "Board", "serial": "S1", "mode": "PHONE_ROUTER", "enabled": true, "gateway": "192.168.90.1", "prefix": 24}
	if _, code := b.call("usb_link_save", map[string]any{"link": link}); code != gate.CodeBusy {
		t.Errorf("a link while the connection is checked: %q", code)
	}
	p.sleep(160 * time.Second)
	p.run(5)
	if st := b.must("status", nil); st["pending"] != nil || len(st["warnings"].([]any)) != 0 {
		t.Fatalf("%v %v", st["pending"], st["warnings"])
	}

	// Now it goes; the masks keep the passwords.
	secret := b.must("secret_get", map[string]any{"kind": "network", "id": "g1"})["secret"].(string)
	a = b.must("apply", map[string]any{"config": conf, "baseRev": now["rev"]})
	if _, code := b.call("usb_link_save", map[string]any{"link": link}); code != gate.CodeBusy {
		t.Errorf("a link while a change waits: %q", code)
	}
	if _, code := b.call("apply", map[string]any{"config": conf, "platform": own, "baseRev": a["rev"]}); code != gate.CodeBusy {
		t.Errorf("a country while a change waits: %q", code)
	}
	if s := b.must("secret_get", map[string]any{"kind": "network", "id": "g1"})["secret"]; s != secret || !strings.Contains(p.file("/etc/segap/config.json"), "Family") {
		t.Error("the password or the name")
	}
	if _, code := b.call("apply", map[string]any{"config": conf, "baseRev": now["rev"]}); code != gate.CodeConflict {
		t.Errorf("from the old settings: %q", code)
	}
	b.must("rollback", nil)
	if err := b.g.Keep(context.Background(), fmt.Sprint(a["id"])); err == nil || err.Code != gate.CodeTooLate {
		t.Errorf("keep after the way back: %v", err)
	}
	if n := b.must("config_get", nil); n["rev"] != now["rev"] {
		t.Error("not the old settings")
	}
	p.up("5g")

	b.must("stop", nil)
	if st := b.must("status", nil); st["state"] != "stopped" || st["error"] != nil {
		t.Errorf("%v %v", st["state"], st["error"])
	}
	p.down("5g")
	b.must("start", nil)
	if st := b.must("status", nil); st["state"] != "running" || st["error"] != nil {
		t.Errorf("%v %v", st["state"], st["error"])
	}
	p.up("5g")
	b.must("stop", nil)
}

// The web page moved to another port, and segapd was started again beside running access points: they stay, and the new port
// is closed to SegAP's networks.
func TestAnotherPortForTheWebPage(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1), us)
	h := p.up("5g")
	p.gui = 9443
	p.daemon()
	p.c.Init()
	p.run(3)
	if fw := p.nft["inet sgfw"]; !strings.Contains(fw, "tcp dport { 22, 9443 }") {
		t.Error(fw)
	}
	if p.up("5g", g1.pw) != h {
		t.Error("the access point was started again")
	}
}
