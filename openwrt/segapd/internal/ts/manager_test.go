package ts

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const sockG1 = "/var/run/segap/ts/g1.sock"

// home: g1 uses exit node 100.101.102.103 and shares its subnet.
func home(extra string) string {
	return cfgJSON(extra, group("g1", "Home", 10, `,"exitNodeIp":"100.101.102.103","exitNodeName":"home-server","shareSubnet":true`))
}

// started runs passes until g1's tailscaled was spawned; it returns its pid.
func (r *rig) started() int {
	r.t.Helper()
	r.pass() // slot, binary found, its capabilities in the background
	r.pass() // namespace, link, private /etc, tailscaled
	sp := r.spawned("tailscaled --tun=tailscale0")
	if len(sp) != 1 {
		r.t.Fatalf("tailscaled spawned %d times:\n%s", len(sp), r.callsText())
	}
	return r.m.nodes["g1"].pid
}

func TestCapabilities132Against1106(t *testing.T) {
	r := newRig(t, false)
	r.install("/usr/sbin", "1.32.3", false)
	old := FindBinary(r.f, nil)
	Detect(r.f, old)
	if old.Source != "router" || old.Version != "1.32.3" || old.Set || old.NoLogs || !old.UpJSON || !old.UpTimeout || !old.AuthKeyFile {
		t.Fatalf("1.32.3: %+v", old)
	}
	r.install("/mnt/segap/segap/tailscale", "1.106.6", true)
	st := FindStorage(r.f, "", "/mnt")
	nb := FindBinary(r.f, st)
	Detect(r.f, nb)
	if nb.Source != "storage" || nb.Version != "1.106.6" || !nb.Set || !nb.NoLogs {
		t.Fatalf("1.106.6: %+v", nb)
	}
	spec := render.TsNode{Socket: sockG1, Hostname: "segap-home", Exit: "100.101.102.103", Share: true, Subnet: "192.168.10.0/24"}
	if got := strings.Join(setArgs(spec, nb), " "); got != "/mnt/segap/segap/tailscale/tailscale --socket="+sockG1+
		" set --hostname=segap-home --exit-node=100.101.102.103 --exit-node-allow-lan-access=false --advertise-routes=192.168.10.0/24" {
		t.Errorf("1.106 set: %s", got)
	}
	// 1.32.3 has no "tailscale set": every change is "up --reset" with every flag.
	if got := strings.Join(setArgs(spec, old), " "); got != "/usr/sbin/tailscale --socket="+sockG1+" up --reset --hostname=segap-home "+
		"--accept-dns=false --accept-routes=false --netfilter-mode=off --exit-node=100.101.102.103 --exit-node-allow-lan-access=false "+
		"--advertise-routes=192.168.10.0/24 --timeout=30s" {
		t.Errorf("1.32 up: %s", got)
	}
}

func TestStorageDetection(t *testing.T) {
	r := newRig(t, true)
	if st := FindStorage(r.f, "", "/mnt"); st == nil || st.Path != "/mnt/segap" || st.FS != "ext4" || st.Error != "" {
		t.Fatalf("auto: %+v", st)
	}
	// Configured on the flash or in RAM: refused (77 MB would fill them).
	r.f.Dirs["/"] = []string{"data", "mnt"}
	if st := FindStorage(r.f, "/data", "/mnt"); st == nil || st.Error == "" || st.Usable() {
		t.Fatalf("flash: %+v", st)
	}
	r.f.Dirs["/tmp"] = []string{"x"}
	if st := FindStorage(r.f, "/tmp/x", "/mnt"); st.Usable() {
		t.Fatalf("tmpfs: %+v", st)
	}
	// An SD card that isn't mounted leaves an empty /mnt/segap on the flash: no storage.
	r.f.Files["/proc/mounts"] = []byte("overlayfs:/overlay / overlay rw 0 0\n")
	if st := FindStorage(r.f, "", "/mnt"); st != nil {
		t.Fatalf("unmounted: %+v", st)
	}
	if b := FindBinary(r.f, nil); b != nil {
		t.Fatalf("no binary expected: %+v", b)
	}
}

