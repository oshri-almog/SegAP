package host

import (
	"strings"
	"testing"
)

const adapter = "02:00:00:00:00:09"

func adapterBox(t *testing.T) *box {
	b := newBox(t)
	b.iface("wlan1", 9, adapter)
	b.Files[sysNet+"/wlan1/phy80211/macaddress"] = []byte(adapter + "\n")
	b.iface("segap-5g", 10, adapter)
	b.Files[sysNet+"/segap-5g/phy80211/macaddress"] = []byte(adapter + "\n")
	b.told["segap-5g"] = "no" // it must not be asked about
	return b
}

func freed(dev string) func(*box) string {
	return func(b *box) string {
		if b.managed(dev) {
			return dev + " is still NetworkManager's"
		}
		if !b.managed("wlan0") || !b.managed("eth0") {
			return "NetworkManager lost another interface"
		}
		return ""
	}
}

func isHeld(free func(*testing.T) *box, hold func(*box) error) func(*testing.T) *box {
	return func(t *testing.T) *box {
		b := free(t)
		if err := hold(b); err != nil {
			t.Fatal(err)
		}
		return b
	}
}

func managedAgain(dev string) func(*box) string {
	return func(b *box) string {
		if !b.managed(dev) {
			return dev + " wasn't given back"
		}
		return ""
	}
}

func TestHoldRadio(t *testing.T) {
	hold := func(b *box) error { return HoldRadio(b, strings.ToUpper(adapter), true) }
	giveBack := func(b *box) error { return HoldRadio(b, adapter, false) }
	everyFailure(t, adapterBox, hold, freed("wlan1"), giveBack)
	everyFailure(t, adapterBox, hold, freed("wlan1"), func(b *box) error { return ReleaseHeld(b) })
	// NetworkManager keeps it although the file says otherwise.
	stubborn := func(t *testing.T) *box { b := adapterBox(t); b.stubborn["wlan1"] = true; return b }
	everyFailure(t, stubborn, hold, freed("wlan1"), giveBack)
	// Giving it back fails: then it stays held.
	for _, free := range []func(*testing.T) *box{adapterBox, stubborn} {
		everyFailure(t, isHeld(free, hold), giveBack, managedAgain("wlan1"), hold)
	}

	b := adapterBox(t)
	if err := hold(b); err != nil {
		t.Fatal(err)
	}
	text := string(b.Files[RadioFile])
	if !strings.HasSuffix(text, "\n[device-segap-radio]\nmatch-device="+ownNames+"mac:"+adapter+"\nmanaged=0\n") {
		t.Errorf("%s", text)
	}
	calls := len(b.Calls)
	if err := hold(b); err != nil || len(b.Calls) != calls {
		t.Error("holding it twice changed something", err)
	}
	// A second radio, then the first one back.
	if err := HoldRadio(b, "02:00:00:00:00:03", true); err != nil || b.managed("wlan0") {
		t.Fatal(err)
	}
	if err := giveBack(b); err != nil || !b.managed("wlan1") || b.managed("wlan0") {
		t.Fatal("only one of two was to come back", err)
	}
	if err := HoldRadio(b, "wlan1", true); err == nil {
		t.Error("a name is no MAC")
	}
}

func TestHoldRadioWhileUnplugged(t *testing.T) {
	b := newBox(t)
	if err := HoldRadio(b, adapter, true); err != nil || !strings.Contains(string(b.Files[RadioFile]), adapter) {
		t.Error(err)
	}
	b = adapterBox(t)
	b.noNM = true
	if err := HoldRadio(b, adapter, true); err != nil || !strings.Contains(string(b.Files[RadioFile]), adapter) {
		t.Error("NetworkManager doesn't run: the file counts later", err)
	}
	if err := HoldRadio(b, adapter, false); err != nil || b.Files[RadioFile] != nil {
		t.Error(err)
	}
}

func TestReleaseAtShutdown(t *testing.T) {
	b := adapterBox(t)
	if err := HoldRadio(b, adapter, true); err != nil {
		t.Fatal(err)
	}
	b.state = "stopping"
	if err := ReleaseHeld(b); err != nil || b.Files[RadioFile] == nil {
		t.Error("at the next boot NetworkManager would take the radio", err)
	}
	b.state = "degraded"
	if err := ReleaseHeld(b); err != nil || b.Files[RadioFile] != nil {
		t.Error("the radio wasn't given back", err)
	}
}

const boardSerial = "02000000000A"

