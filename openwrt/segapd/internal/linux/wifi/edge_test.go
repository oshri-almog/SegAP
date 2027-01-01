package wifi

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// second is a Manager like the one of a restarted segapd.
func (w *world) second() *Manager {
	m := New(w, w.m.Logf)
	m.RunDir, m.Now, m.Sleep = w.dir, w.now, w.m.Sleep
	w.t.Cleanup(m.Close)
	return m
}

// die ends hostapd without a word.
func (w *world) die() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.end()
}

// otherRadio adds a radio that isn't SegAP's.
func (w *world) otherRadio(phy, netdev, mac, operstate string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.f.Files["/sys/class/ieee80211/"+phy+"/macaddress"] = []byte(mac + "\n")
	w.addDev(netdev, phy, mac)
	w.f.Files["/sys/class/net/"+netdev+"/operstate"] = []byte(operstate + "\n")
}

// The adapter was plugged in again and is wlan5 now, and another radio (perhaps the device's own connection) got its
// old name. The plan still has the old name.
func TestAdoptWhenTheNamesChanged(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	w.m.Close()
	w.mu.Lock()
	w.delDev("wlan1")
	w.addDev("wlan5", "phy1", permMAC)
	w.mu.Unlock()
	w.otherRadio("phy9", "wlan1", "02:00:00:00:00:02", "up")

	w.m = w.second()
	if !w.m.Adopt(radio5) || w.starts() != 1 {
		t.Error("the running access point wasn't taken over")
	}
	w.die()
	w.run(20)
	if st := w.m.State("segap-5g"); !st.Up || st.Netdev != "wlan5" || w.called("iw phy phy9") != 0 {
		t.Errorf("%+v, %d times on the other radio", st, w.called("iw phy phy9"))
	}
}

func TestTwoAdaptersWithTheSameMAC(t *testing.T) {
	w := newWorld(t)
	w.otherRadio("phy0", "wlan0", permMAC, "down")
	up(t, w)
	w.die()
	w.run(20)
	if !w.m.State("segap-5g").Up || w.called("iw phy phy0") != 0 {
		t.Error("it moved to the other adapter")
	}
}

// SegAP's radio is found by its MAC under another name, but by now it is the device's own connection.
func TestARadioFoundAgainWithAConnection(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	w.unplug()
	w.run(10)
	w.plug("phy7", "wlan3")
	w.file("/sys/class/net/wlan3/operstate", "up\n")
	w.run(30)
	if st := w.m.State("segap-5g"); st.Up || !strings.Contains(st.Reason, "wlan3") || w.called("iw phy phy7") != 0 {
		t.Errorf("%+v", st)
	}
	w.file("/sys/class/net/wlan3/operstate", "down\n")
	w.run(120)
	if !w.m.State("segap-5g").Up {
		t.Error("it was not tried again")
	}
}

// Some devices couldn't be disconnected: they are still owed that, with or without another call.
func TestSendingOffThatFails(t *testing.T) {
	for _, again := range []bool{true, false} {
		w := newWorld(t)
		h := up(t, w)
		c := h.join(devC, 1, pwA)
		h.join(devB, 2, pwB)
		h.with(func() { h.keeps, c.listFails = true, 1<<30 }) // the list can't be read to its end
		w.pass(time.Minute)
		w.psk(pwA, "password-new")
		if err := w.m.ReloadPasswords("segap-5g"); err == nil {
			t.Fatal("no error")
		}
		w.run(60)
		if n := strings.Count(strings.Join(w.logs, "\n"), "couldn't be disconnected"); n != 1 {
			t.Errorf("logged %d times in a minute", n)
		}
		// One that came with the new password meanwhile isn't sent off with every try.
		h.with(func() {
			now := w.now()
			h.stas = slices.Insert(h.stas, 0, &fakeSta{mac: devA, vlan: 2, pw: "password-new", auth: true, heard: now, joined: now})
		})
		w.run(20)
		if !h.isOn(devA) {
			t.Error("a device with the new password was sent off")
		}
		h.with(func() { c.listFails = 0 })
		if again {
			if err := w.m.ReloadPasswords("segap-5g"); err != nil {
				t.Error(err)
			}
		} else {
			w.run(10)
		}
		if h.isOn(devB) || !h.isOn(devC) {
			t.Errorf("again %v: a device stays with a password that is gone, or the wrong one went", again)
		}
	}
}