func TestRAMGuard(t *testing.T) {
	for _, c := range []struct {
		avail int
		ok    bool
	}{{95, false}, {96, true}, {110, true}, {40, false}} {
		if RAMAllows(c.avail) != c.ok {
			t.Errorf("%d MB: %v", c.avail, !c.ok)
		}
	}
	r := newRig(t, true)
	r.setConfig(home(""))
	r.f.Files["/proc/meminfo"] = []byte("MemTotal: 245000 kB\nMemAvailable:    92160 kB\n")
	r.pass()
	r.pass()
	if len(r.spawned("tailscaled")) != 0 {
		t.Fatal("started with 90 MB available")
	}
	ns := r.m.Nodes(r.cfg)["g1"]
	if ns.State != "refused" || !strings.Contains(ns.Error, "not enough memory for another Tailscale node") {
		t.Fatalf("%+v", ns)
	}
	r.f.Files["/proc/meminfo"] = []byte("MemAvailable:    98304 kB\n")
	r.clk.advance(RAMRetry)
	r.pass()
	if len(r.spawned("tailscaled")) != 1 {
		t.Fatalf("not started with 96 MB available:\n%s", r.callsText())
	}
}

func TestNodeSetupAndPrivateEtc(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	res := r.pass()
	if !res.Changed {
		t.Fatal("first pass: facts not changed")
	}
	if string(r.f.Files["/etc/segap/ts/g1/slot"]) != "1\n" {
		t.Fatalf("slot: %q", r.f.Files["/etc/segap/ts/g1/slot"])
	}
	r.started()
	text := r.callsText()
	for _, want := range []string{
		"ip netns add sgts-g1\n",
		"ip link add sg1 type veth peer name sg1p netns sgts-g1\n",
		"echo 2 > /proc/sys/net/ipv4/conf/sg1/rp_filter\n",
		"ip -n sgts-g1 rule add pref 120 iif tailscale0 lookup main\n",
		"ip netns exec sgts-g1 nft -f /var/run/segap/ts/g1/netns.nft\n",
		"ip route replace default via 198.18.1.2 dev sg1 table 60001\n",
		"rm -rf /var/run/segap/ts/g1/etc\n",
		"cat > /var/run/segap/ts/g1/etc/resolv.conf <<'EOF'\n# SegAP: the Tailscale node of Home\nnameserver 1.1.1.1\nnameserver 8.8.8.8\nEOF\n",
		"ip netns exec sgts-g1 sh -c 'mount -o bind /var/run/segap/ts/g1/etc /etc && export HOME=/var/run/segap/ts/g1 " +
			"TS_LOGS_DIR=/var/run/segap/ts/g1 && exec /mnt/segap/segap/tailscale/tailscaled --tun=tailscale0 " +
			"--statedir=/mnt/segap/segap/ts/g1 --socket=/var/run/segap/ts/g1.sock --port=0 --no-logs-no-support " +
			">>/var/run/segap/ts/g1/tailscaled.log 2>&1' &\n",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q in:\n%s", want, text)
		}
	}
	// The private /etc is made before tailscaled starts, and nothing writes the router's own /etc files.
	if strings.Index(text, "etc/resolv.conf") > strings.Index(text, "exec /mnt/segap/segap/tailscale/tailscaled") {
		t.Error("tailscaled started before its private /etc")
	}
	for _, f := range []string{"cat > /etc/resolv.conf", "/etc/resolv.pre-tailscale-backup.conf", "> /etc/hosts"} {
		if strings.Contains(text, f) {
			t.Errorf("touched the router's /etc: %s", f)
		}
	}
	// The next passes leave it alone.
	r.f.Reset()
	r.clk.advance(time.Second)
	r.pass()
	if r.has("ip ") || len(r.spawned("tailscaled")) != 0 {
		t.Fatalf("a second pass changed things:\n%s", r.callsText())
	}
}

