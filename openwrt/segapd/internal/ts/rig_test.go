package ts

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The test router: a fake system (with /proc/mounts, /proc/meminfo and the Tailscale CLI's answers), a clock, a
// queue of background jobs (run when the test drains it) and a fake LocalAPI per socket.

type clock struct{ t time.Time }

func (c *clock) now() time.Time          { return c.t }
func (c *clock) advance(d time.Duration) { c.t = c.t.Add(d) }

type jobs struct {
	mu sync.Mutex
	q  []func()
}

func (j *jobs) add(f func()) { j.mu.Lock(); j.q = append(j.q, f); j.mu.Unlock() }

func (j *jobs) drain() {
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

// fakeLocal answers the LocalAPI by socket: status and prefs as JSON.
type fakeLocal struct {
	mu     sync.Mutex
	status map[string]string
	prefs  map[string]string
	calls  []string
}

func (l *fakeLocal) Get(sock, path string) ([]byte, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.calls = append(l.calls, sock+" "+path)
	if strings.HasPrefix(path, "/localapi/v0/status") {
		if s, ok := l.status[sock]; ok {
			return []byte(s), nil
		}
	}
	if path == "/localapi/v0/prefs" {
		if s, ok := l.prefs[sock]; ok {
			return []byte(s), nil
		}
	}
	return nil, errors.New("dial unix " + sock + ": connect: no such file or directory")
}

func (l *fakeLocal) set(sock, status, prefs string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.status[sock], l.prefs[sock] = status, prefs
}

// The CLIs' help texts, cut down from the real ones (tailscale_1.32.3_amd64, tailscale_1.106.6_amd64).
const (
	help132Root   = "USAGE\n  tailscale [flags] <subcommand> [command flags]\n\nSUBCOMMANDS\n  up         Connect to Tailscale, logging in if needed\n  down       Disconnect from Tailscale\n"
	help132Up     = "USAGE\n  up [flags]\n\nFLAGS\n  --accept-dns, --accept-dns=false\n  --auth-key string\n    \tnode authorization key; if it begins with \"file:\", then it's a path to a file containing the authkey\n  --json, --json=false\n  --timeout duration\n"
	help1066Set   = "Change specified preferences\n\nUSAGE\n  tailscale set [flags]\n\nFLAGS\n  --exit-node value\n"
	help1066Up    = "USAGE\n  tailscale up [flags]\n\nFLAGS\n  --auth-key value\n    \tnode authorization key; if it begins with \"file:\", then it's a path to a file containing the authkey\n  --json, --json=false\n  --timeout value\n"
	helpDaemon    = "Usage of tailscaled:\n  -no-logs-no-support\n    \tdisable log uploads\n  -statedir string\n    \tpath to directory\n"
	helpDaemonOld = "Usage of tailscaled:\n  -statedir string\n    \tpath to directory\n"
)

type rig struct {
	t     *testing.T
	f     *system.Fake
	m     *Manager
	clk   *clock
	jobs  *jobs
	local *fakeLocal
	cfg   *config.Config
	alive map[int]bool
}

const storageMounts = "/dev/root /rom squashfs ro 0 0\noverlayfs:/overlay / overlay rw 0 0\ntmpfs /tmp tmpfs rw 0 0\n" +
	"/dev/mmcblk0p1 /mnt/segap ext4 rw,relatime 0 0\n"

// newRig is a router with a 32 GB SD card at /mnt/segap holding segap/ and Tailscale 1.106.6 (when withBin).
func newRig(t *testing.T, withBin bool) *rig {
	t.Helper()
	f := system.NewFake()
	r := &rig{t: t, f: f, clk: &clock{t: time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)}, jobs: &jobs{},
		local: &fakeLocal{status: map[string]string{}, prefs: map[string]string{}}, alive: map[int]bool{}}
	f.Files["/proc/mounts"] = []byte(storageMounts)
	f.Files["/proc/meminfo"] = []byte("MemTotal:        245000 kB\nMemFree:          60000 kB\nMemAvailable:    112640 kB\n")
	f.Dirs["/mnt"] = []string{"segap"}
	f.Dirs["/mnt/segap"] = []string{"segap"}
	f.Dirs["/sys/class/net"] = []string{"br-lan", "lo", "wan"}
	if withBin {
		r.install("/mnt/segap/segap/tailscale", "1.106.6", true)
	}
	f.OnQuery = r.query
	f.OnSpawn = func(argv []string) int {
		pid := 2000 + len(r.alive)
		r.alive[pid] = true
		f.Files[fmt.Sprintf("/proc/%d/cmdline", pid)] = []byte(strings.Join(argv, "\x00"))
		f.Files[fmt.Sprintf("/proc/%d/status", pid)] = []byte("Name:\ttailscaled\nVmRSS:\t   36864 kB\n")
		return pid
	}
	r.m = New(f, DefaultPaths(), t.Logf)
	r.m.Now, r.m.Go, r.m.Local = r.clk.now, r.jobs.add, r.local
	r.m.Arch = func() string { return "mipsle" }
	r.m.SetSleep(func(time.Duration) {})
	return r
}

// install puts a Tailscale binary at dir (newCLI: 1.106.6's help texts, else 1.32.3's).
func (r *rig) install(dir, version string, newCLI bool) {
	r.f.Files[dir+"/tailscale"] = []byte("ELF")
	r.f.Files[dir+"/tailscaled"] = []byte("ELF")
	if strings.HasPrefix(dir, "/mnt/") {
		r.f.Files[dir+"/version"] = []byte(version + "\n")
	}
	r.f.Queries[dir+"/tailscale version"] = version + "\n  tailscale commit: 0123\n"
	set, up, d := help132Root, help132Up, helpDaemonOld
	if newCLI {
		set, up, d = help1066Set, help1066Up, helpDaemon
	}
	r.f.Queries["sh -c "+dir+"/tailscale set --help 2>&1; true"] = set
	r.f.Queries["sh -c "+dir+"/tailscale up --help 2>&1; true"] = up
	r.f.Queries["sh -c "+dir+"/tailscaled --help 2>&1; true"] = d
}

func (r *rig) query(argv []string) (string, bool) {
	if len(argv) == 3 && argv[0] == "df" {
		return "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/mmcblk0p1 30000000 1000000 29000000 4% /mnt/segap\n", true
	}
	if len(argv) == 3 && argv[0] == "wc" {
		return "1000 " + argv[2] + "\n", true
	}
	return "", false
}

func (r *rig) setConfig(js string) {
	r.t.Helper()
	c, err := config.Parse([]byte(js))
	if err != nil {
		r.t.Fatal(err)
	}
	r.cfg = c
}

// pass runs one pass, then the background work it queued.
func (r *rig) pass() Result {
	res := r.m.Pass(r.cfg, true, false)
	r.jobs.drain()
	return res
}

// kill makes a spawned process go away.
func (r *rig) kill(pid int) {
	delete(r.f.Files, fmt.Sprintf("/proc/%d/cmdline", pid))
}

// spawned are the recorded background commands containing s.
func (r *rig) spawned(s string) []string {
	var out []string
	for _, c := range r.f.Calls {
		if strings.HasSuffix(c, " &") && strings.Contains(c, s) {
			out = append(out, c)
		}
	}
	return out
}

func (r *rig) has(prefix string) bool { return r.f.HasCall(prefix) }

func (r *rig) callsText() string { return r.f.Changes() }

// group is a config group JSON.
func group(id, name string, third int, extra string) string {
	return fmt.Sprintf(`{"id":%q,"name":%q,"password":"password-%s","gateway":"192.168.%d.1","prefix":24,"dhcpStart":"192.168.%d.100",`+
		`"dhcpEnd":"192.168.%d.200","dns1":"1.1.1.1","dns2":"8.8.8.8"%s}`, id, name, id, third, third, third, extra)
}

func cfgJSON(top string, groups ...string) string {
	if top != "" {
		top += ","
	}
	return `{` + top + `"ssid":"SegAP","groups":[` + strings.Join(groups, ",") + `]}`
}

func statusJSON(state string, opts map[string]any) string {
	st := map[string]any{"Version": "1.106.6", "BackendState": state, "AuthURL": "",
		"Self": map[string]any{"HostName": "segap-home", "DNSName": "segap-home.tail1234.ts.net.", "TailscaleIPs": []string{"100.90.1.2", "fd7a::1"}}}
	for k, v := range opts {
		st[k] = v
	}
	data, _ := json.Marshal(st)
	return string(data)
}
