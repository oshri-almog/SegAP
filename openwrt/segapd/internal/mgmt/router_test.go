package mgmt

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// routerHost is RouterHost over a real controller on the fake router (the MT1300's sysinfo).
func routerHost(t *testing.T) (*RouterHost, *system.Fake) {
	t.Helper()
	si, err := render.LoadSysInfo(filepath.Join("..", "..", "testdata", "golden", "one-group-2g", "sysinfo.json"))
	if err != nil {
		t.Fatal(err)
	}
	f := system.NewFake()
	f.SeedFromSysInfo(si)
	f.Files["/proc/sys/kernel/hostname"] = []byte("GL-MT1300\n")
	f.Files["/tmp/sysinfo/model"] = []byte("GL.iNet GL-MT1300\n")
	f.Files["/etc/openwrt_release"] = []byte("DISTRIB_ID='OpenWrt'\nDISTRIB_RELEASE='22.03.4'\nDISTRIB_REVISION='r20123-38ccc47687'\n" +
		"DISTRIB_TARGET='ramips/mt7621'\nDISTRIB_ARCH='mipsel_24kc'\nDISTRIB_DESCRIPTION='OpenWrt 22.03.4 r20123-38ccc47687'\n")
	f.Files["/etc/glversion"] = []byte("4.3.31\n")
	f.Files["/proc/uptime"] = []byte("302400.55 1000.00\n")
	f.Files["/proc/meminfo"] = []byte("MemTotal: 245000 kB\nMemAvailable:  145408 kB\nSwapTotal: 524284 kB\nSwapFree: 524284 kB\n")
	f.Queries["df -Pk /overlay"] = "Filesystem 1024-blocks Used Available Capacity Mounted on\noverlayfs:/overlay 7000 3888 3112 56% /overlay\n"
	f.Queries["ubus call network.interface dump"] = `{"interface":[{"interface":"lan","up":true,"l3_device":"br-lan","ipv4-address":[{"address":"192.168.8.1","mask":24}],"route":[]},` +
		`{"interface":"wan","up":true,"l3_device":"eth0.2","ipv4-address":[{"address":"192.168.1.23","mask":24}],"route":[{"target":"0.0.0.0","mask":0,"nexthop":"192.168.1.1","metric":10}]}]}`
	f.Queries["logread"] = "Mon Dec 22 10:00:00 2026 daemon.notice hostapd: segap-2g: interface state ENABLED->ENABLED\n" +
		"Mon Dec 22 10:00:01 2026 kern.info kernel: [ 12.3] cdc_ncm 1-1:1.0 usb0: register 'cdc_ncm'\n" +
		"Mon Dec 22 10:00:02 2026 daemon.info dnsmasq[1]: read /etc/hosts\n"
	ctl := apply.NewController(f, apply.DefaultPaths(), t.Logf)
	ctl.Collect = func() (*render.SysInfo, error) {
		data, _ := json.Marshal(si)
		var cp render.SysInfo
		_ = json.Unmarshal(data, &cp)
		return &cp, nil
	}
	ctl.Uptime = func() float64 { return 100 }
	ctl.BootID = func() string { return "boot-1" }
	ctl.Init()
	return &RouterHost{Ctl: ctl, Sys: f, Log: func(int) []string { return []string{"segapd: a line"} }}, f
}

func TestRouterHostDevice(t *testing.T) {
	h, _ := routerHost(t)
	d := h.Device()
	if d.Name != "GL-MT1300" || d.Model != "GL.iNet GL-MT1300" || d.OS != "OpenWrt 22.03.4 r20123-38ccc47687 / GL 4.3.31" || d.Arch != "mipsel_24kc" {
		t.Fatalf("%+v", d)
	}
}

func TestRouterHostConfigAndStartStop(t *testing.T) {
	h, f := routerHost(t)
	cfg, rev, err := h.Config()
	if err != nil || rev != h.ConfigRev() || !strings.Contains(string(cfg), `"ssid": "SegAP"`) {
		t.Fatal(rev, err)
	}
	if s, _ := h.EngineState(); s != "STOPPED" {
		t.Fatal(s)
	}
	// Stopped: saved only, applied (nothing on the air differs), no rollback to confirm.
	next := strings.Replace(string(cfg), `"ssid": "SegAP"`, `"ssid": "Depot"`, 1)
	res, err := h.PutConfig(json.RawMessage(next), rev)
	if err != nil || !res.Applied || res.Token != "" || f.Files["/etc/segap/stopped"] == nil {
		t.Fatal(res, err)
	}
	if state, err := h.Start(); err != nil || state != "RUNNING" {
		t.Fatal(state, err)
	}
	// Running: applied with the rollback armed; the agent confirms it.
	res, err = h.SetNetworkEnabled("g2", false)
	if err != nil || res.Token == "" || !res.Applied {
		t.Fatal(res, err)
	}
	if err := h.Confirm(res.Token); err != nil {
		t.Fatal(err)
	}
	if state, err := h.Stop(); err != nil || state != "STOPPED" {
		t.Fatal(state, err)
	}
}

func TestRouterHostSnapshotAndLogs(t *testing.T) {
	h, _ := routerHost(t)
	if _, err := h.Start(); err != nil {
		t.Fatal(err)
	}
	b := h.Snapshot(false)
	data, _ := json.Marshal(b)
	var m map[string]any
	_ = json.Unmarshal(data, &m)
	r := m["router"].(map[string]any)
	if r["uptimeS"] != 302400.0 || r["memAvailMB"] != 142.0 || r["swapFreeMB"] != 511.0 || r["flashFreeKB"] != 3112.0 || len(r["radios"].([]any)) == 0 {
		t.Fatalf("router %v", r)
	}
	ups := m["uplinks"].([]any)
	if len(ups) != 1 || ups[0].(map[string]any)["name"] != "wan" || ups[0].(map[string]any)["gateway"] != "192.168.1.1" {
		t.Fatalf("uplinks %v", ups)
	}
	if m["phone"].(map[string]any)["engine"].(map[string]any)["state"] != "RUNNING" || m["ts"] == nil {
		t.Fatalf("%s", data)
	}
	if out, _ := h.SystemLog("radio", 10); !strings.Contains(out, "hostapd") || strings.Contains(out, "dnsmasq") || strings.Contains(out, "cdc_ncm") {
		t.Fatalf("radio: %q", out)
	}
	if out, _ := h.SystemLog("usb", 10); !strings.Contains(out, "cdc_ncm") || strings.Contains(out, "hostapd") {
		t.Fatalf("usb: %q", out)
	}
}

func TestRouterHostTailscaleChecks(t *testing.T) {
	h, _ := routerHost(t)
	until := time.Now().Add(time.Second)
	if _, err := h.TsAuthKey("g1", testKey, "", until); asOpError(err).Code != CodeUnavailable {
		t.Fatalf("stopped: %v", err)
	}
	if _, err := h.Start(); err != nil {
		t.Fatal(err)
	}
	if _, err := h.TsAuthKey("g9", testKey, "", until); asOpError(err).Code != CodeInvalid {
		t.Fatalf("no such network: %v", err)
	}
	if _, err := h.TsLogout("g1", until); asOpError(err).Code != CodeInvalid || !strings.Contains(err.Error(), "no Tailscale node") {
		t.Fatalf("no node: %v", err)
	}
}
