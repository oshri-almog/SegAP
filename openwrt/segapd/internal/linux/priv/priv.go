// Package priv is the system.System of a segapd that runs as segapduser, with no right but NET_ADMIN, NET_RAW and
// NET_BIND_SERVICE (PI-USERS-DESIGN.md 14). Almost everything segapd does is covered by these and by its own folders, and is done
// as by root. The rest is here:
//
//   - the single commands and writes that need root become requests to the root helper (linux/roothelper), by a fixed
//     table: what isn't in it fails as it does for any other user;
//   - work of many steps asks the helper itself (platform.AskRoot), which comes by here as a command, too;
//   - a setting of a bridge port is made with ip instead of in /sys, where the file is root's;
//   - the network namespaces of the Tailscale nodes are made without root (netns.go).
package priv

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/roothelper"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// Asker is the root helper (roothelper.Client).
type Asker interface {
	Do(action string, params json.RawMessage) (json.RawMessage, error)
}

// System is the device with the three rights.
type System struct {
	system.System // with them alone
	root          Asker
	soon          Asker // for what must not wait long (soonLimit)
	now           func() time.Time
	sleep         func(time.Duration)
	plain         func(path string) ([]byte, error) // reads a file that may be a link or a pipe (nil: as any other)

	mu       sync.Mutex
	closed   map[string]string // what the helper said of closed files
	closedAt time.Time
}

var _ platform.Asking = (*System)(nil)

// New is s for a process without root's rights.
func New(s system.System) *System {
	return &System{System: s, root: roothelper.Client{Timeout: askLimit}, soon: roothelper.Client{Timeout: soonLimit}, now: time.Now, sleep: time.Sleep,
		plain: platform.ReadPlain}
}

const (
	// askLimit is for an action of many commands, each of which ends after a minute.
	askLimit = 5 * time.Minute
	// soonLimit is for a unit's start or stop, for one question to NetworkManager, and for what is only read. (Beside all
	// of it, and whatever takes longer, backend.Vigil looks after the firewall.) A helper that hangs must not keep segapd from looking
	// after the firewall, nor an access point on the air that has to go: then its interface is deleted without the unit's stop
	// (wifi.takeDown). systemd gives dnsmasq 10 seconds to stop.
	soonLimit = 20 * time.Second
	// helperStarts is how long a helper that isn't there is waited for: systemd starts it again after two seconds.
	helperStarts = 10 * time.Second
	closedFresh  = 5 * time.Second
)

// AsksRoot makes it a platform.Asking.
func (*System) AsksRoot() {}

// soon are the actions with soonLimit, and whether a helper that is being started is waited for (false: the answer can be done
// without).
var soon = map[string]bool{platform.ActUnit: true, platform.ActUnmanage: true, platform.ActTty: true, platform.ActSockets: false, platform.ActMessages: false, platform.ActClosed: false}

// ask waits for a helper that is being started, unless the answer can be done without.
func (p *System) ask(action string, params any) (json.RawMessage, error) {
	var data json.RawMessage
	if raw, ok := params.(json.RawMessage); ok {
		data = raw
	} else if params != nil {
		var err error
		if data, err = json.Marshal(params); err != nil {
			return nil, err
		}
	}
	root := p.root
	wait, quick := soon[action]
	if quick {
		root = p.soon
	}
	begun := p.now()
	for {
		out, err := root.Do(action, data)
		if errors.Is(err, roothelper.ErrNoSocket) && p.now().Sub(begun) < helperStarts && (wait || !quick) {
			p.sleep(300 * time.Millisecond)
			continue
		}
		var e *roothelper.Error
		if errors.As(err, &e) && e.Code == roothelper.CodeBeside {
			return nil, &host.ConflictError{Program: e.Program, Fix: e.Fix}
		}
		return out, err
	}
}

// Exec runs a command, or has the helper do what it stands for.
func (p *System) Exec(argv ...string) error {
	if argv[0] == platform.RootHelper {
		_, err := p.ask(argv[1], rawParams(argv))
		return err
	}
	if action, params := forRoot(argv); action != "" {
		_, err := p.ask(action, params)
		return err
	}
	if done, err := p.netnsExec(argv); done {
		return err
	}
	argv, err := p.inNetns(argv)
	if err != nil {
		return err
	}
	return p.System.Exec(argv...)
}

