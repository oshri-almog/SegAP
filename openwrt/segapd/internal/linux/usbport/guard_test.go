package usbport

import (
	"flag"
	"os"
	"strings"
	"testing"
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
