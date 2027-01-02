package wifi

import (
	"strings"
	"testing"
	"time"
)

// goDeaf makes the adapter deaf: hostapd still answers and lists its devices, but nothing is heard.
func goDeaf(w *world) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.deaf, w.nextName = true, "wlan4"
}

// busy is an access point with n devices that ran for a minute.
func busy(t *testing.T, w *world, n int) *fakeHostapd {
	h := up(t, w)
	w.run(6)
	for i, mac := range []string{devA, devB, devC}[:n] {
		h.join(mac, 1+i%2, pwA)
	}
	w.run(60)
	if w.starts() != 1 {
		t.Fatal("a healthy access point was started again")
	}
	return h
}

func (w *world) unbinds() int {
	return w.called("echo " + usbIf + " > /sys/bus/usb/drivers/" + w.driver() + "/unbind")
}

func TestADeafAdapter(t *testing.T) {
	w := newWorld(t)
	busy(t, w, 2)
	goDeaf(w)
	w.run(100)
	if w.starts() != 1 {
		t.Fatal("too early")
	}
	w.run(35)
	if w.starts() != 2 || w.unbinds() != 0 {
		t.Fatalf("first hostapd: %d starts, %d unbinds", w.starts(), w.unbinds())
	}
	w.run(100)
	if w.unbinds() != 1 || w.starts() != 3 {
		t.Fatalf("then the driver: %d starts, %d unbinds", w.starts(), w.unbinds())
	}
	st := w.m.State("segap-5g")
	if !st.Up || st.Netdev != "wlan4" || !strings.Contains(st.Note, "lost all 2 devices at once") || !strings.Contains(st.Note, "driver was loaded again") {
		t.Errorf("%+v", st)
	}
	h := w.hostapd()
	h.join(devA, 1, pwA)
	h.join(devB, 2, pwB)
	w.run(400)
	if w.starts() != 3 {
		t.Error("the cured adapter was started again")
	}
	// The same again: hostapd didn't help before, so the driver comes first. That was the third restart in a row.
	goDeaf(w)
	w.run(140)
	if w.unbinds() != 2 || w.starts() != 4 {
		t.Fatalf("%d starts, %d unbinds", w.starts(), w.unbinds())
	}
	h = w.hostapd()
	h.join(devA, 1, pwA)
	h.join(devB, 2, pwB)
	w.run(60)
	goDeaf(w)
	w.run(150)
	if w.unbinds() != 2 || w.starts() != 4 {
		t.Fatalf("the fourth in a row came without a pause: %d starts, %d unbinds", w.starts(), w.unbinds())
	}
	if st := w.m.State("segap-5g"); !strings.Contains(st.Note, "USB connection disturbed") {
		t.Error(st.Note)
	}
	if n := strings.Count(strings.Join(w.logs, "\n"), "USB connection disturbed"); n != 1 {
		t.Errorf("logged %d times", n)
	}
	w.run(200)
	if w.unbinds() != 3 {
		t.Fatal("it was not tried again after 5 minutes")
	}
	// And again: now the pause is 15 minutes, but it is never given up.
	h = w.hostapd()
	h.join(devA, 1, pwA)
	h.join(devB, 2, pwB)
	w.run(60)
	goDeaf(w)
	w.run(600)
	if w.unbinds() != 3 {
		t.Fatal("the fifth came too early")
	}
	w.run(400)
	if w.unbinds() != 4 {
		t.Fatal("it was given up")
	}
	// A calm half hour, and it starts from the beginning.
	h = w.hostapd()
	h.join(devA, 1, pwA)
	h.join(devB, 2, pwB)
	w.run(1900)
	goDeaf(w)
	w.run(300)
	if w.unbinds() != 5 {
		t.Error("the pause goes on after a calm phase")
	}
	// Only this one USB interface was ever written to (world.WriteFile checks the rest).
	for _, c := range []string{"modprobe", "usbreset", "uhubctl", "ip link set dev wlan"} {
		if w.called(c) != 0 {
			t.Error(c)
		}
	}
}

