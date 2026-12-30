package wifi

import (
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

func up(t *testing.T, w *world) *fakeHostapd {
	t.Helper()
	if err := w.m.Start(radio5); err != nil {
		t.Fatal(err)
	}
	return w.hostapd()
}

func fails(t *testing.T, w *world, want ...string) string {
	t.Helper()
	err := w.m.Start(radio5)
	if err == nil {
		t.Fatal("it started")
	}
	for _, s := range want {
		if !strings.Contains(err.Error(), s) {
			t.Errorf("%q isn't in the reason: %v", s, err)
		}
	}
	if w.has("segap-5g") || w.has("segap-5g-v1") || w.active == "active" {
		t.Error("something was left behind")
	}
	if st := w.m.State("segap-5g"); st.Up || st.Reason != err.Error() {
		t.Errorf("state %+v", st)
	}
	n := w.starts()
	w.run(120)
	if w.starts() != n {
		t.Error("a Start that failed was tried again by itself")
	}
	return err.Error()
}

func TestStartAndStop(t *testing.T) {
	w := newWorld(t)
	asked := false
	w.nm = func(n int) string { // it takes NetworkManager a moment
		if n < 4 {
			if w.runs > 0 {
				t.Error("hostapd was started before NetworkManager let go")
			}
			return "disconnected"
		}
		asked = true
		return "unmanaged"
	}
	h := up(t, w)
	if !asked || h.got("ATTACH") != 1 {
		t.Error("NetworkManager or the events were left out")
	}
	mac := w.get("/sys/class/net/segap-5g/address")
	if mac != apMAC(permMAC, "segap-5g") || mac == permMAC || !strings.HasPrefix(mac, "06:5e:") {
		t.Errorf("MAC %s", mac)
	}
	for f, v := range map[string]string{
		"/sys/class/net/segap-5g-v1/brport/hairpin_mode": "0", "/sys/class/net/segap-5g-v1/brport/isolated": "0",
		"/sys/class/net/segap-5g-v2/brport/hairpin_mode": "0", "/sys/class/net/segap-5g-v2/brport/isolated": "1",
		"/proc/sys/net/ipv6/conf/segap-5g/disable_ipv6": "1",
	} {
		if w.get(f) != v {
			t.Errorf("%s = %q", f, w.get(f))
		}
	}
	if st := w.m.State("segap-5g"); !st.Up || st.Channel != 36 || st.Band != "5g" || st.Reason != "" {
		t.Errorf("state %+v", st)
	}

	if err := w.m.Start(radio5); err != nil { // again, while it runs
		t.Fatal(err)
	}
	if w.starts() != 2 {
		t.Errorf("%d starts", w.starts())
	}
	for i := 0; i < 2; i++ { // the second finds nothing
		if err := w.m.Stop("segap-5g"); err != nil {
			t.Fatal(err)
		}
	}
	if w.has("segap-5g") || w.has("segap-5g-v2") || !w.has("wlan1") || w.active == "active" {
		t.Error("not everything is gone, or too much")
	}
	if files, _ := w.f.ListDir(w.dir); len(files) != 0 {
		t.Errorf("left: %v", files)
	}
	n := w.starts()
	w.run(100)
	if w.starts() != n {
		t.Error("it was started after a Stop")
	}
}

func TestReasons(t *testing.T) {
	t.Run("country", func(t *testing.T) {
		w := newWorld(t)
		w.reg = "global\ncountry 00: DFS-UNSET\n"
		w.f.Files[confF] = []byte(strings.Replace(string(w.f.Files[confF]), "country_code=US\n", "", 1))
		fails(t, w, "country isn't set")
	})
	t.Run("channel", func(t *testing.T) {
		w := newWorld(t)
		w.f.Queries["iw phy phy1 info"] = "\t\t\t* 5180.0 MHz [36] (disabled)\n\t\t\t* 5200.0 MHz [40] (23.0 dBm)\n"
		w.startFail = "Configured channel (36) (frequency 5180) not found from the channel list of the current mode (2) IEEE 802.11a\n" +
			"Could not select hw_mode and channel. (-3)\nsegap-5g: Unable to setup interface.\n"
		fails(t, w, "channel 36 can't be used: the country forbids it", "hostapd: ")
	})
	t.Run("busy", func(t *testing.T) {
		w := newWorld(t)
		w.startFail = "Could not set interface segap-5g flags (UP): Device or resource busy\nInterface initialization failed\n"
		fails(t, w, "radio is busy")
	})
	t.Run("busy at once", func(t *testing.T) {
		w := newWorld(t)
		w.f.Fail["iw phy"] = errors.New("command failed: Device or resource busy (-16)")
		fails(t, w, "radio is busy")
	})
	t.Run("a password in hostapd's words", func(t *testing.T) {
		w := newWorld(t)
		w.startFail = "Invalid PSK 'it's a ' secret' on line 2 in '" + pskFile + "'\n"
		if r := fails(t, w, "Wi-Fi password", "line 2"); strings.Contains(r, "secret") {
			t.Error(r)
		}
	})
	t.Run("its own line", func(t *testing.T) {
		w := newWorld(t)
		w.startFail = "Configuration file: x\nnl80211: Failed to set something odd\nInterface initialization failed\nMain process exited, code=exited\n"
		fails(t, w, "hostapd: nl80211: Failed to set something odd")
	})
	t.Run("NetworkManager holds on", func(t *testing.T) {
		w := newWorld(t)
		w.nm = func(int) string { return "disconnected" }
		fails(t, w, "NetworkManager", "disconnected")
		if w.called("nmcli device set segap-5g managed no") != 1 || w.starts() != 0 {
			t.Error("it wasn't asked, or hostapd was started")
		}
	})
	t.Run("never enabled", func(t *testing.T) {
		w := newWorld(t)
		w.tuning = func(h *fakeHostapd) { h.enabled = h.enabled.Add(time.Hour) }
		fails(t, w, "20 seconds", "HT_SCAN")
	})
	t.Run("no adapter", func(t *testing.T) {
		w := newWorld(t)
		w.unplug()
		fails(t, w, "adapter isn't there")
	})
	t.Run("no bridge", func(t *testing.T) {
		w := newWorld(t)
		w.f.Dirs["/sys/class/net"] = []string{"lo", "wlan1", "br-sg-g1"}
		fails(t, w, "br-sg-g2")
	})
	t.Run("a bad password list", func(t *testing.T) {
		w := newWorld(t)
		w.psk(pwA, "short")
		if r := fails(t, w, "line 2"); strings.Contains(r, "short") {
			t.Error(r)
		}
	})
}

// In single mode the access point itself is the network's port, and there is one password without a number.
func TestSingleMode(t *testing.T) {
	w := newWorld(t)
	w.file(confF, "interface=segap-5g\nctrl_interface=DIR="+w.dir+" GROUP=0\nbridge=br-sg-g1\nwpa_psk_file="+pskFile+"\nchannel=36\ncountry_code=US\n")
	w.file("/run/segap/wifi/segap-5g.vlan", "")
	w.file(pskFile, "00:00:00:00:00:00 "+pwA+"\n")
	w.ports(render.Port{Name: "segap-5g", Bridge: "br-sg-g1", Isolated: true})
	r := radio5
	r.Mode = "single"
	if err := w.m.Start(r); err != nil {
		t.Fatal(err)
	}
	if w.m.bridgeOf("segap-5g") != "br-sg-g1" || w.get("/sys/class/net/segap-5g/brport/isolated") != "1" {
		t.Error("it isn't the network's port")
	}
	h := w.hostapd()
	h.join(devA, 0, pwA)
	w.pass(time.Minute)
	w.file(pskFile, "00:00:00:00:00:00 "+pwB+"\n")
	if err := w.m.ReloadPasswords("segap-5g"); err != nil || h.isOn(devA) {
		t.Error("the old password still works: ", err)
	}
	r.Mode = "flat"
	if err := w.m.Start(r); err == nil {
		t.Error("flat mode isn't built")
	}
}

func TestWithoutNetworkManager(t *testing.T) {
	for _, nm := range []func(int) string{nil, func(int) string { return "" }} {
		w := newWorld(t)
		w.nm = nm
		up(t, w)
	}
}

func TestAStopEndsAWaitingStart(t *testing.T) {
	w := newWorld(t)
	w.tuning = func(h *fakeHostapd) { h.enabled = h.enabled.Add(time.Hour) }
	w.m.Limits.Enable = time.Hour
	done := make(chan error)
	go func() { done <- w.m.Start(radio5) }()
	eventually(t, "hostapd starts", func() bool { return w.starts() == 1 })
	if err := w.m.Stop("segap-5g"); err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, ErrCanceled) {
		t.Error(err)
	}
	if w.has("segap-5g") {
		t.Error("the interface is still there")
	}
}

