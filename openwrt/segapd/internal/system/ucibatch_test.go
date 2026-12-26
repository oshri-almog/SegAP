package system

import (
	"errors"
	"strings"
	"testing"
)

const dfLow = "Filesystem           1K-blocks      Used Available Use% Mounted on\noverlayfs:/overlay        1792      1712        80  96% /\n"

// fullFlash fails every write of the room file, as jffs2 does with its last blocks reserved.
type fullFlash struct{ *Fake }

func (f fullFlash) WriteFile(p string, d []byte) error {
	if p == roomFile {
		return errors.New("no space left on device")
	}
	return f.Fake.WriteFile(p, d)
}

// silentUCI is uci on a full flash: it exits 0, the config is empty afterwards.
type silentUCI struct{ *Fake }

func (f silentUCI) ExecInput(stdin string, argv ...string) error {
	f.Files["/etc/config/firewall"] = nil
	return nil
}

func TestUCIBatchRefusesOnAFullFlash(t *testing.T) {
	f := NewFake()
	f.Queries["df -k /etc"] = dfLow
	err := UCIBatch(fullFlash{f}, "/tmp/segap/.uci", "set firewall.segap_z=zone\ncommit firewall\n")
	if err == nil || !strings.Contains(err.Error(), "flash is full (80 KB left)") {
		t.Fatalf("err %v", err)
	}
	if f.HasCall("uci") {
		t.Fatalf("uci ran: %v", f.Calls)
	}
}

func TestUCIBatchWithRoomWritesAndLeavesNoTrace(t *testing.T) {
	f := NewFake()
	f.Queries["df -k /etc"] = dfLow
	if err := UCIBatch(f, "/tmp/segap/.uci", "set firewall.segap_z=zone\nset firewall.segap_z.name='z'\ncommit firewall\n"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(f.UCI.Show("firewall"), "segap_z=zone") || f.Files[roomFile] != nil {
		t.Fatalf("%s", f.UCI.Show("firewall"))
	}
}

func TestUCIBatchPutsALostConfigBack(t *testing.T) {
	f := NewFake()
	f.Files["/etc/config/firewall"] = []byte("config zone 'lan'\n")
	err := UCIBatch(silentUCI{f}, "/tmp/segap/.uci", "set firewall.segap_z=zone\ncommit firewall\n")
	if err == nil || !strings.Contains(err.Error(), "could not save /etc/config/firewall") {
		t.Fatalf("err %v", err)
	}
	if got := string(f.Files["/etc/config/firewall"]); got != "config zone 'lan'\n" {
		t.Fatalf("not put back: %q", got)
	}
}
