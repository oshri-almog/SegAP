package apply

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The Tailscale part as the controller drives it: a node's exit node in use changes only ip rules (no fw4 reload),
// and its fallback flushes the group's connections.

type tsLocal struct {
	mu     sync.Mutex
	status string
	prefs  string
}

func (l *tsLocal) Get(sock, path string) ([]byte, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if strings.HasPrefix(path, "/localapi/v0/status") && l.status != "" {
		return []byte(l.status), nil
	}
	if path == "/localapi/v0/prefs" && l.prefs != "" {
		return []byte(l.prefs), nil
	}
	return nil, fmt.Errorf("no tailscaled on %s", sock)
}

func (l *tsLocal) running(offered bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	st := map[string]any{"BackendState": "Running",
		"Self": map[string]any{"HostName": "segap-home", "TailscaleIPs": []string{"100.90.1.2"}},
		"Peer": map[string]any{"n1": map[string]any{"HostName": "home-server", "TailscaleIPs": []string{"100.101.102.103"},
			"Online": true, "ExitNodeOption": offered}},
		"ExitNodeStatus": map[string]any{"ID": "n1", "Online": true, "TailscaleIPs": []string{"100.101.102.103/32"}}}
	data, _ := json.Marshal(st)
	l.status = string(data)
	l.prefs = `{"Hostname":"segap-home","ExitNodeID":"n1","AdvertiseRoutes":["192.168.10.0/24"]}`
}

type tsJobs struct {
	mu sync.Mutex
	q  []func()
}

func (j *tsJobs) add(f func()) { j.mu.Lock(); j.q = append(j.q, f); j.mu.Unlock() }
func (j *tsJobs) drain() {
	for {
		j.mu.Lock()
		if len(j.q) == 0 {
			j.mu.Unlock()
			return
		}
		f := j.q[0]
		j.q = j.q[1:]
		j.mu.Unlock()
		f()
	}
}

func TestExitNodeChangesOnlyRules(t *testing.T) {
	f, c, _ := newController(t)
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	jobs, local := &tsJobs{}, &tsLocal{}
	c.Ts.Now, c.Ts.Go, c.Ts.Local = func() time.Time { return now }, jobs.add, local
	c.Ts.SetSleep(func(time.Duration) {})
	f.Files["/proc/mounts"] = []byte("overlayfs:/overlay / overlay rw 0 0\n/dev/mmcblk0p1 /mnt/segap ext4 rw 0 0\n")
	f.Files["/proc/meminfo"] = []byte("MemAvailable:    112640 kB\n")
	f.Dirs["/mnt"], f.Dirs["/mnt/segap"] = []string{"segap"}, []string{"segap"}
	dir := "/mnt/segap/segap/tailscale"
	f.Files[dir+"/tailscale"], f.Files[dir+"/tailscaled"], f.Files[dir+"/version"] = []byte("ELF"), []byte("ELF"), []byte("1.106.6\n")
	f.Queries[dir+"/tailscale version"] = "1.106.6\n"
	f.Queries["sh -c "+dir+"/tailscale set --help 2>&1; true"] = "USAGE\n  tailscale set [flags]\n"
	f.Queries["sh -c "+dir+"/tailscale up --help 2>&1; true"] = "--json --timeout \"file:\""
	f.Queries["sh -c "+dir+"/tailscaled --help 2>&1; true"] = "-no-logs-no-support -statedir"
	f.OnSpawn = func(argv []string) int {
		f.Files["/proc/2000/cmdline"] = []byte(strings.Join(argv, "\x00"))
		return 2000
	}
	f.Files["/tmp/dhcp.leases"] = []byte("1766400000 aa:bb:cc:00:00:05 192.168.10.150 phone 01:aa\n")
	tick := func(n int) {
		for i := 0; i < n; i++ {
			now = now.Add(time.Second)
			c.Tick()
			jobs.drain()
		}
	}

	exit := `,"exitNodeIp":"100.101.102.103","shareSubnet":true,"tailscale":true`
	applyCfg(t, c, cfgJSON("", groupSpec{"g1", "Home", "10", exit}), 0)
	if uciValue(f, "firewall", "segap_t_g1", "name") != "sgt1" || uciValue(f, "firewall", "segap_r_g1_tailnet", "device") != "tailscale0" {
		t.Fatalf("no node zone or tailnet rule at the apply:\n%s", f.UCI.Show("firewall"))
	}
	tick(3)
	if !f.HasCall("ip netns add sgts-g1") || !f.HasCall("ip netns exec sgts-g1 sh -c") {
		t.Fatalf("node not started:\n%s", calls(f))
	}
	f.Reset()
	local.running(true)
	tick(12)
	text := calls(f)
	if !strings.Contains(text, "ip rule add pref 921 iif br-sg-g1 lookup 60001") {
		t.Fatalf("exit rule not added:\n%s", text)
	}
	if strings.Contains(text, "fw4 reload") || strings.Contains(text, "wifi reload") || strings.Contains(text, "dnsmasq") {
		t.Fatalf("an exit node change reloaded more than rules:\n%s", text)
	}
	st := c.Status()
	if len(st.Groups) != 1 || st.Groups[0].Ts == nil || !st.Groups[0].Ts.Exit.Active || !st.Groups[0].Tailnet || st.Tailscale == nil {
		t.Fatalf("status: %+v", st.Groups)
	}
	// The exit node stops offering itself: the rule goes, then the group's connections are flushed.
	f.Reset()
	local.running(false)
	tick(12)
	text = calls(f)
	del := strings.Index(text, "ip rule del pref 921 iif br-sg-g1 lookup 60001")
	flush := strings.Index(text, "echo 192.168.10.150 > /proc/net/nf_conntrack")
	if del < 0 || flush < 0 || flush < del || strings.Contains(text, "fw4 reload") {
		t.Fatalf("fallback:\n%s", text)
	}
}

func TestTailscaleRulesAreOwned(t *testing.T) {
	rules := system.ParseIPRules("901:\tfrom all to 100.64.0.0/10 iif br-sg-g1 lookup 52\n" +
		"911:\tfrom all iif br-sg-g1 lookup main suppress_prefixlength 0\n921:\tfrom all iif br-sg-g1 lookup 60001\n" +
		"931:\tfrom all iif sg7 lookup main suppress_prefixlength 0\n971:\tfrom all iif sg7 lookup 61101\n" +
		"975:\tfrom all iif eth0 lookup 52\n1370:\tfrom all lookup 52\n925:\tfrom all iif sgts-x lookup 60001\n")
	want := []bool{true, true, true, true, true, false, false, false}
	for i, r := range rules {
		if ownRule(r) != want[i] {
			t.Errorf("%s: own %v", r.Text, !want[i])
		}
	}
	if rules[0].To != "100.64.0.0/10" {
		t.Errorf("to: %q", rules[0].To)
	}
	args := strings.Join(render.Rule{Pref: rules[0].Pref, To: rules[0].To, Iif: rules[0].Iif, Table: rules[0].Table}.Args(), " ")
	if args != "pref 901 to 100.64.0.0/10 iif br-sg-g1 lookup 52" {
		t.Errorf("%s", args)
	}
}
