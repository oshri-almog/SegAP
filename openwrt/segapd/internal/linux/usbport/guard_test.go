package usbport

import (
	"flag"
	"os"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

var update = flag.Bool("update", false, "write the golden files")

func golden(t *testing.T, name, got string) {
	t.Helper()
	file := "testdata/" + name
	if *update {
		if err := os.WriteFile(file, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != got {
		t.Errorf("%s differs:\n%s", name, got)
	}
}

// test/linux/usbport/container.sh loads the same files into a real kernel and tries them.
func TestGuard(t *testing.T) {
	ssh := []int{22}
	for name, g := range map[string]guard{
		"off":           {role: Off, addr: offIP, manage: false, ssh: ssh}, // SSH is open in off in any case
		"off-no-addr":   {role: Off, manage: true, ssh: ssh},
		"lan":           {role: Lan, addr: "192.168.198.1", manage: true, onward: true, ssh: []int{22, 2222}},
		"lan-no-daemon": {role: Lan, addr: "192.168.198.1", manage: true, ssh: ssh},
		"lan-closed":    {role: Lan, addr: "192.168.198.1", onward: true, ssh: ssh},
		"wan":           {role: Wan, addr: "10.48.1.2", host: "10.48.1.1", manage: true, ssh: ssh},
		"wan-no-lease":  {role: Wan, manage: true, ssh: ssh},
		"wan-closed":    {role: Wan, addr: "10.48.1.2", host: "10.48.1.1", ssh: ssh},
	} {
		g.web = []int{8443}
		text := g.text()
		golden(t, "guard-"+name+".nft", text)
		if strings.Contains(text, "inet segap") {
			t.Errorf("%s: the engine would take this table for its main one", name)
		}
		// Without an answer's direction nothing goes to the cable in lan, nor comes from it in wan, whatever sgfw marks.
		if fwd := text[strings.Index(text, "chain forward"):]; g.role != Off && strings.Count(fwd, "ct direction reply") != 1 {
			t.Errorf("%s: more than answers:\n%s", name, fwd)
		}
	}
}

func TestSshPorts(t *testing.T) {
	b := newBoard(t)
	if got := b.p.sshPorts(); len(got) != 1 || got[0] != 22 {
		t.Error(got)
	}
	b.Files["/etc/ssh/sshd_config"] = []byte("#Port 22\nPort 2222\nMatch User x\n Port 1\n")
	b.Files["/etc/ssh/sshd_config.d/a.conf"] = []byte("port 2022\n")
	if got := portSet(b.p.sshPorts()); got != "{ 2222, 2022 }" {
		t.Error(got)
	}
}

// The ports of the web page and of SSH are those of their settings, also when these change while the port works. The old
// ones stay open: the programs listen there until they are started again.
func TestTheGuardFollowsThePorts(t *testing.T) {
	b := newBoard(t)
	b.Files[platform.WebFile] = []byte(`{"port":9443}`)
	b.must(b.p.store(with(Lan)))
	b.must(b.p.Up())
	open := func(when, ports string) {
		t.Helper()
		if !strings.Contains(b.guard, "tcp dport "+ports+" accept") || strings.Count(b.guard, ports) != 2 {
			t.Errorf("%s: %s", when, b.guard)
		}
	}
	open("at the start", "{ 22, 9443 }")
	b.run(20)
	plugs, loads := b.plugs, 0
	b.Calls = nil
	count := func() int {
		n := 0
		for _, c := range b.Calls {
			if strings.HasPrefix(c, "nft -f ") {
				n++
			}
		}
		return n
	}
	for _, c := range []struct{ when, file, text, ports string }{
		{"another port", platform.WebFile, `{"port":10443}`, "{ 22, 9443, 10443 }"},
		{"a broken file", platform.WebFile, `{"port":`, "{ 22, 9443, 10443, 8443 }"},
		{"no port", platform.WebFile, `{"port":70000}`, "{ 22, 9443, 10443, 8443 }"}, // the same again: nothing to load
		{"an old one", platform.WebFile, `{"port":9443}`, "{ 22, 9443, 10443, 8443 }"},
		{"SSH's", "/etc/ssh/sshd_config", "Port 2222\n", "{ 22, 2222, 9443, 10443, 8443 }"},
	} {
		b.Files[c.file] = []byte(c.text)
		b.run(6)
		open(c.when, c.ports)
		if c.when != "no port" && c.when != "an old one" {
			loads++
		}
		if n := count(); n != loads {
			t.Errorf("%s: the table was loaded %d times, not %d", c.when, n, loads)
		}
	}
	if b.plugs != plugs {
		t.Error("the connected device noticed it")
	}

	// nft refuses the table: it is tried again, once a minute.
	b.nftFails = true
	b.Files[platform.WebFile] = []byte(`{"port":7443}`)
	b.run(130)
	if n := count() - loads; n < 2 || n > 4 {
		t.Errorf("%d tries in 130 seconds", n)
	}
	open("the old table stays", "{ 22, 2222, 9443, 10443, 8443 }")
	b.nftFails = false
	b.run(70)
	const all = "{ 22, 2222, 9443, 10443, 8443, 7443 }"
	open("it works again", all)

	// Another role, a new watcher and a table that got lost change nothing about that; a restart of the port does.
	b.w = &watcher{p: b.p}
	b.guard = ""
	b.run(6)
	open("loaded again", all)
	c := with(Lan)
	c.Lan.IP = "192.168.77.1"
	b.must(b.p.bring(c))
	open("a re-plug", all)
	b.must(b.p.Down())
	b.must(b.p.Up())
	open("taken down and up", "{ 2222, 7443 }")
}

// Off has no rule for open connections: without the old port the login over the cable that changed it would be cut off.
func TestSSHStaysOpenInOff(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	b.run(10)
	b.Files["/etc/ssh/sshd_config"] = []byte("Port 2222\n")
	b.run(6)
	if strings.Count(b.guard, "tcp dport { 22, 2222 } accept") != 2 {
		t.Error(b.guard)
	}
	b.reboot()
	if strings.Count(b.guard, "tcp dport { 2222 } accept") != 2 {
		t.Error(b.guard)
	}
}
