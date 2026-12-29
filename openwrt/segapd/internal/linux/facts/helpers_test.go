package facts

import (
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The outputs in testdata were recorded and made anonymous: zero2w-* on a Raspberry Pi Zero 2 W (Raspberry Pi OS Trixie)
// with a cable adapter, a HaLow board, a USB Wi-Fi adapter that runs an access point with two networks, and Tailscale;
// docker-* in a Debian 13 container with bridges as Docker and libvirt make them, behind a Pi 4's Ethernet port.

const (
	qAddr    = "ip -j -d addr show"
	qRoute   = "ip -j -4 route show table main"
	nmcliRun = "timeout 10 env LC_ALL=C.UTF-8 nmcli"
	qNM      = nmcliRun + " -t -f "
	qList    = qNM + "UUID,TYPE connection show"
	qStatus  = qNM + "DEVICE,STATE,CON-UUID device status"
	qShow    = qNM + profileFields + " connection show "

	cableMAC   = "00:00:5e:00:53:01"
	builtInMAC = "00:00:5e:00:53:02"
	boardMAC   = "00:00:5e:00:53:03"
	adapterMAC = "00:00:5e:00:53:04"

	cableUUID = "00000000-0000-4000-8000-000000000001"
	wifiUUID  = "00000000-0000-4000-8000-000000000002"
	wiredUUID = "00000000-0000-4000-8000-000000000003" // bound to no adapter
)

var read = map[string]string{}

func recorded(t testing.TB, name string) string {
	t.Helper()
	if text, ok := read[name]; ok {
		return text
	}
	data, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	read[name] = string(data)
	return read[name]
}

// profileText are the recorded profiles by uuid, as nmcli shows each.
func profileText(t testing.TB) map[string]string {
	out := map[string]string{}
	for _, p := range strings.Split(recorded(t, "zero2w-profiles.txt"), "\n\n") {
		first, _, _ := strings.Cut(p, "\n")
		out[strings.TrimPrefix(first, "connection.uuid:")] = p
	}
	return out
}

func usbDev(f *system.Fake, dev string, attrs map[string]string) {
	for k, v := range attrs {
		f.Files["/sys/bus/usb/devices/"+dev+"/"+k] = []byte(v)
	}
}

// zero2w is the test Pi as recorded.
func zero2w(t testing.TB) *system.Fake {
	f := system.NewFake()
	f.Queries[qAddr] = recorded(t, "zero2w-addr.json")
	f.Queries[qRoute] = recorded(t, "zero2w-route.json")
	f.Queries["iw phy"] = recorded(t, "zero2w-iwphy.txt")
	f.Queries["iw dev"] = recorded(t, "zero2w-iwdev.txt")
	f.Queries["iw reg get"] = recorded(t, "zero2w-reg.txt")
	f.Queries[qList] = recorded(t, "zero2w-conshow.txt")
	var status []string // DEVICE,STATE,CON-UUID of the recorded DEVICE,TYPE,STATE,CON-UUID
	for _, l := range strings.Split(strings.TrimSpace(recorded(t, "zero2w-devstatus.txt")), "\n") {
		c := strings.Split(l, ":")
		status = append(status, c[0]+":"+c[2]+":"+c[3])
	}
	f.Queries[qStatus] = strings.Join(status, "\n") + "\n"
	for uuid, text := range profileText(t) {
		f.Queries[qShow+uuid] = text
	}
	for phy, x := range map[string][4]string{
		"phy1": {builtInMAC, "sdio", "brcmfmac", "../../devices/platform/soc/3f300000.mmcnr/mmc_host/mmc1/mmc1:0001/mmc1:0001:1/ieee80211/phy1"},
		"phy4": {adapterMAC, "usb", "rtw88_8822cu", "../../devices/platform/soc/3f980000.usb/usb1/1-1/1-1.1/1-1.1.1/1-1.1.1:1.0/ieee80211/phy4"},
	} {
		dir := "/sys/class/ieee80211/" + phy
		f.Files[dir+"/macaddress"] = []byte(x[0] + "\n")
		f.Links[dir] = x[3]
		f.Links[dir+"/device/subsystem"] = "../../../../../../../../bus/" + x[1]
		f.Links[dir+"/device/driver"] = "../../../../../../../../bus/" + x[1] + "/drivers/" + x[2]
	}
	for _, d := range []string{"wlan0", "wlan1", "sgv-ga", "sgv-gb"} {
		f.Files["/sys/class/net/"+d+"/uevent"] = []byte("DEVTYPE=wlan\nINTERFACE=" + d + "\nIFINDEX=3\n")
	}
	hub := map[string]string{"idVendor": "05e3\n", "idProduct": "0608\n", "product": "USB2.0 Hub\n", "bConfigurationValue": "1\n",
		"bMaxPower": "100mA\n", "bmAttributes": "e0\n", "bDeviceClass": "09\n", "authorized": "1\n"}
	usbDev(f, "1-1", hub)
	usbDev(f, "1-1.1", hub)
	usbDev(f, "usb1", map[string]string{"idVendor": "1d6b\n", "idProduct": "0002\n", "bConfigurationValue": "1\n", "bmAttributes": "e0\n", "bDeviceClass": "09\n"})
	usbDev(f, "1-1.1.1", map[string]string{"idVendor": "0bda\n", "idProduct": "c812\n", "manufacturer": "Realtek\n", "product": "802.11ac NIC\n",
		"bConfigurationValue": "1\n", "bMaxPower": "500mA\n", "bmAttributes": "a0\n", "bDeviceClass": "00\n", "authorized": "1\n", "speed": "480\n", "serial": "123456\n"})
	usbDev(f, "1-1.1.2", map[string]string{"idVendor": "0b95\n", "idProduct": "1790\n", "bConfigurationValue": "2\n", "bmAttributes": "a0\n", "bDeviceClass": "00\n"})
	usbDev(f, "1-1.4", map[string]string{"idVendor": "303a\n", "idProduct": "4071\n", "manufacturer": "HaLowRouter\n", "product": "HaLowRouter\n",
		"bConfigurationValue": "1\n", "bmAttributes": "80\n", "bDeviceClass": "ef\n"})
	f.Dirs["/sys/bus/usb/devices"] = []string{"1-0:1.0", "1-1:1.0", "1-1.4:1.2"}
	f.Files["/proc/device-tree/model"] = []byte("Raspberry Pi Zero 2 W Rev 1.0\x00")
	f.Files["/proc/uptime"] = []byte("3600.00 10000.00\n")
	f.Files["/proc/sys/kernel/hostname"] = []byte("mypi\n")
	f.Files["/etc/os-release"] = []byte("PRETTY_NAME=\"Debian GNU/Linux 13 (trixie)\"\nNAME=\"Debian GNU/Linux\"\nVERSION_ID=\"13\"\nID=debian\n")
	f.Queries["dpkg --print-architecture"] = "arm64\n"
	return f
}

// docker is a Pi 4 on a cable, with Docker, libvirt, a WireGuard and an OpenVPN tunnel, its Wi-Fi unused.
func docker(t testing.TB) *system.Fake {
	f := system.NewFake()
	f.Queries[qAddr] = recorded(t, "docker-addr.json")
	f.Queries[qRoute] = recorded(t, "docker-route.json")
	f.Files["/sys/class/net/wlan0/uevent"] = []byte("DEVTYPE=wlan\n")
	return f
}

// edit replaces texts in a recorded answer; each must be there.
func edit(t testing.TB, f *system.Fake, query string, oldNew ...string) {
	t.Helper()
	for i := 0; i < len(oldNew); i += 2 {
		if !strings.Contains(f.Queries[query], oldNew[i]) {
			t.Fatalf("%s has no %q", query, oldNew[i])
		}
	}
	f.Queries[query] = strings.NewReplacer(oldNew...).Replace(f.Queries[query])
}

// drop removes the lines with text from a recorded answer.
func drop(f *system.Fake, query string, texts ...string) {
	var keep []string
	for _, l := range strings.Split(f.Queries[query], "\n") {
		found := false
		for _, x := range texts {
			found = found || strings.Contains(l, x)
		}
		if !found {
			keep = append(keep, l)
		}
	}
	f.Queries[query] = strings.Replace(strings.Join(keep, "\n"), "},\n]", "}\n]", 1)
}

// failing answers a query with an error, as system.Real words it.
type failing struct {
	*system.Fake
	errs map[string]string // the command's beginning -> the error
	runs []string
}

func (f *failing) Query(argv ...string) (string, error) {
	line := strings.Join(argv, " ")
	f.runs = append(f.runs, line)
	for k, v := range f.errs {
		if strings.HasPrefix(line, k) {
			return "", errors.New(line + ": " + v)
		}
	}
	return f.Fake.Query(argv...)
}

const (
	notInstalled = "exit status 127: env: 'nmcli': No such file or directory"
	notRunning   = "exit status 8: Error: NetworkManager is not running."
	hangs        = "exit status 124: "
)

// broken are damaged forms of an output: cut anywhere, doubled, other bytes in between.
func broken(text string) []string {
	out := []string{"", " ", "\n\n", "\x00", "null", "{}", "[]", "[{}]", "[null]", "[1]", `{"a":`, ":", "::::", "\xff\xfe\xfd", "phy#", "Wiphy ", "phy#x\n\tInterface ",
		text + text, strings.ReplaceAll(text, "\n", "\r\n"), strings.ReplaceAll(text, "\t", " "), strings.ReplaceAll(text, ":", ""),
		strings.ReplaceAll(text, " ", ""), strings.ReplaceAll(text, "1", "99999999999999999999"), strings.ReplaceAll(text, "0", "-1"),
		strings.ReplaceAll(text, `"`, ""), strings.ToUpper(text)}
	for i := 1; i < 60; i++ {
		at := len(text) * i / 60
		out = append(out, text[:at], text[at:], text[:at]+"\x00\xff"+text[at:])
	}
	return out
}
