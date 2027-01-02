package priv

import (
	"errors"
	"fmt"
	"io/fs"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

// Network namespaces without root (PI-USERS-DESIGN.md 14.8). "ip netns" keeps them in /run/netns, which takes a mount, and going
// into one takes SYS_ADMIN: segapd has neither. But any user may make a user namespace, and is root in it alone; a network
// namespace made from there belongs to it. So each of the nodes' namespaces is held by a process that only sleeps:
//
//	ip netns add <name>          unshare --user --map-root-user --net sleep infinity, its process number in nsDir/<name>
//	ip netns exec <name> ...     nsenter --user --net into that process
//	ip -n <name> ...             the same, with ip
//	ip link add ... netns <name> with the process number, which ip takes as well: NET_ADMIN on the device counts in there, too
//	ip netns del <name>          the process ends, and with the last one in there the namespace goes, and its link
//
// Package ts goes on with the commands a router has. What is in such a namespace has no right outside of it: the kernel asks for
// one in the user namespace that the device's own network belongs to.
const nsDir = platform.RunDir + "/netns"

const (
	// ipNetnsDir is where "ip netns" has them.
	ipNetnsDir = "/var/run/netns"
	nsHolder   = "sleep\x00infinity\x00"
	nsReady    = 5 * time.Second
)

var nsName = regexp.MustCompile(`^sgts-[a-z0-9]{1,16}$`)

// inNetns turns a command about a namespace into one that segapduser can run. Any other stays as it is.
func (p *System) inNetns(argv []string) ([]string, error) {
	switch {
	case len(argv) > 3 && argv[0] == "ip" && argv[1] == "-n":
		return p.enter(argv[2], append([]string{"ip"}, argv[3:]...))
	case len(argv) > 4 && slices.Equal(argv[:3], []string{"ip", "netns", "exec"}):
		return p.enter(argv[3], argv[4:])
	case len(argv) > 5 && slices.Equal(argv[:3], []string{"ip", "link", "add"}) && argv[len(argv)-2] == "netns":
		pid, err := p.holder(argv[len(argv)-1])
		if err != nil {
			return nil, err
		}
		out := slices.Clone(argv)
		out[len(out)-1] = strconv.Itoa(pid)
		return out, nil
	}
	return argv, nil
}

func (p *System) enter(name string, argv []string) ([]string, error) {
	pid, err := p.holder(name)
	if err != nil {
		return nil, err
	}
	return append([]string{"nsenter", "--target", strconv.Itoa(pid), "--user", "--net", "--preserve-credentials", "--"}, argv...), nil
}

// netnsExec does "ip netns add" and "del". done: it was one of them.
func (p *System) netnsExec(argv []string) (done bool, err error) {
	if len(argv) != 4 || argv[0] != "ip" || argv[1] != "netns" {
		return false, nil
	}
	switch argv[2] {
	case "add":
		return true, p.addNetns(argv[3])
	case "del":
		pid, err := p.holder(argv[3])
		if err != nil {
			return true, err
		}
		if err := p.System.Exec("kill", "-KILL", strconv.Itoa(pid)); err != nil {
			return true, err
		}
		return true, p.System.Remove(nsDir + "/" + argv[3])
	}
	return false, nil
}

func (p *System) addNetns(name string) error {
	if !nsName.MatchString(name) {
		return fmt.Errorf("ip netns add: %q isn't a name of SegAP's", name)
	}
	if _, err := p.holder(name); err == nil {
		return fmt.Errorf("ip netns add: the namespace %s is there already", name)
	}
	hold := []string{"unshare", "--user", "--map-root-user", "--net", "sleep", "infinity"}
	pid, err := p.System.Spawn(hold...)
	if err != nil {
		return fmt.Errorf("ip netns add: %w", err)
	}
	for begun := p.now(); ; p.sleep(20 * time.Millisecond) {
		line, err := p.System.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
		if err == nil && string(line) == nsHolder {
			break
		}
		if err != nil || p.now().Sub(begun) >= nsReady {
			_ = p.System.Exec("kill", "-KILL", strconv.Itoa(pid))
			err = errors.New("it didn't get ready")
			if why := platform.NoUserNamespaces(p.System); why != "" {
				err = errors.New(why)
			} else if e := p.System.Exec("unshare", "--user", "--map-root-user", "--net", "true"); e != nil {
				err = e
			}
			return fmt.Errorf("ip netns add: no namespace without root: %w", err)
		}
	}
	born, err := p.born(pid)
	if err == nil {
		err = p.System.WriteFile(nsDir+"/"+name, []byte(strconv.Itoa(pid)+" "+born+"\n"))
	}
	if err != nil {
		_ = p.System.Exec("kill", "-KILL", strconv.Itoa(pid))
		return fmt.Errorf("ip netns add: %w", err)
	}
	return nil
}

// holder is the process that holds the namespace. Its number may be another program's by now: the time it began tells.
func (p *System) holder(name string) (int, error) {
	gone := fmt.Errorf("ip netns: there is no namespace %q: No such file or directory", name)
	if !nsName.MatchString(name) {
		return 0, gone
	}
	data, err := p.System.ReadFile(nsDir + "/" + name)
	if err != nil {
		return 0, gone
	}
	f := strings.Fields(string(data))
	if len(f) != 2 {
		return 0, gone
	}
	pid, err := strconv.Atoi(f[0])
	if err != nil || pid < 2 {
		return 0, gone
	}
	if born, err := p.born(pid); err != nil || born != f[1] {
		return 0, gone
	}
	return pid, nil
}

// born is when process pid began, in the kernel's clock ticks since the start of the device. One that has ended and isn't
// collected yet counts as gone.
func (p *System) born(pid int) (string, error) {
	data, err := p.System.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return "", err
	}
	// The name, in brackets, can contain anything.
	f := strings.Fields(string(data[strings.LastIndexByte(string(data), ')')+1:]))
	if len(f) < 20 || f[0] == "Z" || f[0] == "X" {
		return "", fs.ErrNotExist
	}
	return f[19], nil
}

// netnsNames are the namespaces that are there.
func (p *System) netnsNames() []string {
	names, _ := p.System.ListDir(nsDir)
	return slices.DeleteFunc(slices.Clone(names), func(n string) bool { _, err := p.holder(n); return err != nil })
}

// Spawn starts a command in the background, also in one of the nodes' namespaces.
func (p *System) Spawn(argv ...string) (int, error) {
	argv, err := p.inNetns(argv)
	if err != nil {
		return 0, err
	}
	return p.System.Spawn(argv...)
}

// SpawnLow is Spawn at a lower priority. A node's Tailscale isn't the process that is started here, but one that this leaves
// behind: it says which (usr/lib/segap/ts-node).
func (p *System) SpawnLow(argv ...string) (int, error) {
	in, err := p.inNetns(argv)
	if err != nil {
		return 0, err
	}
	if !slices.Contains(argv, platform.TsNode) {
		return p.System.SpawnLow(in...)
	}
	out, err := p.System.Query(append([]string{"nice", "-n", "10"}, in...)...)
	if err != nil {
		return 0, err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(out))
	if err != nil || pid < 2 {
		return 0, fmt.Errorf("%s said %q instead of a process number", platform.TsNode, strings.TrimSpace(out))
	}
	return pid, nil
}

// ListDir lists a folder. The namespaces are where a router has them, too.
func (p *System) ListDir(path string) ([]string, error) {
	if path == ipNetnsDir {
		return p.netnsNames(), nil
	}
	return p.System.ListDir(path)
}
