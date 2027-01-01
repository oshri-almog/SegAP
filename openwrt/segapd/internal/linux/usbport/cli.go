package usbport

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const usage = `usage: segapd usbport <command>
  status [--json]             the USB port as it is now
  set off | lan | wan         change its role. It goes back by itself after 3 minutes unless you keep it
  set '{"role":"lan",...}'    change any of its settings (the keys of /etc/segap-root/usbport.json; the others stay)
  keep                        keep the change
  revert                      go back now
  up | down                   bring the port up as it is stored | take it away
  console | watch | client | dhcp-event
                              run by the segap-usbport units
`

// Main runs "segapd usbport <args>" and returns the exit code. It needs no daemon.
func Main(args []string, version string) int {
	s := system.Real{Private: []string{platform.RunDir + "/", platform.StateDir + "/"}, SyncDir: true}
	p := New(s, func(format string, a ...any) { fmt.Fprintf(os.Stderr, format+"\n", a...) })
	p.Version = version
	if err := p.command(args); err != nil {
		if errors.Is(err, errUsage) {
			fmt.Fprint(os.Stderr, usage)
			return 2
		}
		if !errors.Is(err, errTold) {
			fmt.Fprintln(os.Stderr, "segapd usbport:", err)
		}
		return 1
	}
	return 0
}

var (
	errUsage = errors.New("usage")
	errTold  = errors.New("the command has said it itself")
)

func (p *Port) command(args []string) error {
	if len(args) == 0 {
		return errUsage
	}
	if args[0] != "console" { // which becomes the login prompt
		umask(0o077)
	}
	one := len(args) == 1
	switch args[0] {
	case "status":
		if !one && (len(args) > 2 || args[1] != "--json") {
			return errUsage
		}
		st := p.Get()
		if !one {
			data, _ := json.MarshalIndent(st, "", "  ")
			fmt.Println(string(data))
		} else {
			fmt.Print(st.text())
		}
		return nil
	case "set":
		if len(args) != 2 {
			return errUsage
		}
		return p.cliSet(args[1])
	case "dhcp-event":
		if len(args) != 2 {
			return errUsage
		}
		return p.DHCPEvent(args[1], os.Getenv)
	}
	if !one {
		return errUsage
	}
	switch args[0] {
	case "up":
		return p.Up()
	case "down":
		if again, err := apart(consoleTTY); again {
			return err
		}
		return p.Down()
	case "keep":
		return p.Keep()
	case "revert":
		return p.Revert()
	case "watch":
		return p.watch()
	case "console":
		return p.runConsole()
	case "client":
		argv := p.clientArgv()
		if argv == nil {
			return errors.New("the program udhcpc is missing (apt install udhcpc)")
		}
		return execute(argv)
	}
	return errUsage
}

func (p *Port) cliSet(arg string) error {
	base := Current(p.Sys)
	var c Config
	var err error
	if strings.HasPrefix(strings.TrimSpace(arg), "{") {
		if c, err = Merge(base, []byte(arg)); err != nil {
			return err
		}
	} else {
		c = base
		c.Role = arg
	}
	now := p.Get().State.Address
	pd, err := p.Set(c, ByUser)
	if err != nil {
		return err
	}
	if pd == nil {
		fmt.Println("Stored.")
		if p.Warning != "" {
			fmt.Println(p.Warning)
		}
		return nil
	}
	fmt.Print(p.Info(pd).text(now))
	return nil
}

// text says what is going to happen; now is the port's address before it.
func (in *PendingInfo) text(now string) string {
	s := fmt.Sprintf("The USB port changes from %s to %s in 2 seconds.\n", roleName(in.From), roleName(in.To))
	if in.From == in.To {
		s = fmt.Sprintf("The USB port stays %s and gets the new settings in 2 seconds.\n", roleName(in.To))
	}
	if in.NewAddress != "" && in.NewAddress != now {
		s += fmt.Sprintf("Its new address: %s\n", in.NewAddress)
	}
	return s + fmt.Sprintf("Keep it within %d seconds: segapd usbport keep. Else it goes back by itself.\n", in.SecondsLeft)
}

func (s *Status) text() string {
	var b strings.Builder
	line := func(k, v string) {
		if v != "" {
			fmt.Fprintf(&b, "%-10s%s\n", k+":", v)
		}
	}
	if !s.Supported {
		line("USB port", s.Reason+" "+s.Hint)
		return b.String()
	}
	l := s.State
	line("Role", roleName(l.Role))
	if l.Address != "" {
		line("Address", fmt.Sprintf("%s/%d", l.Address, l.Prefix))
	}
	line("Device", strings.TrimSpace(l.HostName+" "+l.HostAddress))
	line("Seen", map[string]string{"never": "never since the port got this role", "seen": "now", "now-unknown": "earlier"}[l.Link])
	line("Internet", l.Internet)
	line("Note", l.Notice)
	if s.Pending != nil {
		what := fmt.Sprintf("%s to %s goes", roleName(s.Pending.From), roleName(s.Pending.To))
		if s.Pending.From == s.Pending.To {
			what = "The new settings go"
		}
		line("Waiting", fmt.Sprintf("%s back in %d seconds unless you run: segapd usbport keep", what, s.Pending.SecondsLeft))
	}
	return b.String()
}