func TestFlashStateIsBoundPastThePrivateEtc(t *testing.T) {
	r := newRig(t, false)
	r.f.Files["/proc/mounts"] = []byte("overlayfs:/overlay / overlay rw 0 0\n")
	r.install("/usr/sbin", "1.32.3", false)
	r.setConfig(home(""))
	r.pass()
	r.pass()
	sp := r.spawned("tailscaled")
	if len(sp) != 1 || !strings.Contains(sp[0], "sh -c 'mount -o bind /etc/segap/ts/g1 /var/run/segap/ts/g1/state && "+
		"mount -o bind /var/run/segap/ts/g1/etc /etc && ") || !strings.Contains(sp[0], "exec /usr/sbin/tailscaled --tun=tailscale0 "+
		"--statedir=/var/run/segap/ts/g1/state --socket=/var/run/segap/ts/g1.sock --port=0 >>") {
		t.Fatalf("%v\n%s", sp, r.callsText())
	}
	if !r.has("mkdir -p /var/run/segap/ts/g1/state") {
		t.Error("no mount point for the state")
	}
}

func TestLoginLinkThenApprovalThenSettings(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.started()
	// NeedsLogin: "tailscale up" in the background, once.
	r.local.set(sockG1, statusJSON("NeedsLogin", map[string]any{"AuthURL": "https://login.tailscale.com/a/abc123"}), `{"Hostname":""}`)
	r.clk.advance(ProbeEvery)
	r.pass() // probe
	r.pass() // session
	up := r.spawned(" up --reset")
	if len(up) != 1 || !strings.Contains(up[0], "--socket=/var/run/segap/ts/g1.sock up --reset --hostname=segap-home --accept-dns=false "+
		"--accept-routes=false --netfilter-mode=off --json --timeout=600s >/var/run/segap/ts/g1/up.json 2>&1") {
		t.Fatalf("%v", up)
	}
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	if n := len(r.spawned(" up --reset")); n != 1 {
		t.Fatalf("up started %d times", n)
	}
	ns := r.m.Nodes(r.cfg)["g1"]
	if ns.State != "NeedsLogin" || ns.AuthURL != "https://login.tailscale.com/a/abc123" || ns.Hostname != "segap-home" {
		t.Fatalf("%+v", ns)
	}
	// NeedsMachineAuth: signed in, waiting for an admin: nothing to do.
	r.local.set(sockG1, statusJSON("NeedsMachineAuth", nil), `{"Hostname":"segap-home"}`)
	r.f.Reset()
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	if r.has("/mnt/segap/segap/tailscale/tailscale") || len(r.spawned("tailscale")) != 0 {
		t.Fatalf("acted while waiting for approval:\n%s", r.callsText())
	}
	if ns := r.m.Nodes(r.cfg)["g1"]; ns.State != "NeedsMachineAuth" || ns.AuthURL != "" {
		t.Fatalf("%+v", ns)
	}
	// Running: the name, exit node and route are set (tailscale set), once.
	r.local.set(sockG1, statusJSON("Running", nil), `{"Hostname":"segap-home","AdvertiseRoutes":null}`)
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	want := "/mnt/segap/segap/tailscale/tailscale --socket=/var/run/segap/ts/g1.sock set --hostname=segap-home " +
		"--exit-node=100.101.102.103 --exit-node-allow-lan-access=false --advertise-routes=192.168.10.0/24"
	if !r.has(want) {
		t.Fatalf("no set:\n%s", r.callsText())
	}
	r.f.Reset()
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	if r.has(want) {
		t.Fatal("the same settings were sent again within a minute")
	}
}

// running is a signed-in node with its settings applied; exit: the exit node's state.
func (r *rig) running(online, offered bool, routes []string) {
	peers := map[string]any{"n1": map[string]any{"HostName": "home-server", "DNSName": "home-server.tail1234.ts.net.",
		"TailscaleIPs": []string{"100.101.102.103"}, "Online": online, "ExitNodeOption": offered, "ExitNode": true, "OS": "linux"}}
	self := map[string]any{"HostName": "segap-home", "DNSName": "segap-home.tail1234.ts.net.", "TailscaleIPs": []string{"100.90.1.2"},
		"PrimaryRoutes": routes}
	r.local.set(sockG1, statusJSON("Running", map[string]any{"Self": self, "Peer": peers,
		"ExitNodeStatus": map[string]any{"ID": "n1", "Online": online, "TailscaleIPs": []string{"100.101.102.103/32"}}}),
		`{"Hostname":"segap-home","ExitNodeID":"n1","ExitNodeIP":"","AdvertiseRoutes":["192.168.10.0/24"]}`)
}