func boardBox(t *testing.T) *box {
	b := newBox(t)
	dev := "/sys/bus/usb/devices/1-1"
	b.Files[dev+"/idVendor"] = []byte("303a\n")
	b.Files[dev+"/idProduct"] = []byte("4071\n")
	b.Files[dev+"/serial"] = []byte(boardSerial + "\n")
	b.Files[dev+"/1-1:1.0/net/eth1/ifindex"] = []byte("8\n")
	b.Files[dev+"/1-1:1.2/tty/ttyACM0/dev"] = []byte("166:0\n")
	b.iface("eth1", 8, "02:00:00:00:00:0a")
	return b
}

func TestHoldBoards(t *testing.T) {
	hold := func(b *box) error { return HoldBoards(b, []string{boardSerial}) }
	giveBack := func(b *box) error { return HoldBoards(b, nil) }
	everyFailure(t, boardBox, hold, freed("eth1"), giveBack)
	everyFailure(t, boardBox, hold, freed("eth1"), func(b *box) error { return ReleaseHeld(b) })
	stubborn := func(t *testing.T) *box { b := boardBox(t); b.stubborn["eth1"] = true; return b }
	everyFailure(t, stubborn, hold, freed("eth1"), giveBack)
	for _, free := range []func(*testing.T) *box{boardBox, stubborn} {
		everyFailure(t, isHeld(free, hold), giveBack, managedAgain("eth1"), hold)
	}

	b := boardBox(t)
	if err := hold(b); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b.Files[BoardFile]), "02:00:00:00:00:0A") {
		t.Errorf("%s", b.Files[BoardFile])
	}
	if err := HoldBoards(b, []string{"nonsense"}); err == nil {
		t.Error("not a serial")
	}
	// Another board's link: this one goes back.
	if err := HoldBoards(b, []string{"020000000000"}); err != nil || !b.managed("eth1") {
		t.Error("the board is still held", err)
	}
}

// blockedBox is a fresh Raspberry Pi OS: every radio is switched off.
func blockedBox(t *testing.T) *box {
	b := adapterBox(t)
	for i, x := range [][3]string{{"wlan", "phy0", "02:00:00:00:00:03"}, {"bluetooth", "hci0", ""}, {"wlan", "phy1", adapter}} {
		dir := sysRfkill + "/rfkill" + string(rune('0'+i))
		b.Files[dir+"/type"], b.Files[dir+"/name"] = []byte(x[0]+"\n"), []byte(x[1]+"\n")
		b.Files[dir+"/soft"], b.Files[dir+"/hard"] = []byte("1\n"), []byte("0\n")
		if x[2] != "" {
			b.Files[sysPhys+"/"+x[1]+"/macaddress"] = []byte(x[2] + "\n")
		}
	}
	return b
}

func (b *box) switches() string {
	return b.val(sysRfkill+"/rfkill0/soft") + b.val(sysRfkill+"/rfkill1/soft") + b.val(sysRfkill+"/rfkill2/soft")
}

func TestHoldRadioSwitchesItOn(t *testing.T) {
	hold := func(b *box) error { return HoldRadio(b, adapter, true) }
	giveBack := func(b *box) error { return HoldRadio(b, adapter, false) }
	on := func(b *box) string {
		if s := b.switches(); s != "110" {
			return "the switches are " + s
		}
		return freed("wlan1")(b)
	}
	everyFailure(t, blockedBox, hold, on, giveBack)
	everyFailure(t, blockedBox, hold, on, func(b *box) error { return ReleaseHeld(b) })
	stubborn := func(t *testing.T) *box { b := blockedBox(t); b.stubborn["wlan1"] = true; return b }
	everyFailure(t, stubborn, hold, on, giveBack)
	off := func(b *box) string {
		if s := b.switches(); s != "111" {
			return "the switches are " + s
		}
		return managedAgain("wlan1")(b)
	}
	everyFailure(t, isHeld(blockedBox, hold), giveBack, off, hold)

	// The order: NetworkManager is told first, and has it back last.
	b := blockedBox(t)
	if err := hold(b); err != nil {
		t.Fatal(err)
	}
	if last := b.Calls[len(b.Calls)-1]; last != "echo 0 > "+sysRfkill+"/rfkill2/soft" {
		t.Error(last)
	}
	b.Reset()
	if err := giveBack(b); err != nil || b.Calls[0] != "echo 1 > "+sysRfkill+"/rfkill2/soft" {
		t.Error(err, b.Calls)
	}

	// It was on: it stays on when it is given back. Something switched it off meanwhile: the next call helps.
	b = blockedBox(t)
	b.Files[sysRfkill+"/rfkill2/soft"] = []byte("0\n")
	if err := hold(b); err != nil {
		t.Fatal(err)
	}
	calls := len(b.Calls)
	if err := hold(b); err != nil || len(b.Calls) != calls {
		t.Error("holding it twice changed something", err)
	}
	if err := giveBack(b); err != nil || b.switches() != "110" {
		t.Error(err, b.switches())
	}
	if err := hold(b); err != nil {
		t.Fatal(err)
	}
	b.Files[sysRfkill+"/rfkill2/soft"] = []byte("1\n")
	if err := hold(b); err != nil || b.switches() != "110" {
		t.Error("it stays off", err)
	}

	// After a reboot it is on, as the system keeps the last state; what it was before SegAP is still known.
	if err := ReleaseHeld(b); err != nil || b.switches() != "111" {
		t.Error(err, b.switches())
	}
}

