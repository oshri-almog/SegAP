package mgmt

import (
	"encoding/json"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The hello (and the enrollment) carry the router's LAN MAC as device.mac: the server names the router's Tailscale
// machines with its last four hex digits (server/NODE-NAMING.md).
func TestHelloCarriesTheLanMAC(t *testing.T) {
	f := system.NewFake()
	f.Dirs["/sys/class/net"] = []string{"br-lan", "br-sg-g1", "eth0"}
	f.Files["/sys/class/net/br-lan/address"] = []byte("0E:5E:A1:12:7C:33\n")
	f.Files["/sys/class/net/br-sg-g1/address"] = []byte("02:5e:aa:bb:cc:dd\n")
	f.Files["/proc/sys/kernel/hostname"] = []byte("GL-MT1300\n")
	h := &RouterHost{Sys: f}
	d := h.Device()
	if d.MAC != "0e:5e:a1:12:7c:33" {
		t.Fatalf("mac %q", d.MAC)
	}
	var m struct {
		Device map[string]any `json:"device"`
	}
	if err := json.Unmarshal(Hello(1, d, "0.9.1", ""), &m); err != nil || m.Device["mac"] != "0e:5e:a1:12:7c:33" || m.Device["platform"] != "openwrt" {
		t.Fatalf("%v %v", err, m.Device)
	}
	if o := deviceJSON(Device{Name: "r"}, "v", true); o["mac"] != nil {
		t.Fatalf("an unknown MAC is sent: %v", o)
	}
	if o := deviceJSON(d, "v", true); o["mac"] != "0e:5e:a1:12:7c:33" {
		t.Fatalf("enrollment %v", o)
	}
	// A router whose LAN isn't up yet at the first hello: the MAC is looked for again.
	f2 := system.NewFake()
	h2 := &RouterHost{Sys: f2}
	if h2.Device().MAC != "" {
		t.Fatal("a MAC from nowhere")
	}
	f2.Dirs["/sys/class/net"] = []string{"br-lan"}
	f2.Files["/sys/class/net/br-lan/address"] = []byte("0e:5e:a1:12:7c:33\n")
	if h2.Device().MAC != "0e:5e:a1:12:7c:33" {
		t.Fatal("not looked for again")
	}
}
