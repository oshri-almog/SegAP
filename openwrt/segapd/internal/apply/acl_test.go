package apply

import (
	"errors"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// aclCfg: Home (g1, a printer with a fixed IP) and Guest (g2); Guest may print, and reach a phone in Home that has no
// fixed IP.
func aclCfg() string {
	return strings.Replace(two(""), `"groups":`, `"staticLeases":[{"mac":"AA:BB:CC:00:00:01","groupId":"g1","ip":"192.168.10.20"}],`+
		`"acl":{"rev":"4.ab12","rules":[
		 {"id":"print","action":"allow","src":[{"group":"g2"}],"dst":[{"group":"g1","mac":"aa:bb:cc:00:00:01"}],"proto":"tcp","ports":["631"]},
		 {"id":"phone","action":"allow","src":[{"group":"g2"}],"dst":[{"group":"g1","mac":"02:00:00:00:00:0a"}]},
		 {"id":"gone","action":"deny","src":[{"group":"g7"}],"dst":[{"group":"g1"}]}]},"groups":`, 1)
}

func TestAclSetsFollowTheLeases(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	f.Files["/tmp/dhcp.leases"] = []byte("1 02:00:00:00:00:0b 192.168.10.140 other *\n")
	mustApply(t, e, planFor(t, aclCfg(), si))
	// The files come before fw4's reload, which reads them.
	if w, r := index(f, "cat > /tmp/segap/acl/c1"), index(f, "fw4 reload"); w < 0 || r < 0 || w > r || index(f, "cat > /tmp/segap/acl/c2") > r {
		t.Fatalf("files and reload:\n%s", calls(f))
	}
	if string(f.Files["/tmp/segap/acl/c1"]) != "192.168.10.20\n" || string(f.Files["/tmp/segap/acl/c2"]) != "" {
		t.Fatalf("files %q %q", f.Files["/tmp/segap/acl/c1"], f.Files["/tmp/segap/acl/c2"])
	}
	if f.HasCall("nft -f - <<'EOF'\nflush set inet fw4") {
		t.Fatalf("live update right after a reload:\n%s", calls(f))
	}
	// Unchanged leases: nothing.
	f.Reset()
	if err := e.SyncLeases(false); err != nil || len(f.Calls) != 0 {
		t.Fatalf("%v\n%s", err, calls(f))
	}
	// The phone gets a lease (and one outside its network, which doesn't count): its set follows, in place.
	f.Files["/tmp/dhcp.leases"] = []byte("1 02:00:00:00:00:0b 192.168.10.140 other *\n1 02:00:00:00:00:0a 192.168.10.137 phone *\n" +
		"1 02:00:00:00:00:0a 192.168.20.150 phone *\n1 aa:bb:cc:00:00:01 192.168.10.33 printer *\n")
	f.Reset()
	if err := e.SyncLeases(false); err != nil {
		t.Fatal(err)
	}
	want := "nft -f - <<'EOF'\nflush set inet fw4 segap_acl_c1\nadd element inet fw4 segap_acl_c1 { 192.168.10.20, 192.168.10.33 }\n" +
		"flush set inet fw4 segap_acl_c2\nadd element inet fw4 segap_acl_c2 { 192.168.10.137 }\nEOF"
	if !strings.Contains(calls(f), want) {
		t.Fatalf("calls:\n%s\nwant:\n%s", calls(f), want)
	}
	if string(f.Files["/tmp/segap/acl/c2"]) != "192.168.10.137\n" || string(f.Files["/tmp/segap/acl/c1"]) != "192.168.10.20\n192.168.10.33\n" {
		t.Fatal("files not updated")
	}
	if got := e.AclAddrs(); len(got["segap_acl_c2"]) != 1 {
		t.Fatalf("addrs %v", got)
	}
	// The same plan again (no fw4 reload): the sets stay as they are.
	f.Reset()
	mustApply(t, e, planFor(t, aclCfg(), si))
	if f.HasCall("fw4 reload") || f.HasCall("nft -f - <<'EOF'\nflush set inet fw4") || f.HasCall("cat > /tmp/segap/acl/") {
		t.Fatalf("calls:\n%s", calls(f))
	}
}

// After a daemon restart the sets are put in place at the first apply even when the firewall is unchanged.
func TestAclSetsAfterARestartWithoutReload(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, aclCfg(), si))
	f.Files["/tmp/dhcp.leases"] = []byte("1 02:00:00:00:00:0a 192.168.10.137 phone *\n")
	e = NewEngine(f, DefaultPaths(), t.Logf)
	f.Reset()
	mustApply(t, e, planFor(t, aclCfg(), si))
	if f.HasCall("fw4 reload") || !f.HasCall("nft -f - <<'EOF'\nflush set inet fw4 segap_acl_c1\nadd element inet fw4 segap_acl_c1 { 192.168.10.20 }") ||
		string(f.Files["/tmp/segap/acl/c2"]) != "192.168.10.137\n" {
		t.Fatalf("calls:\n%s", calls(f))
	}
}

