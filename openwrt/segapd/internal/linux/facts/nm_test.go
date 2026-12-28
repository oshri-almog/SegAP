package facts

import (
	"strconv"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// saved puts these Wi-Fi profiles in place of the recorded ones and disconnects every radio.
func saved(t *testing.T, texts ...string) *system.Fake {
	f := zero2w(t)
	edit(t, f, "iw dev", "\t\tssid HomeNet\n", "")
	list, show, args := "", "", ""
	for i, p := range texts {
		uuid := "u" + strconv.Itoa(i)
		list += uuid + ":802-11-wireless\n"
		show += "connection.uuid:" + uuid + "\nconnection.type:802-11-wireless\n" + p + "\n\n"
		args += " " + uuid
	}
	f.Queries[qList] = list
	f.Queries[strings.TrimSpace(qShow)+args] = show
	return f
}

func TestWhoUsesARadio(t *testing.T) {
	const auto = "connection.autoconnect:yes\n"
	for _, c := range []struct {
		name             string
		profiles         []string
		builtIn, adapter string
	}{
		{"nothing saved", nil, "", ""},
		{"bound to no interface: the built-in radio", []string{auto + "802-11-wireless.ssid:Home"}, "Home", ""},
		{"bound to no interface, active on the adapter", []string{auto + "802-11-wireless.ssid:Home\nGENERAL.DEVICES:wlan1"}, "", "Home"},
		{"doesn't connect by itself", []string{"connection.autoconnect:no\n802-11-wireless.ssid:Home"}, "", ""},
		{"doesn't connect by itself, but is active", []string{"connection.autoconnect:no\nconnection.id:my net\nGENERAL.DEVICES:wlan1"}, "", "my net"},
		{"bound by name", []string{auto + "802-11-wireless.ssid:Home\nconnection.interface-name:wlan1"}, "", "Home"},
		{"bound by MAC", []string{auto + "802-11-wireless.ssid:Home\n802-11-wireless.mac-address:00:00:5E:00:53:04"}, "", "Home"},
		{"bound to an adapter that isn't here", []string{auto + "802-11-wireless.ssid:Home\n802-11-wireless.mac-address:00:00:5E:00:53:77"}, "", ""},
		{"bound by a pattern", []string{auto + "802-11-wireless.ssid:Home\nmatch.interface-name:wl*,!wlan0"}, "", "Home"},
		{"bound by a driver", []string{auto + "802-11-wireless.ssid:Home\nmatch.driver:brcm*"}, "Home", ""},
		{"a colon in the name", []string{auto + "802-11-wireless.ssid:My: Net"}, "My: Net", ""},
		{"two", []string{auto + "802-11-wireless.ssid:A\nconnection.interface-name:wlan1", auto + "802-11-wireless.ssid:B"}, "B", "A"},
		{"nothing but a uuid", []string{auto}, "u0", ""},
	} {
		r := radios(t, saved(t, c.profiles...))
		if r[0].InUse != c.builtIn || r[1].InUse != c.adapter {
			t.Errorf("%s: %q %q", c.name, r[0].InUse, r[1].InUse)
		}
	}
}

func TestWithoutNetworkManager(t *testing.T) {
	for _, c := range []struct{ why, connected, idle string }{
		{notInstalled, "HomeNet", ""},
		{notRunning, "HomeNet", ""},
		{hangs, "HomeNet", unknownUse}, // it may well be the Pi's own: the user is asked rather than cut off
	} {
		s := &failing{Fake: zero2w(t), errs: map[string]string{"env LC_ALL=C.UTF-8 nmcli": c.why}}
		if r := radios(t, s); r[0].InUse != c.connected || r[1].InUse != "" {
			t.Errorf("%s: %+v", c.why, r)
		}
		edit(t, s.Fake, "iw dev", "\t\tssid HomeNet\n", "")
		if r := radios(t, s); r[0].InUse != c.idle || r[1].InUse != "" {
			t.Errorf("%s: %+v", c.why, r)
		}
	}
}

func TestAProfileDeletedBetweenTwoQuestions(t *testing.T) {
	f := zero2w(t)
	edit(t, f, "iw dev", "\t\tssid HomeNet\n", "")
	s := &partial{f}
	if r := radios(t, s); r[0].InUse != "HomeNet" {
		t.Fatalf("%+v", r)
	}
}

// partial: nmcli shows the profiles it still has and then fails.
type partial struct{ *system.Fake }

func (p *partial) Query(argv ...string) (string, error) {
	out, err := p.Fake.Query(argv...)
	if err == nil && strings.Contains(strings.Join(argv, " "), "connection.uuid") {
		return out, &exitError{}
	}
	return out, err
}

type exitError struct{}

func (*exitError) Error() string { return "exit status 10: Error: u1 - no such connection profile." }

func TestNmcliText(t *testing.T) {
	if f := splitTerse(`a\:b:c\\:`); len(f) != 3 || f[0] != "a:b" || f[1] != `c\` || f[2] != "" {
		t.Fatalf("%q", f)
	}
	for _, bad := range broken(recorded(t, "zero2w-profiles.txt")) {
		_ = parseProfiles(bad)
		_ = splitTerse(bad)
		_ = matches(splitList(bad), "wlan0")
		f := zero2w(t)
		f.Queries[qList], f.Queries[qStatus] = bad, bad
		_, _ = Radios(f)
		_ = ForeignBoard(f, "eth1")
	}
}

func TestMatches(t *testing.T) {
	for _, c := range []struct {
		list string
		want bool
	}{{"", true}, {"wlan0", true}, {"wlan1", false}, {"wlan1,wlan0", true}, {"!wlan0", false}, {"!wlan1", true}, {"wl*,!wlan0", false},
		{"&wl*", true}, {"&eth*", false}, {"eth0,&wl*", false}, {"[", false}} {
		if matches(splitList(c.list), "wlan0") != c.want {
			t.Errorf("%q: %v", c.list, !c.want)
		}
	}
}