func TestExitActiveAndFallback(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.started()
	r.running(true, true, nil)
	r.clk.advance(ProbeEvery)
	r.pass()
	res := r.pass()
	ti := r.m.Facts(r.cfg, false)
	if !res.Changed || len(ti.Nodes) != 1 || !ti.Nodes[0].ExitActive || ti.Nodes[0].Slot != 1 {
		t.Fatalf("not active: %+v %+v", res, ti)
	}
	ns := r.m.Nodes(r.cfg)["g1"]
	if ns.Exit == nil || !ns.Exit.Active || !ns.Exit.Online || ns.Exit.Name != "home-server" || ns.IP != "100.90.1.2" {
		t.Fatalf("%+v %+v", ns, ns.Exit)
	}
	if ns.Subnet == nil || ns.Subnet.Approved || ns.Subnet.CIDR != "192.168.10.0/24" {
		t.Fatalf("subnet: %+v", ns.Subnet)
	}
	// The exit node stops offering itself (online, but no longer an exit node): fallback.
	r.running(true, false, []string{"192.168.10.0/24"})
	r.clk.advance(ProbeEvery)
	r.pass()
	res = r.pass()
	if !res.Changed || len(res.Fallback) != 1 || res.Fallback[0] != "g1" || r.m.Facts(r.cfg, false).Nodes[0].ExitActive {
		t.Fatalf("no fallback: %+v", res)
	}
	// Meanwhile the route was approved in the admin console.
	if ns := r.m.Nodes(r.cfg)["g1"]; !ns.Subnet.Approved || ns.Exit.Active {
		t.Fatalf("%+v %+v", ns.Subnet, ns.Exit)
	}
	// Back, then no answer from the node for 15 s: fallback too.
	r.running(true, true, nil)
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	if !r.m.Facts(r.cfg, false).Nodes[0].ExitActive {
		t.Fatal("not active again")
	}
	r.local.set(sockG1, "", "")
	delete(r.local.status, sockG1)
	for i := 0; i < 4; i++ {
		r.clk.advance(ProbeEvery)
		r.pass()
	}
	if r.m.Facts(r.cfg, false).Nodes[0].ExitActive {
		t.Fatal("a silent node's exit node stays in use")
	}
}

func TestCrashRestartsWithBackoff(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	pid := r.started()
	r.kill(pid)
	r.clk.advance(10 * time.Second)
	r.pass()
	if n := len(r.spawned("tailscaled --tun")); n != 1 {
		t.Fatalf("restarted at once (%d)", n)
	}
	if ns := r.m.Nodes(r.cfg)["g1"]; ns.State != "down" || !strings.Contains(ns.Error, "starts again in 5s") {
		t.Fatalf("%+v", ns)
	}
	r.clk.advance(5 * time.Second)
	r.pass()
	if n := len(r.spawned("tailscaled --tun")); n != 2 {
		t.Fatalf("not restarted after 5 s (%d)", n)
	}
	// It dies again at once: 10 s this time.
	r.kill(r.m.nodes["g1"].pid)
	r.clk.advance(time.Second)
	r.pass()
	r.clk.advance(9 * time.Second)
	r.pass()
	if n := len(r.spawned("tailscaled --tun")); n != 2 {
		t.Fatalf("restarted before 10 s (%d)", n)
	}
	r.clk.advance(time.Second)
	r.pass()
	if n := len(r.spawned("tailscaled --tun")); n != 3 {
		t.Fatalf("not restarted after 10 s (%d)", n)
	}
}

func TestAdoptedAfterSegapdRestart(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	pid := r.started()
	// A new segapd (same router state): it takes the running node over.
	m2 := New(r.f, DefaultPaths(), t.Logf)
	m2.Now, m2.Go, m2.Local, m2.Arch = r.clk.now, r.jobs.add, r.local, r.m.Arch
	m2.SetSleep(func(time.Duration) {})
	r.m = m2
	r.f.Reset()
	r.pass()
	r.pass()
	if r.has("ip netns add") || len(r.spawned("tailscaled")) != 0 || r.m.nodes["g1"].pid != pid {
		t.Fatalf("not taken over:\n%s", r.callsText())
	}
}