func TestAHostapdThatDoesNotStop(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	w.ignoreEnd = true
	if err := w.m.Stop("segap-5g"); err != nil {
		t.Fatal(err)
	}
	if w.called("systemctl kill -s KILL") != 1 || w.has("segap-5g") {
		t.Error("it wasn't killed")
	}
}

func TestStopWorksWithoutTheOneThatStarted(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	other := New(w, nil)
	other.RunDir, other.Now, other.Sleep = w.dir, w.now, w.m.Sleep
	if err := other.StopAll(); err != nil {
		t.Fatal(err)
	}
	if w.has("segap-5g") || w.active == "active" {
		t.Error("it still runs")
	}
}

func TestStations(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	if l, err := w.m.Stations("segap-5g"); err != nil || len(l) != 0 {
		t.Fatal(l, err)
	}
	h.join(devA, 1, pwA)
	b := h.join(devB, 2, pwB)
	h.with(func() { b.auth = false })
	l, err := w.m.Stations("segap-5g")
	if err != nil || len(l) != 1 {
		t.Fatal(l, err)
	}
	s := l[0]
	if s.MAC != devA || s.VlanID != 1 || !s.Authorized || *s.Signal != -52 || *s.RxRate != 86600 || s.TxRate != nil || *s.RxBytes != 1000 || s.ConnectedSec != 0 {
		t.Errorf("%+v", s)
	}
	if _, err := w.m.Stations("segap-2g"); !errors.Is(err, ErrNotRunning) {
		t.Error(err)
	}
}