// NetworkManager switches the kernel's own IPv6 off on a radio when it first sees it. After a restart of the system with
// SegAP on the radio the kernel's defaults are there, and NetworkManager leaves them so when it gets the radio from SegAP.
func TestHoldRadioIPv6(t *testing.T) {
	hold := func(b *box) error { return HoldRadio(b, adapter, true) }
	giveBack := func(b *box) error { return HoldRadio(b, adapter, false) }
	set := func(b *box, ra, mode string) {
		b.Files[procIPv6+"wlan1/accept_ra"], b.Files[procIPv6+"wlan1/addr_gen_mode"] = []byte(ra+"\n"), []byte(mode+"\n")
	}
	got := func(b *box) string { return b.val(procIPv6+"wlan1/accept_ra") + b.val(procIPv6+"wlan1/addr_gen_mode") }
	fresh := func(t *testing.T) *box { b := adapterBox(t); set(b, "0", "1"); return b }
	restarted := func(t *testing.T) *box {
		b := isHeld(fresh, hold)(t)
		if got(b) != "01" {
			t.Fatal("taking the radio changed it:", got(b))
		}
		set(b, "1", "0")
		return b
	}
	everyFailure(t, fresh, hold, freed("wlan1"), giveBack)

	for name, back := range map[string]func(*box) error{"given back": giveBack, "stop": func(b *box) error { return ReleaseHeld(b) }} {
		b := restarted(t)
		if err := hold(b); err != nil || got(b) != "10" { // as at every start of the access point
			t.Error(name, err, got(b))
		}
		b.Reset()
		if err := back(b); err != nil || got(b) != "01" || !b.managed("wlan1") {
			t.Errorf("%s: %v, accept_ra and addr_gen_mode are %s", name, err, got(b))
		}
		if b.Calls[0] != "echo 0 > "+procIPv6+"wlan1/accept_ra" {
			t.Errorf("%s: NetworkManager has the radio before: %q", name, b.Calls)
		}
	}

	// Another radio's settings are not touched, and the note of one goes with it.
	b := restarted(t)
	if err := HoldRadio(b, "02:00:00:00:00:03", true); err != nil {
		t.Fatal(err)
	}
	if err := HoldRadio(b, "02:00:00:00:00:03", false); err != nil || got(b) != "10" {
		t.Error(err, got(b))
	}
	if err := giveBack(b); err != nil || got(b) != "01" {
		t.Error("the note was lost:", err, got(b))
	}

	// What fails here doesn't keep the radio; a note that makes no sense writes nothing.
	for n := 1; n < 40; n++ {
		b := restarted(t)
		b.arm(n, false)
		err := giveBack(b)
		b.arm(0, false)
		if strings.Contains(b.broke, procIPv6) && (err != nil || !b.managed("wlan1")) {
			t.Error(b.broke, "keeps the radio:", err)
		}
		if err != nil && got(b) != "10" {
			t.Error(b.broke, "the radio stays, but its settings changed:", got(b))
		}
	}
	for _, bad := range []string{"=0,x", "=0,1;", "", "=-1,1"} {
		b := restarted(t)
		b.Files[RadioFile] = []byte(strings.Replace(string(b.Files[RadioFile]), adapter+"=0,1", adapter+bad, 1))
		if err := giveBack(b); err != nil || got(b) != "10" {
			t.Errorf("%q: %v %s", bad, err, got(b))
		}
	}
}

func TestUnmanaged(t *testing.T) {
	b := adapterBox(t)
	if ok, err := Unmanaged(b, "wlan1"); ok || err != nil {
		t.Error(ok, err)
	}
	if ok, err := Unmanaged(b, "segap-5g"); !ok || err != nil {
		t.Error(ok, err)
	}
	b.noNM = true
	if ok, err := Unmanaged(b, "wlan1"); !ok || err != nil {
		t.Error(ok, err)
	}
}