func TestReloadPasswordsWaitsForAStart(t *testing.T) {
	w := newWorld(t)
	w.tuning = func(h *fakeHostapd) { h.enabled = h.enabled.Add(15 * time.Second) }
	done := make(chan error, 1)
	go func() { done <- w.m.Start(radio5) }()
	eventually(t, "hostapd starts", func() bool { return w.starts() == 1 })
	if err := w.m.ReloadPasswords("segap-5g"); err != nil {
		t.Error(err)
	}
	if err := <-done; err != nil {
		t.Error("the start was broken off: ", err)
	}
}

// The new passwords come while a restarted access point still waits for NetworkManager.
func TestReloadPasswordsBeforeHostapdStarts(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	w.mu.Lock()
	w.nm = func(int) string { return "disconnected" }
	w.mu.Unlock()
	w.die()
	a := w.m.get("segap-5g", false)
	for i := 0; i < 20 && a.phase != phUnmanaged; i++ {
		w.run(1)
	}
	if a.phase != phUnmanaged {
		t.Fatal("it isn't waiting")
	}
	w.psk(pwA, "password-new")
	if err := w.m.ReloadPasswords("segap-5g"); err != nil {
		t.Fatal(err)
	}
	w.mu.Lock()
	w.nm = func(int) string { return "unmanaged" }
	w.mu.Unlock()
	w.run(8)
	h := w.hostapd()
	h.with(func() { h.keeps = true })
	h.join(devB, 2, "password-new")
	w.pass(time.Minute)
	w.psk(pwA, pwB) // back to the old one, as a rollback does
	if err := w.m.ReloadPasswords("segap-5g"); err != nil || h.isOn(devB) {
		t.Error("a device stays with a password that is gone: ", err)
	}
}

// A device that associated just before the reload may have proved the old password already.
func TestADeviceThatIsJoiningDuringTheReload(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	s := h.join(devA, 0, pwA)
	h.with(func() { s.auth, s.extra = false, "flags=[AUTH][ASSOC]\n" })
	a := w.m.get("segap-5g", false)
	if err := w.m.sendOff(a, a.link(), []pass{{Vlan: 1}}, map[string]station{}, w.now()); err != nil {
		t.Error(err)
	}
	if h.got("DEAUTHENTICATE "+devA) != 1 {
		t.Errorf("sent off %d times", h.got("DEAUTHENTICATE "+devA))
	}
}

// The block list changes while devices are connected: nobody but the blocked one notices.
func TestReloadBlocked(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	h.join(devA, 1, pwA)
	h.join(devB, 2, pwB)
	w.run(10)
	for _, x := range []struct {
		file string
		want []string
	}{{devA + "\n", []string{devA}}, {devC + "\n", []string{devC}}, {"", nil}} {
		w.file(denyFil, x.file)
		if err := w.m.ReloadBlocked("segap-5g"); err != nil {
			t.Fatal(err)
		}
		h.with(func() {
			if !slices.Equal(h.denied, x.want) {
				t.Errorf("hostapd blocks %v, want %v", h.denied, x.want)
			}
		})
	}
	if h.isOn(devA) || !h.isOn(devB) || w.starts() != 1 {
		t.Error("the blocked device stays, or another one went")
	}
	// It didn't work: an error at once, and tried again later.
	h.with(func() { h.refuses = "DENY_ACL" })
	w.file(denyFil, devB+"\n")
	if err := w.m.ReloadBlocked("segap-5g"); err == nil {
		t.Fatal("no error")
	}
	w.run(10)
	if !h.isOn(devB) {
		t.Fatal("this test needs a hostapd that refuses")
	}
	h.with(func() { h.refuses = "" })
	w.run(10)
	if h.isOn(devB) || w.starts() != 1 {
		t.Error("it wasn't tried again")
	}
	if err := w.m.ReloadBlocked("segap-2g"); err == nil {
		t.Error("an access point that doesn't exist")
	}
}