func TestPasswords(t *testing.T) {
	const pwNew = "password-new"
	for _, keeps := range []bool{false, true} { // with and without hostapd's own disconnecting
		w := newWorld(t)
		h := up(t, w)
		h.with(func() { h.keeps = keeps })
		h.join(devA, 1, pwA)
		h.join(devB, 2, pwB)
		w.pass(time.Minute)

		w.psk(pwA, pwNew)
		if err := w.m.ReloadPasswords("segap-5g"); err != nil {
			t.Fatal(err)
		}
		if !h.isOn(devA) || h.isOn(devB) || h.got("DEAUTHENTICATE "+devA) != 0 {
			t.Error("the wrong devices were disconnected")
		}
		// It comes back with the new password, and stays at the next reload.
		h.with(func() { h.stas[1].auth, h.stas[1].pw, h.stas[1].joined = true, pwNew, w.now() })
		if err := w.m.ReloadPasswords("segap-5g"); err != nil || !h.isOn(devB) {
			t.Error(err)
		}
		// A network without a password.
		w.psk(pwA, "")
		if err := w.m.ReloadPasswords("segap-5g"); err != nil || !h.isOn(devA) || h.isOn(devB) {
			t.Error("removed password: ", err)
		}
		if w.starts() != 1 {
			t.Error("hostapd was started again")
		}
	}
}

// hostapd compares only the key: it lets a device stay in the old network when its password now opens another.
func TestSwappedPasswords(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	h.join(devA, 1, pwA)
	h.join(devB, 2, pwB)
	w.pass(time.Minute)
	w.psk(pwB, pwA)
	if err := w.m.ReloadPasswords("segap-5g"); err != nil {
		t.Fatal(err)
	}
	if h.isOn(devA) || h.isOn(devB) {
		t.Error("a device stayed in a network its password doesn't open any more")
	}
}

func TestABadListLeavesTheOldPasswords(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	w.psk(pwA, "x")
	if err := w.m.ReloadPasswords("segap-5g"); err == nil || !strings.Contains(err.Error(), "line 2") {
		t.Error(err)
	}
	if h.got("RELOAD_WPA_PSK") != 0 {
		t.Error("hostapd was given a list it refuses")
	}
}

