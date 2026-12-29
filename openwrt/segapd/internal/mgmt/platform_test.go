package mgmt

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
)

func TestAnotherPlatformsAnswers(t *testing.T) {
	h, f := routerHost(t)
	f.Queries["df -Pk /"] = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/root 30000000 1 20000000 1% /\n"
	f.Queries["df -Pk /var/lib/segap"] = f.Queries["df -Pk /"]
	h.Platform = &Platform{
		Device:    func() Device { return Device{Name: "pi", Model: "Raspberry Pi 5", MAC: "02:00:00:00:00:01"} },
		SystemLog: func(int) ([]string, error) { return []string{"hostapd: one", "sshd: two", "hostapd: three"}, nil },
		IsUplink:  func(i render.Iface) bool { return i.Default },
		DiskPath:  "/", BlobDir: "/var/lib/segap/blobs",
	}
	if d := h.Device(); d.Model != "Raspberry Pi 5" {
		t.Fatalf("%+v", d)
	}
	if out, err := h.SystemLog("radio", 1); err != nil || out != "hostapd: three" {
		t.Fatalf("%q %v", out, err)
	}
	if b := h.Snapshot(false); b.Router.FlashFreeKB == nil || *b.Router.FlashFreeKB != 20000000 {
		t.Fatalf("%+v", b.Router)
	}
	if dir, err := h.BlobDir(8<<20, nil); err != nil || dir != "/var/lib/segap/blobs" || len(h.BlobDirs()) != 1 {
		t.Fatalf("%s %v", dir, err)
	}
	for _, i := range []render.Iface{{Name: "eth0", Default: true, Up: true}, {Name: "wan"}} {
		if got := uplinks([]render.Iface{i}, h.Platform.IsUplink); (len(got) == 1) != i.Default {
			t.Fatalf("%s: %+v", i.Name, got)
		}
	}
}

func TestCapsAndSuspendedNetworksOnlyWhereSet(t *testing.T) {
	if s := string(hello(1, Device{}, "1", "", []string{"config", "linux"})); !strings.Contains(s, `"caps":["config","linux"]`) {
		t.Fatal(s)
	}
	seg := true
	b := BuildTel(TelInputs{UptimeS: -1, MemMB: -1, FlashKB: -1, Status: status.Status{State: "running",
		Suspended: map[string]string{"g2": "it overlaps eth0"}, Radios: []status.Radio{{Radio: "radio0", Band: "2g", Segmented: &seg}}}})
	data, _ := json.Marshal(b)
	if !strings.Contains(string(data), `"suspended":[{"group":"g2","reason":"it overlaps eth0"}]`) || !strings.Contains(string(data), `"segmented":true`) {
		t.Fatalf("%s", data)
	}
	data, _ = json.Marshal(BuildTel(TelInputs{Status: status.Status{State: "running", Radios: []status.Radio{{Radio: "radio0", Band: "2g"}}}}))
	if strings.Contains(string(data), "suspended") || strings.Contains(string(data), "segmented") {
		t.Fatalf("%s", data)
	}
}