func TestADeafAdapterThatHostapdDropsFrom(t *testing.T) {
	w := newWorld(t)
	h := busy(t, w, 2)
	goDeaf(w)
	w.run(15) // the frames without an answer
	h.leave(devA)
	h.leave(devB)
	w.run(120)
	if w.starts() != 2 {
		t.Errorf("%d starts", w.starts())
	}
}

func TestAHostapdRestartThatHelps(t *testing.T) {
	w := newWorld(t)
	busy(t, w, 2)
	goDeaf(w)
	w.run(135)
	w.mu.Lock()
	w.deaf = false
	w.mu.Unlock()
	w.hostapd().join(devA, 1, pwA)
	w.run(600)
	if w.starts() != 2 || w.unbinds() != 0 {
		t.Errorf("%d starts, %d unbinds", w.starts(), w.unbinds())
	}
}

func TestAQuietRadioIsLeftAlone(t *testing.T) {
	const night = 4 * 3600
	t.Run("nobody was ever there", func(t *testing.T) {
		w := newWorld(t)
		up(t, w)
		w.run(night)
		if w.starts() != 1 {
			t.Errorf("%d starts", w.starts())
		}
	})
	t.Run("the last one said goodbye", func(t *testing.T) {
		w := newWorld(t)
		h := busy(t, w, 2)
		h.leave(devA)
		w.run(20)
		h.leave(devB)
		w.run(night)
		if w.starts() != 1 {
			t.Errorf("%d starts", w.starts())
		}
	})
	t.Run("strangers are heard", func(t *testing.T) {
		w := newWorld(t)
		h := busy(t, w, 1)
		h.with(func() { h.seen = 40 * time.Second; h.stas[0].away = true })
		w.run(200)
		h.leave(devA)
		w.run(night)
		if w.starts() != 1 {
			t.Errorf("%d starts", w.starts())
		}
	})
	t.Run("the last one was carried away", func(t *testing.T) {
		w := newWorld(t)
		h := busy(t, w, 1)
		h.with(func() { h.stas[0].away = true })
		w.run(310)
		h.leave(devA)
		w.nextName = "wlan1"
		w.run(night)
		// One round, then quiet until something is heard again.
		if w.starts() != 3 || w.unbinds() != 1 {
			t.Errorf("%d starts, %d unbinds", w.starts(), w.unbinds())
		}
		// The next evening the silence that counts is twice as long.
		h = w.hostapd()
		h.join(devA, 1, pwA)
		w.run(60)
		h.with(func() { h.stas[0].away = true })
		w.run(310)
		h.leave(devA)
		w.run(300)
		if w.starts() != 3 {
			t.Error("it learned nothing")
		}
	})
}

func TestSleepingDevicesAreNotLost(t *testing.T) {
	w := newWorld(t)
	h := busy(t, w, 2)
	// Nothing comes from them for hours, but they answer a poll.
	h.with(func() {
		for _, s := range h.stas {
			s.away = true
		}
	})
	for i := 0; i < 250; i++ {
		w.run(10)
		if h.got("POLL_STA") > 0 {
			h.with(func() {
				for _, s := range h.stas {
					s.heard = w.now()
				}
			})
			h.event("<3>AP-STA-POLL-OK " + devA)
		}
	}
	if w.starts() != 1 || h.got("POLL_STA") == 0 {
		t.Errorf("%d starts, %d polls", w.starts(), h.got("POLL_STA"))
	}
}

func TestADriverThatSaysNothingOfPolls(t *testing.T) {
	w := newWorld(t)
	w.tuning = func(h *fakeHostapd) { h.noPolls = true }
	h := busy(t, w, 2)
	// Two phones asleep for 8 minutes, still on hostapd's list, and no answers reported.
	h.with(func() { h.stas[0].away, h.stas[1].away = true, true })
	w.run(480)
	h.with(func() { h.stas[0].away = false })
	w.run(120)
	if w.starts() != 1 {
		t.Error("sleeping devices lost their network")
	}
}

func TestSegapdDisconnectedThemItself(t *testing.T) {
	w := newWorld(t)
	h := busy(t, w, 2)
	w.psk("password-3", "password-4")
	if err := w.m.ReloadPasswords("segap-5g"); err != nil {
		t.Fatal(err)
	}
	h.leave(devA)
	h.leave(devB)
	w.run(4000)
	if w.starts() != 1 {
		t.Errorf("%d starts", w.starts())
	}
}