func TestAuthKeyIsNeverOnACommandLine(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.started()
	r.local.set(sockG1, statusJSON("NeedsLogin", nil), `{}`)
	r.clk.advance(ProbeEvery)
	r.pass()
	key := "tskey-auth-kAbCdEf123CNTRL-0123456789abcdef"
	if err := r.m.AuthKey("g1", "not-a-key"); err == nil {
		t.Fatal("a bad key was taken")
	}
	if err := r.m.AuthKey("g1", key); err != nil {
		t.Fatal(err)
	}
	var cmdline []string
	for _, c := range r.f.Calls {
		if strings.Contains(c, key) && !strings.HasPrefix(c, "cat > /var/run/segap/ts/g1/authkey") {
			t.Errorf("the key is in %q", c)
		}
		if strings.HasSuffix(c, " &") {
			cmdline = append(cmdline, c)
		}
	}
	if string(r.f.Files["/var/run/segap/ts/g1/authkey"]) != key+"\n" {
		t.Fatal("no key file")
	}
	last := cmdline[len(cmdline)-1]
	if !strings.Contains(last, "--auth-key=file:/var/run/segap/ts/g1/authkey") || !strings.Contains(last, "--hostname=segap-home") {
		t.Fatalf("%s", last)
	}
	// While the key login runs, no interactive login starts; the file goes when it ends.
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	if n := len(r.spawned(" up --reset")); n != 1 {
		t.Fatalf("%d logins", n)
	}
	r.kill(r.m.nodes["g1"].upPid)
	r.clk.advance(ProbeEvery)
	r.pass()
	if !r.has("rm -f /var/run/segap/ts/g1/authkey") {
		t.Fatalf("key file left:\n%s", r.callsText())
	}
}

func TestSignOutRemovesTheState(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.started()
	r.f.Files["/mnt/segap/segap/ts/g1/tailscaled.state"] = []byte("{}")
	r.running(true, true, nil)
	r.clk.advance(ProbeEvery)
	r.pass()
	if err := r.m.Logout("g1"); err != nil {
		t.Fatal(err)
	}
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	text := r.callsText()
	for _, want := range []string{
		"/mnt/segap/segap/tailscale/tailscale --socket=/var/run/segap/ts/g1.sock logout\n",
		"ip netns del sgts-g1\n", "rm -rf /etc/segap/ts/g1\n", "rm -rf /mnt/segap/segap/ts/g1\n",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q:\n%s", want, text)
		}
	}
	if strings.Index(text, "logout\n") > strings.Index(text, "rm -rf /mnt/segap/segap/ts/g1\n") {
		t.Error("state removed before the logout")
	}
}

func TestDeletedGroupSignsOutOnlyOnceConfirmed(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	r.started()
	r.f.Files["/mnt/segap/segap/ts/g1/tailscaled.state"] = []byte("{}")
	r.running(true, true, nil)
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	r.setConfig(cfgJSON("", group("g2", "Other", 20, "")))
	// The apply waits for its confirmation: the node stops, the login stays.
	res := r.m.Pass(r.cfg, true, true)
	r.jobs.drain()
	if r.has("rm -rf /mnt/segap/segap/ts/g1") || r.has("/mnt/segap/segap/tailscale/tailscale --socket=/var/run/segap/ts/g1.sock logout") {
		t.Fatalf("signed out while the apply may still be rolled back:\n%s", r.callsText())
	}
	if !r.has("ip netns del sgts-g1") || len(res.Fallback) != 1 {
		t.Fatalf("not stopped: %+v\n%s", res, r.callsText())
	}
	// Confirmed: gc finds the unknown node, starts it to sign it out, and removes it.
	r.f.Reset()
	r.pass()
	ti := r.m.Facts(r.cfg, false)
	if len(ti.Nodes) != 1 || ti.Nodes[0].ID != "g1" {
		t.Fatalf("a leaving node keeps its zone: %+v", ti)
	}
	r.running(true, true, nil)
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	r.pass()
	if !r.has("/mnt/segap/segap/tailscale/tailscale --socket=/var/run/segap/ts/g1.sock logout") || !r.has("rm -rf /mnt/segap/segap/ts/g1") {
		t.Fatalf("not signed out:\n%s", r.callsText())
	}
	if len(r.m.Facts(r.cfg, false).Nodes) != 0 {
		t.Fatal("still listed")
	}
}