// A set fw4 doesn't have (its reload failed, or hasn't happened) is left to its file.
func TestAclMissingSetIsTolerated(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, aclCfg(), si))
	f.Fail["nft -f -"] = errors.New("nft -f -: exit status 1: Error: Could not process rule: No such file or directory")
	f.Files["/tmp/dhcp.leases"] = []byte("1 02:00:00:00:00:0a 192.168.10.137 phone *\n")
	f.Reset()
	if err := e.syncAcl(e.Applied(), false); err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(calls(f), "nft -f -"); n != 3 || string(f.Files["/tmp/segap/acl/c2"]) != "192.168.10.137\n" {
		t.Fatalf("calls (%d):\n%s", n, calls(f))
	}
	// Another error is one.
	f.Fail["nft -f -"] = system.ErrFake
	f.Files["/tmp/dhcp.leases"] = []byte("")
	if err := e.syncAcl(e.Applied(), false); err == nil {
		t.Fatal("no error")
	}
}

func TestStopRemovesTheAclFiles(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, aclCfg(), si))
	if ownCount(f, "firewall") == 0 || f.Files["/tmp/segap/acl/c1"] == nil {
		t.Fatal("not applied")
	}
	f.Queries["nft list tables"] = "table inet fw4\ntable inet segap\n"
	if err := e.Stop(); err != nil {
		t.Fatal(err)
	}
	for p := range f.Files {
		if strings.HasPrefix(p, "/tmp/segap/acl") {
			t.Errorf("file %s left", p)
		}
	}
	for _, s := range f.UCI.Sections("firewall") {
		if strings.HasPrefix(s.Name, "segap_acl") {
			t.Errorf("section %s left", s.Name)
		}
	}
}

// A share that no longer has a client set: its file goes.
func TestAclStaleFileIsRemoved(t *testing.T) {
	si := mt1300(t)
	f, e := router(t, si)
	mustApply(t, e, planFor(t, aclCfg(), si))
	f.Reset()
	mustApply(t, e, planFor(t, strings.Replace(aclCfg(), `"mac":"02:00:00:00:00:0a"`, `"mac":"aa:bb:cc:00:00:01"`, 1), si))
	if f.Files["/tmp/segap/acl/c2"] != nil || f.Files["/tmp/segap/acl/c1"] == nil || !f.HasCall("rm -f /tmp/segap/acl/c2") {
		t.Fatalf("calls:\n%s", calls(f))
	}
}

func TestAclStatus(t *testing.T) {
	f, c, _ := newController(t)
	applyCfg(t, c, aclCfg(), 0)
	st := c.Status().Acl
	if st == nil || st.Rev != "4.ab12" || st.Rules != 3 || !st.Applied || st.Error != "" {
		t.Fatalf("status %+v", st)
	}
	want := []string{"gone: network g7 isn't on this router", "phone: no fixed IP or lease for 02:00:00:00:00:0a yet"}
	if strings.Join(st.Skipped, "|") != strings.Join(want, "|") {
		t.Fatalf("skipped %v", st.Skipped)
	}
	// The phone gets a lease: it is enforced.
	f.Files["/tmp/dhcp.leases"] = []byte("1 02:00:00:00:00:0a 192.168.10.137 phone *\n")
	if err := c.Engine.SyncLeases(false); err != nil {
		t.Fatal(err)
	}
	if st := c.Status().Acl; len(st.Skipped) != 1 {
		t.Fatalf("skipped %v", st.Skipped)
	}
	// Stopped: nothing applied.
	if err := c.Stop(true); err != nil {
		t.Fatal(err)
	}
	if st := c.Status().Acl; st == nil || st.Applied || st.Error != "SegAP isn't running" || st.Rev != "4.ab12" {
		t.Fatalf("stopped %+v", st)
	}
	// Every rule skipped: nothing could be applied.
	applyCfg(t, c, strings.Replace(two(""), `"groups":`, `"acl":{"rev":"5","rules":[{"id":"x","action":"deny","src":[{"group":"g7"}],"dst":[{"group":"g1"}]}]},"groups":`, 1), 0)
	if st := c.Status().Acl; st.Applied || st.Error == "" || st.Rules != 1 {
		t.Fatalf("all skipped %+v", st)
	}
	// No share: no report.
	applyCfg(t, c, two(""), 0)
	if c.Status().Acl != nil {
		t.Fatal("report without a share")
	}
}