func TestHostapdDies(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	w.run(700) // it ran well for a while
	w.startFail = "nl80211: Could not do it\n"
	w.mu.Lock()
	w.active, w.hapd = "failed", nil
	w.mu.Unlock()
	h.kill()

	var at []int
	n := w.starts()
	for s := 0; s < 8000; s++ {
		w.run(1)
		if w.starts() != n {
			n = w.starts()
			at = append(at, s)
		}
	}
	var gaps []string
	for i := 1; i < len(at); i++ {
		gaps = append(gaps, fmt.Sprint((at[i]-at[i-1]+4)/45))
	}
	if len(at) == 0 || at[0] > 10 || strings.Join(gaps, " ") != "1 2 4 8 16 32 40 40" {
		t.Errorf("starts at %v: %v", at, gaps)
	}
	if st := w.m.State("segap-5g"); st.Up || !strings.Contains(st.Reason, "Could not do it") || st.NextTry.IsZero() {
		t.Errorf("%+v", st)
	}
	w.startFail = ""
	w.m.Retry("segap-5g")
	w.run(6)
	if !w.m.State("segap-5g").Up {
		t.Error("it didn't come back")
	}
}

// The devices of a hostapd that was killed don't notice: it is started again as soon as its process is gone.
func TestAKilledHostapdIsStartedAtOnce(t *testing.T) {
	w := newWorld(t)
	w.pid = "4711"
	w.file("/proc/4711/comm", "hostapd\n")
	h := up(t, w)
	w.run(6)
	w.mu.Lock()
	w.active, w.hapd = "failed", nil
	delete(w.f.Files, "/proc/4711/comm")
	w.mu.Unlock()
	h.kill()
	w.run(2)
	if w.starts() != 2 {
		t.Errorf("%d starts after 2 seconds", w.starts())
	}
}

func TestSomebodyElseRestartsTheUnit(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	h.kill()
	w.mu.Lock()
	w.runs++
	w.hapd = startHostapd(w, "segap-5g")
	w.hapd.enabled = w.nowLocked()
	w.mu.Unlock()
	w.run(12)
	if !w.m.State("segap-5g").Up || w.starts() != 2 || w.hostapd().got("ATTACH") == 0 {
		t.Error("it was not taken over")
	}
}

func TestHostapdHangs(t *testing.T) {
	w := newWorld(t)
	w.m.Limits.Command = 20 * time.Millisecond
	h := up(t, w)
	h.with(func() { h.silent = true })
	w.run(20)
	if w.starts() != 1 {
		t.Error("given up too early")
	}
	w.run(60)
	if w.starts() != 2 || !w.m.State("segap-5g").Up {
		t.Errorf("%d starts, %+v", w.starts(), w.m.State("segap-5g"))
	}
}

func TestUnpluggedAndBackUnderAnotherName(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	w.unplug()
	w.run(600)
	if st := w.m.State("segap-5g"); st.Up || !strings.Contains(st.Reason, "isn't plugged in") || w.starts() != 1 {
		t.Fatalf("%d starts, %+v", w.starts(), st)
	}
	w.plug("phy7", "wlan3")
	w.run(10)
	if st := w.m.State("segap-5g"); !st.Up || st.Netdev != "wlan3" || w.called("iw phy phy7 interface add segap-5g") != 1 {
		t.Errorf("%+v", st)
	}
	// The facts that were read before it was called wlan3.
	if err := w.m.Start(radio5); err != nil {
		t.Error(err)
	}
}

func TestAdopt(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	h.join(devA, 1, pwA)
	h.join(devB, 2, pwB)
	w.pass(time.Minute)
	w.m.Close()
	w.psk(pwA, "password-new") // changed just before segapd ended
	w.file(denyFil, devC+"\n") // and so did this

	next := New(w, w.m.Logf)
	next.RunDir, next.Now, next.Sleep = w.dir, w.now, w.m.Sleep
	defer next.Close()
	if !next.Adopt(radio5) || w.starts() != 1 {
		t.Fatal("the running access point wasn't taken over")
	}
	if !h.isOn(devA) || h.isOn(devB) {
		t.Error("the changed password didn't take effect")
	}
	h.with(func() {
		if !slices.Equal(h.denied, []string{devC}) {
			t.Error("nor did the new block list")
		}
	})
	w.mu.Lock()
	w.end()
	w.mu.Unlock()
	next.Close()
	third := New(w, w.m.Logf)
	third.RunDir, third.Now, third.Sleep = w.dir, w.now, w.m.Sleep
	defer third.Close()
	if third.Adopt(radio5) {
		t.Error("nothing runs")
	}
	w.m = third
	w.run(6)
	if !third.State("segap-5g").Up {
		t.Error("it wasn't started")
	}
}

