package host

// Checks against a real systemd-networkd, on a test board that netplan's files run (Armbian): SEGAP_NETWORKD_REAL=1.
// They change the board's network settings and put them back; the board's own way in is never matched. With a HaLow
// board plugged in (not given to SegAP) and SEGAP_REAL_RADIO=<name of an unused Wi-Fi adapter's interface> more is
// checked. Run it with a way back armed: PI-NETWORKD.md.

import (
	"errors"
	"os"
	"path"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

func networkdSystem(t *testing.T) system.System {
	if os.Getenv("SEGAP_NETWORKD_REAL") != "1" {
		t.Skip("only on a test board")
	}
	sleep = time.Sleep
	umask := syscall.Umask(0o077) // as segap.service
	t.Cleanup(func() { sleep = func(time.Duration) {}; syscall.Umask(umask) })
	return system.Real{Private: []string{platform.RunDir + "/"}}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// eventually looks for up to 10 seconds.
func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	for i := 0; i < 50; i++ {
		if f() {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Errorf("not so after 10 seconds: %s\n%s", what, sh(t, "networkctl --no-pager list; ip -br addr; ip route; ip rule"))
}

func TestRealNetworkd(t *testing.T) {
	s := networkdSystem(t)
	t.Cleanup(func() {
		sh(t, `for i in etest0 br-sg-t1 sg250 tstun0; do ip link del $i 2>/dev/null; done; while ip rule del pref 895 2>/dev/null; do :; done
			rm -f `+networkDir+`/50-segap-test.network; true`)
		must(t, networkdRadio(s, nil, nothing))
		must(t, networkdBoards(s, nil, nothing))
		must(t, SystemdOff(s))
	})
	state := func(dev string) string {
		links, err := networkdLinks(s)
		must(t, err)
		return links[dev]
	}
	scan := usb.ScanUSB(s)
	ways := func() string { // without the boards': those change on purpose
		out := ""
		for _, line := range strings.SplitAfter(sh(t, `ip -4 route show table main default; ip -4 addr show tailscale0 2>/dev/null | grep inet; ip rule`), "\n") {
			board := false
			for _, b := range scan.Boards {
				board = board || b.Iface != "" && strings.Contains(line, " dev "+b.Iface+" ")
			}
			if !board {
				out += line
			}
		}
		return out
	}
	before := ways()

	// Not Conflicts: a test board may have a firewall of its own, which is another matter.
	programs := func() error { _, err := conflicts(s); return err }
	if err := programs(); err == nil || !strings.Contains(err.Error(), "deletes SegAP's routing rules") {
		t.Fatal("before the settings: ", err)
	}
	// Another program's tunnel, and a file of the user's that fits it: the restart would take its address.
	started, err := invocation(s)
	must(t, err)
	must(t, s.WriteFile(networkDir+"/50-segap-test.network", []byte("[Match]\nName=tstun*\n\n[Network]\nDHCP=yes\n")))
	sh(t, "networkctl reload; ip link add tstun0 type dummy; ip link set tstun0 up")
	eventually(t, "networkd runs tstun0", func() bool { return runsNow(state("tstun0")) })
	sh(t, "ip addr add 10.231.5.1/32 dev tstun0; sleep 1")
	tunnel := func(when string) {
		t.Helper()
		if a := sh(t, "ip -br addr show tstun0"); !strings.Contains(a, "10.231.5.1/32") {
			t.Error(when, a)
		}
	}
	var conflict *ConflictError
	if err := SystemdOn(s); !errors.As(err, &conflict) || !strings.Contains(err.Error(), "tstun0 (10.231.5.1)") {
		t.Fatal("a tunnel that would lose its address: ", err)
	} else {
		t.Log(err)
	}
	if now, _ := invocation(s); now != started {
		t.Fatal("networkd was started again")
	}
	sh(t, "rm "+networkDir+"/50-segap-test.network; networkctl reload; sleep 1")
	tunnel("the file is gone")

	at := time.Now()
	must(t, SystemdOn(s))
	t.Log("SystemdOn took", time.Since(at))
	must(t, programs())
	tunnel("networkd was started again")
	if shut, err := closed(s, path.Dir(NetworkdConf)); err != nil || shut {
		t.Error("networkd can't read its settings", err)
	}
	started, err = invocation(s)
	must(t, err)
	must(t, SystemdOn(s))
	if again, _ := invocation(s); again != started {
		t.Error("networkd was started again without need")
	}
	if now := ways(); now != before {
		t.Errorf("the board's own ways:\n%s\nwere:\n%s", now, before)
	}

	t.Run("ip rules stay when a network card appears", func(t *testing.T) {
		sh(t, "ip rule add pref 895 to 10.231.0.0/24 lookup main; ip link add etest0 type veth peer name xtest1; ip link set xtest1 up")
		eventually(t, "networkd sets etest0 up", func() bool { return state("etest0") == "configuring" })
		if r := sh(t, "sleep 1; ip rule"); !strings.Contains(r, "895:") {
			t.Error(r)
		}
		sh(t, "ip link del etest0; ip rule del pref 895")
	})

	t.Run("SegAP's interfaces are its own", func(t *testing.T) {
		// The user's file wants them all.
		must(t, s.WriteFile(networkDir+"/50-segap-test.network", []byte("[Match]\nName=br-sg-* segap-* sg*\n\n[Network]\nDHCP=yes\n")))
		sh(t, "networkctl reload; ip link add br-sg-t1 type bridge; ip addr add 10.231.0.1/24 dev br-sg-t1; ip link set br-sg-t1 up; ip link add sg250 type veth peer name sg250p; ip link set sg250 up")
		devs := []string{"br-sg-t1", "sg250", "sg250p"}
		if radio := os.Getenv("SEGAP_REAL_RADIO"); radio != "" {
			// As package wifi makes it: with a MAC of its own, from which udev would make its name.
			sh(t, "iw dev "+radio+" interface add segap-2g type __ap addr 02:00:00:00:00:51; ip link set segap-2g up")
			defer sh(t, "iw dev segap-2g del")
			devs = append(devs, "segap-2g")
		}
		time.Sleep(4 * time.Second)
		for _, d := range devs {
			if st := state(d); st != "unmanaged" {
				t.Errorf("%s: %q", d, st)
			}
		}
		must(t, programs())
		if a := sh(t, "ip -br addr show br-sg-t1"); !strings.Contains(a, "10.231.0.1/24") {
			t.Error(a)
		}
		sh(t, "ip link del br-sg-t1; ip link del sg250; rm "+networkDir+"/50-segap-test.network; networkctl reload")
	})

	for _, b := range scan.Boards {
		if b.Iface == "" {
			continue
		}
		route := func() string { return sh(t, "ip -4 route show default dev "+b.Iface) }
		owned := strings.Contains(string(mustRead(t, s, facts.BoardsLastFile)), "!ID_SERIAL_SHORT="+anyCase(b.Serial))
		t.Run("a board nobody uses comes last", func(t *testing.T) {
			if owned {
				t.Skip("the owner has a file for it")
			}
			eventually(t, "metric 3000", func() bool { return strings.Contains(route(), "metric 3000") })
			if d := sh(t, "resolvectl dns "+b.Iface); strings.Contains(d, ".") {
				t.Error("it is asked for names:", d)
			}
		})
		t.Run("a board given to SegAP", func(t *testing.T) {
			serials := []string{b.Serial}
			must(t, networkdBoards(s, serials, nothing))
			if state(b.Iface) != "unmanaged" || strings.TrimSpace(route()) != "" {
				t.Error(state(b.Iface), route())
			}
			sh(t, "ip addr add 10.231.9.2/24 dev "+b.Iface+"; systemctl restart systemd-networkd; sleep 3")
			if a := sh(t, "ip -br addr show "+b.Iface); !strings.Contains(a, "10.231.9.2/24") {
				t.Error("networkd took SegAP's address away:", a)
			}
			must(t, networkdBoards(s, nil, nothing))
			eventually(t, "it has a route again", func() bool { return strings.Contains(route(), "proto dhcp") })
		})
	}

	if radio := os.Getenv("SEGAP_REAL_RADIO"); radio != "" {
		t.Run("a radio", func(t *testing.T) {
			mac, err := readTrim(s, sysNet+"/"+radio+"/phy80211/macaddress")
			must(t, err)
			must(t, s.WriteFile(networkDir+"/50-segap-test.network", []byte("[Match]\nName="+radio+"\n\n[Network]\nDHCP=yes\n")))
			sh(t, "networkctl reload")
			eventually(t, "networkd runs the radio", func() bool { return networkdRuns(state(radio)) })
			must(t, networkdRadio(s, []string{mac}, nothing))
			if st := state(radio); st != "unmanaged" {
				t.Error(st)
			}
			must(t, networkdRadio(s, nil, nothing))
			sh(t, "rm "+networkDir+"/50-segap-test.network; networkctl reload; ip link set "+radio+" down")

			conf := "/etc/wpa_supplicant/wpa_supplicant-" + radio + ".conf"
			must(t, s.WriteFile(conf, []byte("network={\n\tssid=\"segap-no-such-net\"\n\tkey_mgmt=NONE\n}\n")))
			sh(t, "systemctl start wpa_supplicant@"+radio)
			err = networkdRadio(s, []string{mac}, nothing)
			list, lerr := facts.Radios(s)
			sh(t, "systemctl stop wpa_supplicant@"+radio+"; rm "+conf+"; ip link set "+radio+" down")
			must(t, lerr)
			if err == nil || !strings.Contains(err.Error(), "wpa_supplicant@"+radio+".service") {
				t.Error("a radio in use was taken:", err)
			}
			for _, r := range list {
				t.Logf("%s: in use by %q", r.Netdev, r.InUse)
			}
		})
	}

	t.Run("the country", func(t *testing.T) {
		old, err := Country(s)
		must(t, err)
		sh(t, "iw reg set 00; sleep 1")
		for _, cc := range []string{"DE", "IL"} {
			must(t, SetCountry(s, cc))
			if now, err := Country(s); err != nil || now != cc {
				t.Error(now, err)
			}
		}
		must(t, RestoreCountry(s, old))
	})

	must(t, SystemdOff(s))
	if left := sh(t, "ls /etc/systemd/network /etc/systemd/networkd.conf.d | grep -- '-segap' | grep -v segap-test || true"); left != "" {
		t.Error("left:", left)
	}
	if now := ways(); now != before {
		t.Errorf("the board's own ways at the end:\n%s\nwere:\n%s", now, before)
	}
}

// TestRealNetworkdBoot looks at a start of the device with SegAP's files in place: SEGAP_NETWORKD_BOOT=before, a reboot,
// SEGAP_NETWORKD_BOOT=after, which removes them. The HaLow boards that are plugged in are held.
func TestRealNetworkdBoot(t *testing.T) {
	s := networkdSystem(t)
	var serials []string
	scan := usb.ScanUSB(s)
	for _, b := range scan.Boards {
		serials = append(serials, b.Serial)
	}
	switch os.Getenv("SEGAP_NETWORKD_BOOT") {
	case "before":
		must(t, SystemdOn(s))
		must(t, networkdBoards(s, serials, nothing))
		return
	case "after":
	default:
		t.Skip("only around a reboot")
	}
	t.Cleanup(func() {
		must(t, networkdBoards(s, nil, nothing))
		must(t, SystemdOff(s))
	})
	if system.Exists(s, confState) {
		t.Fatal("the device wasn't started again")
	}
	_, err := conflicts(s)
	must(t, err)
	started, err := invocation(s)
	must(t, err)
	links, err := networkdLinks(s)
	must(t, err)
	for _, b := range scan.Boards {
		if st := links[b.Iface]; b.Iface != "" && st != "unmanaged" {
			t.Errorf("%s: %q", b.Iface, st)
		}
	}
	// It has read the settings by itself.
	r := sh(t, "ip rule add pref 895 to 10.231.0.0/24 lookup main; ip link add etest0 type veth peer name xtest1; ip link set xtest1 up; sleep 3; ip rule; ip link del etest0; ip rule del pref 895")
	if !strings.Contains(r, "895:") {
		t.Error(r)
	}
	must(t, SystemdOn(s))
	must(t, networkdBoards(s, serials, nothing))
	if now, _ := invocation(s); now != started {
		t.Error("networkd was started again without need")
	}
}

func mustRead(t *testing.T, s system.System, path string) []byte {
	t.Helper()
	data, err := s.ReadFile(path)
	must(t, err)
	return data
}