func TestNobodyIsHeardAnyMore(t *testing.T) {
	w := newWorld(t)
	h := up(t, w)
	h.with(func() { h.seen = 10 * time.Second }) // a street with people
	w.run(1800)
	goDeaf(w)
	w.run(3*3600 - 60)
	if w.starts() != 1 {
		t.Fatal("too early")
	}
	w.run(300)
	if w.unbinds() != 1 || w.deaf {
		t.Errorf("%d unbinds", w.unbinds())
	}
}

func TestTheDriverStep(t *testing.T) {
	sick := func(t *testing.T) *world {
		w := newWorld(t)
		busy(t, w, 2)
		goDeaf(w)
		return w
	}
	t.Run("a bind that fails is tried again", func(t *testing.T) {
		w := sick(t)
		w.bindFails = 3
		w.run(400)
		if !w.m.State("segap-5g").Up || w.binds != 1 {
			t.Errorf("%+v", w.m.State("segap-5g"))
		}
	})
	t.Run("a driver that hangs", func(t *testing.T) {
		w := sick(t)
		slow := make(chan struct{})
		w.slowDrv = slow
		w.run(300)
		if st := w.m.State("segap-5g"); st.Up || !strings.Contains(st.Reason, "unplug") {
			t.Errorf("%+v", st)
		}
		w.mu.Lock()
		w.slowDrv = nil
		w.mu.Unlock()
		close(slow)
		eventually(t, "it goes on", func() bool { w.run(1); return w.m.State("segap-5g").Up })
	})
	t.Run("unplugged in the middle", func(t *testing.T) {
		w := sick(t)
		w.bindFails = 1000
		w.run(260)
		w.unplug()
		w.run(300)
		if st := w.m.State("segap-5g"); !strings.Contains(st.Reason, "isn't plugged in") {
			t.Errorf("%+v", st)
		}
		w.plug("phy8", "wlan1")
		w.run(10)
		if !w.m.State("segap-5g").Up {
			t.Error("not started")
		}
	})
	for _, how := range []string{"stop", "start", "another segapd stops", "another segapd adopts"} {
		t.Run(how+" in the middle", func(t *testing.T) {
			w := sick(t)
			w.bindFails = 1
			w.run(135)
			for i := 0; w.unbinds() == 0 && i < 200; i++ {
				w.run(1)
			}
			w.run(5)
			if w.binds != 0 {
				t.Fatal("not in the middle")
			}
			w.bindFails = 0
			other := New(w, w.m.Logf)
			other.RunDir, other.Now, other.Sleep = w.dir, w.now, w.m.Sleep
			defer other.Close()
			var err error
			running := false
			switch how {
			case "stop":
				err = w.m.Stop("segap-5g")
			case "start":
				err, running = w.m.Start(radio5), true
			case "another segapd stops":
				err = other.StopAll()
			case "another segapd adopts":
				w.m = other
				other.Adopt(radio5)
				w.run(15)
				running = true
			}
			if err != nil || w.binds != 1 || !w.has("wlan4") || w.has("segap-5g") != running {
				t.Errorf("%v, %d binds, %d unbinds, %+v", err, w.binds, w.unbinds(), w.m.State("segap-5g"))
			}
		})
	}
	t.Run("the adapter carries a connection", func(t *testing.T) {
		w := sick(t)
		w.f.Files["/sys/class/net/wlan1/operstate"] = []byte("up\n")
		w.run(400)
		if w.unbinds() != 0 || !strings.Contains(w.m.State("segap-5g").Note, "wlan1 has a connection") {
			t.Error(w.m.State("segap-5g").Note)
		}
	})
	t.Run("a radio that isn't on USB", func(t *testing.T) {
		w := sick(t)
		w.f.Links["/sys/class/ieee80211/phy1/device"] = "../../../mmc1:0001:1"
		w.run(4000)
		if w.unbinds() != 0 || w.starts() != 2 {
			t.Errorf("%d unbinds, %d starts", w.unbinds(), w.starts())
		}
	})
}
