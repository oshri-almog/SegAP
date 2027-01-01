package api

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const testConfig = `{"ssid":"TestNet","groups":[
	{"id":"g1","name":"Home","password":"first-password","gateway":"192.168.10.1","prefix":24,"dhcpStart":"192.168.10.100","dhcpEnd":"192.168.10.200"},
	{"id":"g2","name":"Guest","password":"second-password","gateway":"192.168.20.1","prefix":24,"dhcpStart":"192.168.20.100","dhcpEnd":"192.168.20.200"}]}`

type handler = func(method string, p json.RawMessage) (any, bool, error)

// pi has one cable, one Wi-Fi radio that is the device's own, and a config with two networks.
func pi(t *testing.T) (*system.Fake, handler) {
	t.Helper()
	f := system.NewFake()
	f.Queries["ip -j -d addr show"] = `[{"ifindex":1,"ifname":"lo","flags":["LOOPBACK","UP","LOWER_UP"],"link_type":"loopback","address":"00:00:00:00:00:00",
		"addr_info":[{"family":"inet","local":"127.0.0.1","prefixlen":8}]},
		{"ifindex":2,"ifname":"eth0","flags":["UP","LOWER_UP"],"link_type":"ether","address":"00:00:5e:00:53:01","parentbus":"platform","parentdev":"x",
		"addr_info":[{"family":"inet","local":"192.168.50.7","prefixlen":24}]},
		{"ifindex":3,"ifname":"br-sg-g1","flags":["UP","LOWER_UP"],"link_type":"ether","address":"02:00:00:00:00:01","linkinfo":{"info_kind":"bridge"},
		"addr_info":[{"family":"inet","local":"192.168.10.1","prefixlen":24}]}]`
	f.Queries["ip -j -4 route show table main"] = `[{"dst":"default","gateway":"192.168.50.1","dev":"eth0","metric":100,"flags":[]}]`
	f.Files["/sys/class/ieee80211/phy0/macaddress"] = []byte("00:00:5e:00:53:02\n")
	f.Links["/sys/class/ieee80211/phy0/device/subsystem"] = "../bus/sdio"
	f.Queries["iw phy"] = "Wiphy phy0\n\twiphy index: 0\n\tBand 1:\n\t\tFrequencies:\n\t\t\t* 2412.0 MHz [1] (20.0 dBm)\n\tSupported interface modes:\n\t\t * AP\n"
	f.Queries["iw dev"] = "phy#0\n\tInterface wlan0\n\t\tifindex 4\n\t\tssid HomeNet\n\t\ttype managed\n"
	f.Files["/proc/sys/kernel/hostname"] = []byte("mypi\n")
	f.Files[platform.File] = []byte(`{"country":"DE","radios":{"2g":"00:00:5e:00:53:02"}}`)
	p := apply.DefaultPaths()
	f.Files[p.ConfigFile] = []byte(testConfig)
	return f, New(f, apply.NewController(f, p, nil))
}

func call(t *testing.T, h handler, method, params string) string {
	t.Helper()
	res, ok, err := h(method, json.RawMessage(params))
	if !ok || err != nil {
		t.Fatalf("%s: %v %v", method, ok, err)
	}
	data, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestNetInfo(t *testing.T) {
	f, h := pi(t)
	want := `{"hostname":"mypi","uplinks":[{"name":"eth0","up":true,"device":"eth0","gateway":"192.168.50.1","default":true,"addrs":["192.168.50.7/24"],"metric":100}],"subnets":["192.168.50.0/24"]}`
	if got := call(t, h, "net_info", ""); got != want {
		t.Fatal(got)
	}
	f.Queries["ip -j -4 route show table main"] = "[]"
	if got := call(t, h, "net_info", "{}"); !strings.Contains(got, `"uplinks":[]`) {
		t.Fatal(got)
	}
	delete(f.Queries, "ip -j -d addr show")
	if _, ok, err := h("net_info", nil); !ok || err == nil {
		t.Fatal("no error without ip")
	}
}

func TestPlatformGet(t *testing.T) {
	f, h := pi(t)
	got := call(t, h, "platform_get", "")
	for _, want := range []string{`"platform":{"country":"DE","radios":{"2g":"00:00:5e:00:53:02"}}`, `"inUse":"HomeNet"`, `"bands":{"2g":[1]}`, `"warnings":[]`, `"usb":[]`, `"DE",`} {
		if !strings.Contains(got, want) {
			t.Fatalf("no %s in %s", want, got)
		}
	}
	// It answers whatever is broken, with lists rather than null.
	f.Files[platform.File] = []byte(`{"country":`)
	f.Queries["iw phy"] = ""
	got = call(t, h, "platform_get", "")
	for _, want := range []string{`"platform":{"country":"","radios":{}}`, `"radios":[]`, "choose them again", "radios can't be read"} {
		if !strings.Contains(got, want) {
			t.Fatalf("no %s in %s", want, got)
		}
	}
	if strings.Contains(got, "null") || strings.Contains(got, "No Wi-Fi radio") {
		t.Fatal(got)
	}
	got = call(t, New(system.NewFake(), nil), "platform_get", "")
	if strings.Contains(got, "null") || !strings.Contains(got, "plug in a USB Wi-Fi adapter") {
		t.Fatal(got)
	}
	if len(f.Calls) != 0 {
		t.Fatalf("changed something: %v", f.Calls)
	}
}

func TestSecretGet(t *testing.T) {
	f, h := pi(t)
	if got := call(t, h, "secret_get", `{"kind":"network","id":"g2"}`); got != `{"secret":"second-password"}` {
		t.Fatal(got)
	}
	for _, bad := range []string{``, `null`, `{}`, `[]`, `"g1"`, `{"kind":"network"}`, `{"id":"g1"}`, `{"kind":"network","id":"g9"}`, `{"kind":"board","id":"g1"}`,
		`{"kind":"tailscale","id":"g1"}`, `{"kind":"network","id":["g1"]}`, `{"kind":"network","id":"g1","file":"/etc/shadow"}`} {
		res, ok, err := h("secret_get", json.RawMessage(bad))
		if !ok || err == nil || res != nil {
			t.Fatalf("%s: %v %v %v", bad, res, ok, err)
		}
		if strings.Contains(err.Error(), "password\"") || strings.Contains(err.Error(), "-password") {
			t.Fatalf("%s: %v", bad, err)
		}
	}
	f.Files[apply.DefaultPaths().ConfigFile] = []byte(`{"groups":[{"id":"g1","password":"first-password"`)
	if _, _, err := h("secret_get", json.RawMessage(`{"kind":"network","id":"g1"}`)); err == nil || strings.Contains(err.Error(), "first-password") {
		t.Fatal(err)
	}
	if len(f.Calls) != 0 {
		t.Fatalf("changed something: %v", f.Calls)
	}
}

func TestNothingSecretInTheOthers(t *testing.T) {
	_, h := pi(t)
	for _, m := range []string{"net_info", "platform_get"} {
		if got := call(t, h, m, `{"kind":"network","id":"g1"}`); strings.Contains(got, "-password") {
			t.Fatalf("%s: %s", m, got)
		}
	}
}

func TestOtherMethodsAreNotAnswered(t *testing.T) {
	_, h := pi(t)
	for _, m := range []string{"", "status", "secret_set", "net-info"} {
		if res, ok, err := h(m, nil); ok || res != nil || !errors.Is(err, nil) {
			t.Fatalf("%s: %v %v %v", m, res, ok, err)
		}
	}
}
