package apply

import (
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// UCI's `set` of a changed value moves the option to the end of its section (OpenWrt 22.03's uci; the fake does
// the same with RealOrder): giving a radio back must put its options back in their order too.

// glRadios: radio options after htmode, as on a GL router (country, cell density, the radio's path...).
func glRadios(t *testing.T, f *system.Fake) {
	t.Helper()
	if err := f.UCI.Batch("set wireless.radio0.country='US'\nset wireless.radio0.cell_density='0'\n" +
		"set wireless.radio1.country='US'\nset wireless.radio1.path='1e140000.pcie/pci0000:00/0000:00:01.0/0000:02:00.0'\n"); err != nil {
		t.Fatal(err)
	}
}

// radioLines are the `uci show wireless` lines of radio r, in order.
func radioLines(show, r string) string {
	var out []string
	for _, l := range strings.Split(show, "\n") {
		if strings.HasPrefix(l, "wireless."+r+".") {
			out = append(out, l)
		}
	}
	return strings.Join(out, "\n")
}

func TestStopPutsTheRadiosOptionsBackInTheirOrder(t *testing.T) {
	si := freeRadios(t)
	f, e := router(t, si)
	glRadios(t, f)
	f.UCI.RealOrder = true
	before := f.UCI.Show("wireless")
	p := planFor(t, two(`"bands":["2g","5g"],"txPower":14,"width5":40`), si)
	e.NoteRadioOrder(p)
	if got := string(f.Files["/etc/segap/radio-order.json"]); !strings.Contains(got, `"radio0":["type","band","channel","htmode","country","cell_density"]`) ||
		!strings.Contains(got, `"radio1":["type","band","channel","htmode","country","path"]`) {
		t.Fatalf("order not kept: %s", got)
	}
	mustApply(t, e, p)
	// What real UCI does: the changed options went to the end.
	if now := f.UCI.Show("wireless"); radioLines(now, "radio0") == radioLines(before, "radio0") {
		t.Fatalf("the fake didn't reorder:\n%s", now)
	}
	f.Reset()
	if err := e.Stop(); err != nil {
		t.Fatal(err)
	}
	if got := f.UCI.Show("wireless"); got != before {
		t.Fatalf("wireless not as before:\n%s\nwas:\n%s\ncalls:\n%s", got, before, calls(f))
	}
	if _, ok := f.Files["/etc/segap/radio-order.json"]; ok {
		t.Fatal("the order file is left")
	}
	// A second note on a router SegAP manages already keeps nothing new (radio-orig.json knows the radios).
	f2, e2 := router(t, si)
	f2.UCI.RealOrder = true
	mustApply(t, e2, p)
	f2.Reset()
	e2.NoteRadioOrder(p)
	if len(f2.Calls) != 0 {
		t.Fatalf("%s", calls(f2))
	}
}

func TestARadioGivenBackByAnApplyGetsItsOrderBack(t *testing.T) {
	si := freeRadios(t)
	f, e := router(t, si)
	glRadios(t, f)
	f.UCI.RealOrder = true
	before := f.UCI.Show("wireless")
	p := planFor(t, two(`"bands":["2g","5g"],"txPower":14,"width5":40`), si)
	e.NoteRadioOrder(p)
	mustApply(t, e, p)
	// Back to 2.4 GHz only: radio1 gets its settings and its order back; radio0's order is still kept.
	p2 := planFor(t, two(`"txPower":14`), si)
	e.NoteRadioOrder(p2)
	mustApply(t, e, p2)
	if got := radioLines(f.UCI.Show("wireless"), "radio1"); got != radioLines(before, "radio1") {
		t.Fatalf("radio1:\n%s\nwas:\n%s", got, radioLines(before, "radio1"))
	}
	if got := string(f.Files["/etc/segap/radio-order.json"]); !strings.Contains(got, `"radio0"`) || strings.Contains(got, `"radio1"`) {
		t.Fatalf("%s", got)
	}
	if err := e.Stop(); err != nil {
		t.Fatal(err)
	}
	if got := f.UCI.Show("wireless"); got != before {
		t.Fatalf("wireless not as before:\n%s\nwas:\n%s", got, before)
	}
}

func TestTheControllerKeepsTheOrderBeforeItsApply(t *testing.T) {
	si := freeRadios(t)
	f := system.NewFake()
	f.SeedFromSysInfo(si)
	glRadios(t, f)
	f.UCI.RealOrder = true
	c := controller(t, f, si, &clock{uptime: 100, boot: "boot-1"})
	before := f.UCI.Show("wireless")
	applyCfg(t, c, two(`"bands":["2g","5g"],"txPower":14,"width5":40`), 0)
	if radioLines(f.UCI.Show("wireless"), "radio0") == radioLines(before, "radio0") {
		t.Fatal("the fake didn't reorder")
	}
	if _, ok := f.Files["/etc/segap/radio-order.json"]; !ok {
		t.Fatalf("no order kept:\n%s", calls(f))
	}
	if err := c.Stop(true); err != nil {
		t.Fatal(err)
	}
	if got := f.UCI.Show("wireless"); got != before {
		t.Fatalf("wireless not as before:\n%s\nwas:\n%s", got, before)
	}
}
