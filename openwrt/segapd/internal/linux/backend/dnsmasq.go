package backend

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/compile"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// server is one of SegAP's two dnsmasq processes.
type server struct {
	what, conf, unit, pid string
	port                  string // UDP, for the question who else has it
}

var servers = []server{
	{"DHCP", compile.DhcpConf, compile.DhcpUnit, platform.RunDir + "/dnsmasq-dhcp.pid", "67"},
	{"DNS", compile.DnsConf, compile.DnsUnit, platform.RunDir + "/dnsmasq-dns.pid", fmt.Sprint(compile.DnsPort)},
}

const (
	serverWait = 5 * time.Second        // for a dnsmasq to have its sockets
	serverPoll = 100 * time.Millisecond // between two looks
)

// DHCP writes dnsmasq's files; a process is started again only when its own changed, or when it doesn't run.
func (l *Linux) DHCP(e *apply.Engine, _, n *render.Plan, rep *apply.Report) error {
	for _, d := range servers {
		text := fileOf(n, d.conf)
		if text == "" {
			if _, err := e.Sys.ReadFile(d.conf); err == nil {
				if err := l.stopServer(d); err != nil {
					return err
				}
				rep.Changed = true
			}
			continue
		}
		changed, err := l.put(d.conf, text)
		if err != nil {
			return err
		}
		if !changed && l.serverRuns(d) {
			continue
		}
		rep.Changed, rep.DnsmasqRestarted = true, true
		if err := l.startServer(d); err != nil {
			return err
		}
		delete(l.watch.servers, d.unit)
	}
	return nil
}

// serverRuns looks at the process in the pid file, which dnsmasq writes once it has its sockets.
func (l *Linux) serverRuns(d server) bool { return l.processOf(d.pid) == "dnsmasq" }

// processOf is the name of the process a pid file is about ("": there is none).
func (l *Linux) processOf(file string) string {
	pid, err := l.Sys.ReadFile(file)
	if p := strings.TrimSpace(string(pid)); err == nil && p != "" && strings.Trim(p, "0123456789") == "" {
		if name, err := l.Sys.ReadFile("/proc/" + p + "/comm"); err == nil {
			return strings.TrimSpace(string(name))
		}
	}
	return ""
}

func (l *Linux) startServer(d server) error {
	if err := l.Sys.Remove(d.pid); err != nil {
		return err
	}
	if err := l.Sys.Exec("systemctl", "restart", d.unit); err != nil {
		return l.serverError(d, err.Error())
	}
	for begun := l.Now(); ; {
		if l.serverRuns(d) {
			return nil
		}
		out, _ := l.Sys.Query("systemctl", "show", "-p", "ActiveState", "-p", "InvocationID", d.unit)
		if strings.Contains(out, "ActiveState=failed") || strings.Contains(out, "ActiveState=inactive") {
			_, run, _ := strings.Cut(out, "InvocationID=")
			run, _, _ = strings.Cut(run, "\n")
			return l.serverError(d, l.lastWords(run))
		}
		if l.Now().Sub(begun) >= serverWait {
			return l.serverError(d, fmt.Sprintf("it isn't ready after %.0f seconds", serverWait.Seconds()))
		}
		l.Sleep(serverPoll)
	}
}

// lastWords is dnsmasq's own reason in the journal.
func (l *Linux) lastWords(run string) string {
	if run != "" {
		out, _ := l.Sys.Query("journalctl", "-o", "cat", "--no-pager", "-n", "20", "_SYSTEMD_INVOCATION_ID="+run)
		lines := strings.Split(strings.TrimSpace(out), "\n")
		for i := len(lines) - 1; i >= 0; i-- {
			if s := strings.TrimSpace(lines[i]); strings.HasPrefix(s, "dnsmasq: ") {
				return strings.TrimPrefix(s, "dnsmasq: ")
			}
		}
	}
	return "it ended at once"
}

// serverError names the program that has the port, if that is the reason.
func (l *Linux) serverError(d server, why string) error {
	who := l.portHolders(d.port)
	switch {
	case len(who) > 0 && d.what == "DHCP":
		return fmt.Errorf("%s already hands out addresses (DHCP) on every interface of this %s: limit it to its own interface, or switch its DHCP off",
			strings.Join(who, " and "), config.DeviceWord)
	case len(who) > 0:
		return fmt.Errorf("SegAP's DNS can't start: %s uses its port %s", strings.Join(who, " and "), d.port)
	}
	return fmt.Errorf("SegAP's %s (dnsmasq) doesn't start: %s", d.what, why)
}

// portHolders are the programs that have the UDP port on every address of the device, except SegAP's own.
func (l *Linux) portHolders(port string) []string {
	out, _ := l.Sys.Query("ss", "-H", "-ulnp", "sport = :"+port)
	var who []string
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 5 {
			continue
		}
		switch strings.TrimSuffix(f[3], ":"+port) {
		case "0.0.0.0", "*", "[::]":
		default:
			continue // only one address or interface
		}
		name := "another program"
		if _, users, ok := strings.Cut(line, `users:(("`); ok {
			name, users, _ = strings.Cut(users, `"`)
			_, pid, _ := strings.Cut(users, "pid=")
			pid, _, _ = strings.Cut(pid, ",")
			if group, err := l.Sys.ReadFile("/proc/" + pid + "/cgroup"); err == nil && strings.Contains(string(group), "segap") {
				continue
			}
		}
		if !slices.Contains(who, name) {
			who = append(who, name)
		}
	}
	return who
}

// stopServer ends it, from what the device has; one that isn't there is no error.
func (l *Linux) stopServer(d server) error {
	err := l.Sys.Exec("systemctl", "stop", d.unit)
	if err != nil && strings.Contains(err.Error(), "not loaded") {
		err = nil // the package's units aren't there (any more)
	}
	if err != nil {
		return err
	}
	return errors.Join(l.Sys.Remove(d.conf), l.Sys.Remove(d.pid))
}

// lookAfterServers starts a dnsmasq that ended again: at once, then with pauses.
func (l *Linux) lookAfterServers(p *render.Plan) {
	for _, d := range servers {
		if fileOf(p, d.conf) == "" {
			continue
		}
		b := l.watch.servers[d.unit]
		if l.serverRuns(d) {
			if b != nil {
				b.why = "" // it got ready later than the last try waited, or somebody else started it
				if b.settled(l.Now()) {
					delete(l.watch.servers, d.unit)
				}
			}
			continue
		}
		if b == nil {
			b = &pauses{}
			if l.watch.servers == nil {
				l.watch.servers = map[string]*pauses{}
			}
			l.watch.servers[d.unit] = b
		}
		if !b.due(l.Now()) {
			continue
		}
		l.Logf("SegAP's %s (dnsmasq) ended: starting it again", d.what)
		b.why = ""
		if err := l.startServer(d); err != nil {
			b.why = err.Error()
			l.Logf("%v", err)
		}
	}
}

// pauses are those between two tries of something that failed: none before the first, then 45 seconds, doubling to 30
// minutes. They begin anew when it worked for 10 minutes.
type pauses struct {
	last, next time.Time
	wait       time.Duration
	why        string
}

func (p *pauses) due(now time.Time) bool {
	if now.Before(p.next) {
		return false
	}
	p.wait = min(max(2*p.wait, 45*time.Second), 30*time.Minute)
	p.last, p.next = now, now.Add(p.wait)
	return true
}

func (p *pauses) settled(now time.Time) bool { return now.Sub(p.last) >= 10*time.Minute }