// hostapd may have read the old list just before it changed.
func TestReloadBlockedDuringAStart(t *testing.T) {
	w := newWorld(t)
	w.tuning = func(h *fakeHostapd) { h.enabled = h.enabled.Add(10 * time.Second) }
	up(t, w)
	w.die()
	eventually(t, "hostapd starts again", func() bool { w.run(1); return w.starts() == 2 })
	w.file(denyFil, devA+"\n")
	if err := w.m.ReloadBlocked("segap-5g"); err != nil {
		t.Fatal(err)
	}
	w.run(20)
	w.hostapd().with(func() {
		if !slices.Equal(w.hapd.denied, []string{devA}) {
			t.Errorf("hostapd blocks %v", w.hapd.denied)
		}
	})
}

// The control socket is away for a moment. It is still the same hostapd, with the passwords it was given.
func TestALostSocketIsNotANewHostapd(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	h.with(func() { h.keeps = true })
	h.join(devB, 2, pwB)
	w.run(60)
	w.psk(pwA, "password-new")
	sock := filepath.Join(w.dir, "segap-5g")
	if err := os.Rename(sock, sock+".away"); err != nil {
		t.Fatal(err)
	}
	w.m.get("segap-5g", false).disconnect()
	w.run(7)
	if err := os.Rename(sock+".away", sock); err != nil {
		t.Fatal(err)
	}
	w.run(7)
	if err := w.m.ReloadPasswords("segap-5g"); err != nil || h.isOn(devB) || w.starts() != 1 {
		t.Errorf("a device stays with a password that is gone: %v", err)
	}
}

// Slow answers one after the other must not keep segapd silent for longer than its watchdog allows.
func TestSlowAnswersComeWithASignOfLife(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	h.with(func() {
		for i := 0; i < 50; i++ {
			h.stas = append(h.stas, &fakeSta{mac: fmt.Sprintf("02:00:00:00:02:%02x", i), vlan: 1, auth: true})
		}
	})
	h.with(func() { h.delay = 60 * time.Millisecond })
	n := 0
	w.mu.Lock()
	w.f.OnQuery = func(argv []string) (string, bool) { n++; return w.query(argv) }
	w.mu.Unlock()
	if l, err := w.m.Stations("segap-5g"); err != nil || len(l) != 50 {
		t.Fatal(len(l), err)
	}
	if n == 0 {
		t.Error("3 seconds without a command")
	}
}

func TestNoPortMap(t *testing.T) {
	w := newWorld(t)
	w.ports()
	fails(t, w, "networks")
}

// systemd doesn't answer: the Wi-Fi goes off all the same.
func TestStopWithoutSystemd(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	w.f.Fail["systemctl stop"] = os.ErrDeadlineExceeded
	if err := w.m.Stop("segap-5g"); err == nil {
		t.Error("no error")
	}
	if w.has("segap-5g") || w.has("segap-5g-v1") {
		t.Error("the access point is still there")
	}
	delete(w.f.Fail, "systemctl stop")
}

func TestRetryIsForAWaitingAccessPoint(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	w.m.Retry("segap-5g")
	if w.m.get("segap-5g", false).retryNow.Load() {
		t.Error("the next failure would be followed by a start at once")
	}
}