// Query is Exec's for a command that only reads.
func (p *System) Query(argv ...string) (string, error) {
	if argv[0] == platform.RootHelper {
		out, err := p.ask(argv[1], rawParams(argv))
		return string(out), err
	}
	for which, ss := range roothelper.SocketArgs {
		if slices.Equal(argv, ss) {
			out, err := p.ask(platform.ActSockets, platform.RootSockets{Which: which})
			if err != nil {
				return p.System.Query(argv...) // without the names of other users' programs
			}
			return textOf(out)
		}
	}
	// journalctl -o cat --no-pager -n <lines> _SYSTEMD_INVOCATION_ID=<run>
	if len(argv) == 7 && argv[0] == "journalctl" && argv[4] == "-n" {
		run, ok := strings.CutPrefix(argv[6], "_SYSTEMD_INVOCATION_ID=")
		lines, err := strconv.Atoi(argv[5])
		if ok && err == nil {
			out, err := p.ask(platform.ActMessages, platform.RootMessages{Run: run, Lines: lines})
			if err != nil {
				return "", err
			}
			return textOf(out)
		}
	}
	if slices.Equal(argv, []string{"ip", "netns", "list"}) {
		return strings.Join(append(p.netnsNames(), ""), "\n"), nil
	}
	argv, err := p.inNetns(argv)
	if err != nil {
		return "", err
	}
	return p.System.Query(argv...)
}

func textOf(answer json.RawMessage) (string, error) {
	var text string
	err := json.Unmarshal(answer, &text)
	return text, err
}

func rawParams(argv []string) any {
	if len(argv) < 3 {
		return nil
	}
	return json.RawMessage(argv[2])
}

// forRoot is the helper's action for a command of segapd's ("": none).
func forRoot(argv []string) (action string, params any) {
	switch {
	case argv[0] == "systemctl" && len(argv) >= 3:
		do := map[string]string{"start": "start", "stop": "stop", "restart": "restart", "kill": "kill", "reset-failed": "reset"}[argv[1]]
		for short, unit := range platform.RootUnits {
			if do != "" && unit == argv[len(argv)-1] {
				return platform.ActUnit, platform.RootUnit{Unit: short, Do: do}
			}
		}
	case len(argv) == 6 && slices.Equal(argv[:3], []string{"nmcli", "device", "set"}) && slices.Equal(argv[4:], []string{"managed", "no"}):
		return platform.ActUnmanage, platform.RootUnmanage{Ifname: argv[3]}
	}
	return "", nil
}

var (
	brport    = regexp.MustCompile(`^/sys/class/net/([^/]+)/brport/(hairpin_mode|isolated)$`)
	usbDriver = regexp.MustCompile(`^/sys/bus/usb/drivers/([^/]+)/(bind|unbind)$`)
)

// WriteFile writes a file of segapd's or a setting of the kernel's network.
func (p *System) WriteFile(path string, data []byte) error {
	if m := brport.FindStringSubmatch(path); m != nil {
		key, on := "isolated", "off"
		if m[2] == "hairpin_mode" {
			key = "hairpin"
		}
		switch strings.TrimSpace(string(data)) {
		case "1":
			on = "on"
		case "0":
		default:
			return fmt.Errorf("%s: %q is no setting of a bridge port", path, data)
		}
		return p.System.Exec("ip", "link", "set", "dev", m[1], "type", "bridge_slave", key, on)
	}
	if m := usbDriver.FindStringSubmatch(path); m != nil {
		_, err := p.ask(platform.ActAdapter, platform.RootAdapter{Interface: strings.TrimSpace(string(data)), Driver: m[1], Do: m[2]})
		return err
	}
	if inNode(path) {
		if err := p.System.Remove(path + ".tmp"); err != nil { // it would be written through a link
			return err
		}
	}
	return p.System.WriteFile(path, data)
}

// inNode: a file in the folder of a node's login, where its Tailscale may write as well. That one talks to strangers: what it puts
// there must not make segapd write elsewhere, or wait for ever.
func inNode(path string) bool { return strings.HasPrefix(path, platform.StateDir+"/ts/") }

// ReadFile reads a file. Of some that only root can read, the helper gives the lines SegAP needs.
func (p *System) ReadFile(path string) ([]byte, error) {
	if inNode(path) && p.plain != nil {
		return p.plain(path)
	}
	data, err := p.System.ReadFile(path)
	if err == nil || !errors.Is(err, fs.ErrPermission) {
		return data, err
	}
	if text, ok := p.closedFile(path); ok {
		return []byte(text), nil
	}
	return data, err
}

func (p *System) closedFile(path string) (string, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed == nil || p.now().Sub(p.closedAt) >= closedFresh || p.now().Before(p.closedAt) {
		out, err := p.ask(platform.ActClosed, nil)
		files := map[string]string{}
		if err != nil || json.Unmarshal(out, &files) != nil {
			files = map[string]string{} // not asked again for each of the files: it may hang
		}
		p.closed, p.closedAt = files, p.now()
	}
	text, ok := p.closed[path]
	return text, ok
}
