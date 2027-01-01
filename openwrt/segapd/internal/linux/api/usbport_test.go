package api

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func testPort() *usbport.Port {
	f := system.NewFake()
	f.Dirs["/sys/class/udc"] = []string{"a.usb"}
	f.Files["/proc/uptime"] = []byte("100.00 1.00\n")
	f.Files["/etc/machine-id"] = []byte("0123456789abcdef\n")
	f.Files["/usr/sbin/dnsmasq"] = nil
	f.Queries["ip -j -4 addr show"] = "[]"
	f.Queries["ip -j -4 route show table main"] = ""
	return usbport.New(f, nil)
}

func lockFor(n *int) func(time.Duration) (func(), error) {
	return func(time.Duration) (func(), error) { *n++; return func() { *n-- }, nil }
}

func TestUsbPort(t *testing.T) {
	p := testPort()
	locked := 0
	p.Lock = lockFor(&locked)
	call := func(method, params string) (string, error) {
		t.Helper()
		res, ok, err := usbPortOn(p, method, json.RawMessage(params))
		if !ok {
			t.Fatalf("%s is not answered", method)
		}
		data, _ := json.Marshal(res)
		return string(data), err
	}
	out, err := call("usb_port_get", "{}")
	const want = `{"supported":true,"reason":"","hint":"","config":{"role":"off","lan":{"ip":"","offerGateway":true,"internet":true,` +
		`"homeNetwork":true,"homeRoute":false,"canReach":[]},"wan":{"dhcp":true,"ip":"","prefix":24,"gateway":"","dns1":"","dns2":"","prefer":"last"},` +
		`"manage":true,"hostMaySwitch":true},"state":{"role":"off","address":"","prefix":0,"hostName":"","hostAddress":"","link":"never",` +
		`"sshOnly":false,"internet":"none","notice":"The USB port is not running."},"pending":null}`
	if err != nil || out != want {
		t.Errorf("%v\n%s", err, out)
	}
	for _, bad := range []string{"", "{}", `{"config":null}`, `{"config":{"role":"x"}}`, `{"config":{"nope":1}}`} {
		if _, err := call("usb_port_set", bad); err == nil {
			t.Errorf("%s is taken", bad)
		}
	}
	if out, err = call("usb_port_set", `{"config":{"hostMaySwitch":false}}`); err != nil || out != `{"pending":null}` {
		t.Error(out, err)
	}
	if out, err = call("usb_port_set", `{"config":{"role":"lan"}}`); err != nil ||
		!strings.HasPrefix(out, `{"pending":{"from":"off","to":"lan","secondsLeft":182,"newAddress":"192.168.`) {
		t.Error(out, err)
	}
	if _, err = call("usb_port_keep", "{}"); err == nil {
		t.Error("kept before it was made")
	}
	if out, err = call("usb_port_revert", "{}"); err != nil || out != "{}" {
		t.Error(out, err)
	}
	if locked != 0 {
		t.Error("the lock is not given back")
	}
	if _, ok, _ := usbPortOn(p, "platform_get", nil); ok {
		t.Error("answered another method")
	}
}