// The passwords were changed with a new start. The old devices try theirs once and give up: that is no deaf radio.
func TestDevicesWithTheOldPasswordAreNotLost(t *testing.T) {
	w := newWorld(t)
	busy(t, w, 2)
	w.psk("password-3", "password-4")
	h := up(t, w)
	w.run(5)
	h.event("<3>AP-STA-POSSIBLE-PSK-MISMATCH " + devA)
	h.event("<3>AP-STA-POSSIBLE-PSK-MISMATCH " + devB)
	w.run(600)
	if w.starts() != 2 || w.unbinds() != 0 {
		t.Errorf("%d starts, %d unbinds", w.starts(), w.unbinds())
	}
}

// Phones change to the other band without a goodbye.
func TestDevicesOnTheOtherBandAreNotLost(t *testing.T) {
	w := newWorld(t)
	h := busy(t, w, 2)
	h.with(func() { h.stas[0].away, h.stas[1].away = true, true })
	b := w.m.get("segap-2g", true)
	w.run(5)
	b.set(func() { b.ears.crowd = map[string]time.Time{devA: w.now(), devB: w.now()} })
	w.run(300)
	h.leave(devA)
	h.leave(devB)
	w.run(900)
	if w.starts() != 1 {
		t.Errorf("%d starts", w.starts())
	}
}

// A user who sees the Wi-Fi fail starts SegAP again. That doesn't cure the adapter, and nothing would ever be heard.
func TestADeafAdapterIsStartedAgainByHand(t *testing.T) {
	for _, how := range []string{"start", "stop and start", "hostapd dies", "too early"} {
		t.Run(how, func(t *testing.T) {
			w := newWorld(t)
			busy(t, w, 2)
			goDeaf(w)
			w.run(80)
			unbinds := 1
			switch how {
			case "stop and start":
				if err := w.m.Stop("segap-5g"); err != nil {
					t.Fatal(err)
				}
				w.pass(time.Hour)
				up(t, w)
			case "hostapd dies":
				w.die()
			case "too early": // the devices were heard just before: no reason to think so
				w.mu.Lock()
				w.deaf = false
				w.mu.Unlock()
				w.run(10)
				goDeaf(w)
				unbinds = 0
				fallthrough
			case "start":
				up(t, w)
			}
			w.run(130)
			if w.unbinds() != unbinds || !w.m.State("segap-5g").Up {
				t.Errorf("%d unbinds, %+v", w.unbinds(), w.m.State("segap-5g"))
			}
			w.run(4000)
			if w.unbinds() != unbinds {
				t.Errorf("%d unbinds in the end", w.unbinds())
			}
		})
	}
}

// segapd ended between writing the next plan's files and starting hostapd for them: the numbers are other networks now.
func TestAdoptWithTheNextPlansPorts(t *testing.T) {
	w := newWorld(t)
	up(t, w)
	w.m.Close()
	w.ports(render.Port{Name: "segap-5g-v1", Bridge: "br-sg-g2"}, render.Port{Name: "segap-5g-v2", Bridge: "br-sg-g1"})
	w.m = w.second()
	if w.m.Adopt(radio5) || w.m.bridgeOf("segap-5g-v2") != "br-sg-g2" {
		t.Errorf("a running network was put into %s", w.m.bridgeOf("segap-5g-v2"))
	}
	w.run(8)
	if w.starts() != 2 || !w.m.State("segap-5g").Up {
		t.Error("hostapd wasn't started for the new files")
	}
}

func TestARawKeyMustBeOne(t *testing.T) {
	if _, err := parsePSK("00:00:00:00:00:00 " + strings.Repeat("z", 64)); err == nil {
		t.Error("hostapd refuses the whole list for this line")
	}
	l, err := parsePSK("00:00:00:00:00:00 " + strings.Repeat("a1", 32))
	if err != nil || len(l) != 1 || slices.Contains(l, pass{}) {
		t.Error(l, err)
	}
}