func TestPorts(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	hairpin := "/sys/class/net/segap-5g-v1/brport/hairpin_mode"
	w.file(hairpin, "1")
	h.join(devA, 1, pwA)
	eventually(t, "the port is put right after the event", func() bool { return w.get(hairpin) == "0" })

	// A port as the kernel makes it, in its bridge and with the settings its network wants already.
	ipv6 := "/proc/sys/net/ipv6/conf/segap-5g-v1/disable_ipv6"
	w.file(ipv6, "0")
	before := w.called("ip link set dev segap-5g-v1 master")
	w.run(12)
	if w.get(ipv6) != "1" {
		t.Error("the port keeps its IPv6 address")
	}
	if n := w.called("ip link set dev segap-5g-v1 master") - before; n != 1 {
		t.Errorf("put right %d times", n)
	}
	// A kernel without IPv6.
	w.mu.Lock()
	delete(w.f.Files, ipv6)
	w.f.Fail["echo 1 > "+ipv6] = &os.PathError{Op: "open", Path: ipv6, Err: os.ErrNotExist}
	w.mu.Unlock()
	before = w.called("ip link set dev segap-5g-v1 master")
	w.run(12)
	if n := w.called("ip link set dev segap-5g-v1 master") - before; n != 0 {
		t.Errorf("without IPv6 put right %d times", n)
	}

	set := func(link string) {
		w.mu.Lock()
		defer w.mu.Unlock()
		delete(w.f.Links, "/sys/class/net/segap-5g-v2/master")
		if link != "" {
			w.f.Links["/sys/class/net/segap-5g-v2/master"] = "../" + link
		}
	}
	bridge := func() string { return w.m.bridgeOf("segap-5g-v2") }
	// The engine takes a port out for the next plan: an event doesn't put it back, the next tick would.
	set("")
	a := w.m.get("segap-5g", false)
	a.op.Lock()
	w.m.fixPorts(a, false)
	a.op.Unlock()
	if bridge() != "" {
		t.Error("the engine's work was undone")
	}
	w.run(6)
	if bridge() != "br-sg-g2" {
		t.Error("not attached")
	}
	// The next plan's port map gives the number to another network: hands off until hostapd is started for it.
	set("")
	w.ports(render.Port{Name: "segap-5g-v1", Bridge: "br-sg-g1", Isolated: true}, render.Port{Name: "segap-5g-v2", Bridge: "br-sg-g1"})
	w.run(6)
	if bridge() != "" {
		t.Errorf("attached to %s", bridge())
	}
	if w.get(hairpin) != "0" || w.get("/sys/class/net/segap-5g-v1/brport/isolated") != "1" {
		t.Error("new settings of a port that stays weren't taken over")
	}
}

func TestHostapdsOwnBridge(t *testing.T) {
	w := newWorld(t)
	w.f.Files["/run/segap/wifi/segap-5g.vlan"] = []byte("1 segap-5g-v1\n2 segap-5g-v2\n")
	w.f.Dirs["/sys/class/net"] = append(w.f.Dirs["/sys/class/net"], "brvlan1", "brvlan2", "brvlan9")
	w.f.Dirs["/sys/class/net/brvlan2/brif"] = []string{"eth7"}
	up(t, w)
	w.run(6)
	if w.m.bridgeOf("segap-5g-v1") != "br-sg-g1" || w.has("brvlan1") || !w.has("brvlan2") || !w.has("brvlan9") {
		t.Error("hostapd's bridge wasn't removed, or somebody else's was")
	}
}

func TestEventStorm(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	h.join(devA, 1, pwA)
	h.with(func() { h.noise = 300 })
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			default:
				h.event("<3>AP-STA-CONNECTED " + devA)
			}
		}
	}()
	for i := 0; i < 20; i++ {
		if l, err := w.m.Stations("segap-5g"); err != nil || len(l) != 1 {
			t.Fatal(l, err)
		}
		w.run(1)
	}
	close(stop)
	<-done
	if !w.m.State("segap-5g").Up || w.starts() != 1 {
		t.Error("the storm took it down")
	}
}

func TestCloseEndsEverything(t *testing.T) {
	w := newWorld(t)
	w.tuning = func(h *fakeHostapd) { h.enabled = h.enabled.Add(time.Hour) }
	w.m.Limits.Enable = time.Hour
	done := make(chan error)
	go func() { done <- w.m.Start(radio5) }()
	eventually(t, "hostapd starts", func() bool { return w.starts() == 1 })
	w.m.Close()
	if err := <-done; !errors.Is(err, ErrCanceled) {
		t.Error(err)
	}
}
