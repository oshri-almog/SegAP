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
	if !strings.HasSuffix(text, "\n[device-segap-radio]\nmatch-device=mac:"+adapter+"\nmanaged=0\n") {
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