func TestStopAndCleanup(t *testing.T) {
	r := newRig(t, true)
	r.setConfig(home(""))
	pid := r.started()
	r.f.Queries["ip netns list"] = "sgts-g1 (id: 0)\nother\n"
	r.f.Queries["ip -4 route show table all"] = "default via 198.18.1.2 dev sg1 table 60001\ndefault via 192.168.112.1 dev wan table 1\n"
	r.f.Reset()
	res := r.m.Pass(r.cfg, false, false)
	if res.Changed {
		t.Fatal("changed on stop")
	}
	text := r.callsText()
	for _, want := range []string{fmt.Sprintf("kill %d\n", pid), "ip netns del sgts-g1\n", "ip link del sg1\n", "ip route flush table 60001\n"} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "table 1\n") || strings.Contains(text, "netns del other") || strings.Contains(text, "rm -rf /mnt/segap/segap/ts") {
		t.Errorf("removed what isn't SegAP's (or the login):\n%s", text)
	}
}

func TestInstallPinned(t *testing.T) {
	r := newRig(t, false)
	r.f.Files["/usr/bin/curl"] = []byte("ELF")
	work := "/mnt/segap/segap/.install"
	pkg := work + "/tailscale_1.106.6_mipsle.tgz"
	// The background commands "succeed": their marker file appears; tar unpacks.
	spawn := func(r *rig) func(argv []string) int {
		return func(argv []string) int {
			script := argv[len(argv)-1]
			if i := strings.LastIndex(script, ": > "); i >= 0 {
				r.f.Files[strings.TrimSpace(script[i+4:])] = []byte{}
			}
			if strings.HasPrefix(script, "tar ") {
				r.f.Files[work+"/tailscale_1.106.6_mipsle/tailscale"] = []byte("ELF")
				r.f.Files[work+"/tailscale_1.106.6_mipsle/tailscaled"] = []byte("ELF")
			}
			return 3000
		}
	}
	r.f.OnSpawn = spawn(r)
	r.f.Queries["sha256sum "+pkg] = pinnedSHA256["mipsle"] + "  " + pkg + "\n"
	r.f.Queries[work+"/tailscale_1.106.6_mipsle/tailscaled --version"] = "1.106.6\n  tailscale commit: x\n"
	if err := r.m.Install(""); err != nil {
		t.Fatal(err)
	}
	r.jobs.drain()
	info := r.m.Info(nil, false)
	if info.Install == nil || info.Install.State != "done" {
		t.Fatalf("%+v\n%s", info.Install, r.callsText())
	}
	text := r.callsText()
	for _, want := range []string{
		"sh -c 'curl -fsSL --connect-timeout 20 --retry 2 -o " + pkg + " https://pkgs.tailscale.com/stable/tailscale_1.106.6_mipsle.tgz && : > " + work + "/.dl-ok' &",
		"mv -f " + work + "/tailscale_1.106.6_mipsle/tailscaled /mnt/segap/segap/tailscale/tailscaled",
		"cat > /mnt/segap/segap/tailscale/version <<'EOF'\n1.106.6\nEOF",
		"rm -rf " + work,
	} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q:\n%s", want, text)
		}
	}
	// A download that doesn't match the pinned checksum is refused.
	r2 := newRig(t, false)
	r2.f.OnSpawn = spawn(r2)
	r2.f.Files["/usr/bin/curl"] = []byte("ELF")
	r2.f.Queries["sha256sum "+pkg] = strings.Repeat("0", 64) + "  " + pkg + "\n"
	if err := r2.m.Install(""); err != nil {
		t.Fatal(err)
	}
	r2.jobs.drain()
	if inst := r2.m.Info(nil, false).Install; inst.State != "failed" || !strings.Contains(inst.Error, "published checksum") || r2.has("mv -f") {
		t.Fatalf("%+v", inst)
	}
	// No storage: refused.
	r3 := newRig(t, false)
	r3.f.Files["/proc/mounts"] = []byte("overlayfs:/overlay / overlay rw 0 0\n")
	if err := r3.m.Install(""); err == nil || !strings.Contains(err.Error(), "no SegAP storage") {
		t.Fatalf("%v", err)
	}
}