// The names swapped after the facts were read: wlan1 is the device's own connection now, SegAP's adapter is wlan2.
func TestTheRadioIsKnownByItsMAC(t *testing.T) {
	r := radio5
	r.MAC = permMAC
	const other = "02:00:00:00:00:02"
	swap := func(w *world) {
		w.mu.Lock()
		w.delDev("wlan1")
		w.addDev("wlan2", "phy1", permMAC)
		w.mu.Unlock()
		w.otherRadio("phy9", "wlan1", other, "up")
	}
	t.Run("found under its new name", func(t *testing.T) {
		w := newWorld(t)
		swap(w)
		if err := w.m.Start(r); err != nil {
			t.Fatal(err)
		}
		if st := w.m.State("segap-5g"); st.Netdev != "wlan2" || w.called("iw phy phy9") != 0 || w.called("iw phy phy1 interface add") != 1 {
			t.Errorf("%+v", st)
		}
	})
	t.Run("not there", func(t *testing.T) {
		w := newWorld(t)
		w.unplug()
		w.otherRadio("phy9", "wlan1", other, "down")
		err := w.m.Start(r)
		if err == nil || !strings.Contains(err.Error(), "wlan1 is another radio now") || w.called("iw phy") != 0 || w.starts() != 0 {
			t.Fatal("started on another radio: ", err)
		}
		// Later it is plugged in: it was never seen, but the plan knows it.
		w.m.Adopt(r)
		w.run(10)
		w.mu.Lock()
		w.f.Dirs["/sys/bus/usb/devices"] = []string{"usb1", usbIf}
		w.radioOn("phy3", "wlan4")
		w.mu.Unlock()
		w.run(10)
		if st := w.m.State("segap-5g"); !st.Up || st.Netdev != "wlan4" || w.called("iw phy phy9") != 0 {
			t.Errorf("%+v", st)
		}
	})
	t.Run("in use by now", func(t *testing.T) {
		w := newWorld(t)
		swap(w)
		w.file("/sys/class/net/wlan2/operstate", "up\n")
		if err := w.m.Start(r); err == nil || !strings.Contains(err.Error(), "wlan2 has a connection") {
			t.Error(err)
		}
	})
	t.Run("the user chose another radio", func(t *testing.T) {
		w := newWorld(t)
		up(t, w)
		w.otherRadio("phy9", "wlan7", other, "down")
		n := r
		n.Netdev, n.MAC = "wlan7", other
		if err := w.m.Start(n); err != nil || w.called("iw phy phy9 interface add") != 1 {
			t.Error(err)
		}
	})
	t.Run("the kernel doesn't tell it", func(t *testing.T) {
		w := newWorld(t)
		w.file("/sys/class/ieee80211/phy1/macaddress", "00:00:00:00:00:00\n")
		if err := w.m.Start(r); err != nil {
			t.Error("the name is all there is: ", err)
		}
	})
}

func TestTxPower(t *testing.T) {
	const limit = "iw dev segap-5g set txpower limit "
	w := newWorld(t)
	r := radio5
	r.TxPower = 14
	if err := w.m.Start(r); err != nil || w.called(limit+"1400") != 2 { // before the start, and when it is up
		t.Fatal(err)
	}
	w.die() // the new interface doesn't have it any more
	w.run(8)
	if !w.m.State("segap-5g").Up || w.called(limit+"1400") != 4 {
		t.Error("not set after hostapd was started again")
	}
	if err := w.m.SetTxPower("segap-5g", 8); err != nil || w.called(limit+"800") != 1 {
		t.Error(err)
	}
	if err := w.m.SetTxPower("segap-5g", 0); err != nil || w.called("iw dev segap-5g set txpower auto") != 1 {
		t.Error(err)
	}
	if err := w.m.SetTxPower("segap-2g", 8); err == nil {
		t.Error("there is no such access point")
	}
	// A driver that can't do it: the access point works all the same.
	w.f.Fail["iw dev segap-5g set txpower"] = os.ErrInvalid
	if err := w.m.Start(r); err != nil || !strings.Contains(strings.Join(w.logs, "\n"), "transmit power") {
		t.Error(err)
	}
	w = newWorld(t)
	up(t, w)
	if w.called("iw dev segap-5g set txpower") != 0 {
		t.Error("no limit was asked for")
	}
}