func TestHostnameChangeOnOldCLIGoesThroughUp(t *testing.T) {
	r := newRig(t, false)
	r.f.Files["/proc/mounts"] = []byte("overlayfs:/overlay / overlay rw 0 0\n")
	r.install("/usr/sbin", "1.32.3", false)
	r.setConfig(home(""))
	r.started()
	r.running(true, true, nil)
	r.local.prefs[sockG1] = `{"Hostname":"segap-old-name","ExitNodeID":"n1","AdvertiseRoutes":["192.168.10.0/24"]}`
	r.clk.advance(ProbeEvery)
	r.pass()
	r.pass()
	if !r.has("/usr/sbin/tailscale --socket=/var/run/segap/ts/g1.sock up --reset --hostname=segap-home --accept-dns=false "+
		"--accept-routes=false --netfilter-mode=off --exit-node=100.101.102.103") || r.has("/usr/sbin/tailscale --socket=/var/run/segap/ts/g1.sock set") {
		t.Fatalf("%s", r.callsText())
	}
}

func TestInfoDoesNotRunTheBinaryWhileTheManagerDoes(t *testing.T) {
	// On a slow router the manager's own look at a new binary takes minutes: ts_info doesn't start a second one
	// (and doesn't wait for it); it shows the binary as not looked at yet.
	r := newRig(t, true)
	runs := 0
	q := r.f.OnQuery
	r.f.OnQuery = func(argv []string) (string, bool) {
		if strings.Contains(strings.Join(argv, " "), "--help") {
			runs++
		}
		return q(argv)
	}
	r.m.mu.Lock()
	r.m.detecting = true
	r.m.mu.Unlock()
	if info := r.m.Info(nil, true); info.Binary == nil || info.Binary.Detected || runs != 0 {
		t.Fatalf("%+v runs=%d", info.Binary, runs)
	}
	r.m.mu.Lock()
	r.m.detecting = false
	r.m.mu.Unlock()
	if info := r.m.Info(nil, true); info.Binary == nil || !info.Binary.Detected || runs == 0 {
		t.Fatalf("%+v runs=%d", info.Binary, runs)
	}
}

func TestExitReasonNamesWhatStoppedTailscaled(t *testing.T) {
	f := system.NewFake()
	log := "/var/run/segap/router/tailscaled.log"
	for _, c := range []struct{ log, want string }{
		// tailscaled 1.106.6 on plain OpenWrt 24.10 (a GL-MT300N): no kmod-tun; its iptables line is only a warning.
		{"2026/12/24 07:40:51 linuxfw: clear iptables: exec: \"iptables\": executable file not found in $PATH\n" +
			"2026/12/24 07:41:12 is CONFIG_TUN enabled in your kernel? `modprobe tun` failed with: \n" +
			"2026/12/24 07:41:12 Missing required package kmod-tun; run: opkg install kmod-tun\n" +
			"2026/12/24 07:41:12 getLocalBackend error: createEngine: tstun.New(\"tailscale0\"): CreateTUN(\"tailscale0\"): open /dev/net/tun: no such file or directory\n",
			"the kernel has no TUN device: opkg install kmod-tun"},
		// tailscaled 1.32 (GL's) on a router without iptables.
		{"2026/12/22 17:21:00 wgengine.NewUserspaceEngine(tun \"tailscale0\") error: creating router: exec: \"iptables\": executable file not found in $PATH\n",
			"this tailscaled needs iptables"},
		// 1.106's warning alone: the last line says why.
		{"2026/12/24 07:40:51 linuxfw: clear iptables: exec: \"iptables\": executable file not found in $PATH\n2026/12/24 07:41:00 logger closing down\n",
			"logger closing down"},
	} {
		f.Files[log] = []byte(c.log)
		if got := exitReason(f, log); !strings.HasPrefix(got, c.want) {
			t.Errorf("got %q, want %q", got, c.want)
		}
	}
}
