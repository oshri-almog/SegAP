package usbport

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

type tty struct {
	io.Reader
	out strings.Builder
}

func (t *tty) Write(b []byte) (int, error) { return t.out.Write(b) }

// talk sends text and gives back what the board prints.
func (b *board) talk(text string) string {
	b.t.Helper()
	c := &tty{Reader: strings.NewReader(text)}
	if err := b.p.console(c); !errors.Is(err, io.EOF) && !errors.Is(err, errLogin) {
		b.t.Fatal(err)
	}
	return c.out.String()
}

// host asks as segapd on a router does, and reads the answer with its parser.
func (b *board) host(line string) usb.Reply {
	b.t.Helper()
	return usb.ParseReply(b.talk("\n" + line + "\n"))
}

func TestAHostReadsTheStatus(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	s := usb.ParseBoardStatus(b.host("status").JSON)
	if s == nil {
		t.Fatal(b.talk("status\n"))
	}
	if s.Fw != "1.2.3" || s.Hostname != "board" || s.Board != "Test Board" || s.MAC != "02:00:00:00:00:01" || !s.SupportsUplinkMode() ||
		s.Usb.Mode != "off" || s.Usb.IP != "10.55.0.1" || s.Usb.LanDefault != "192.168.198.1" || s.Usb.WanAdmin == nil || !*s.Usb.WanAdmin ||
		s.Paused() || len(s.LanSubnets()) != 0 {
		t.Errorf("%+v", s)
	}
	var more struct {
		Sys struct{ Kind string }
		Usb map[string]any
	}
	if json.Unmarshal(b.host("status").JSON, &more) != nil || more.Sys.Kind != "linux" {
		t.Error("a host can't tell it from a HaLowRouter")
	}
	if may, ok := more.Usb["host_may_switch"].(bool); !ok || !may || more.Usb["internet"] != "none" {
		t.Errorf("%v", more.Usb)
	}
	var cfg struct {
		Usb map[string]any
		Wan struct {
			Ifs struct{ Usb map[string]any }
		}
	}
	if err := json.Unmarshal(b.host("config").JSON, &cfg); err != nil || cfg.Usb["wan_admin"] != true || cfg.Usb["mode"] != "off" ||
		cfg.Wan.Ifs.Usb["dhcp"] != true {
		t.Errorf("%v %+v", err, cfg)
	}
}

func TestAHostSwitchesTheRole(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	r := b.host(usb.ModeCommand("RC32_ROUTER", "", "", "", "", "", false))
	if !r.OK() || r.Result != "OK saved, rebooting" {
		t.Fatalf("%+v", r)
	}
	if r := b.host(usb.ModeCommand("RC32_ROUTER", "", "", "", "", "", false)); r.OK() {
		t.Error("two changes at once")
	}
	b.run(5)
	b.lease("phone", "192.168.198.120")
	b.run(5)
	b.stored(Lan)
	if s := usb.ParseBoardStatus(b.host("status").JSON); s.Usb.Mode != "lan" || s.Usb.IP != "192.168.198.1" || s.Usb.Mask != "255.255.255.0" ||
		len(s.Lans) != 1 || s.Lans[0].CIDR() != "192.168.198.0/24" {
		t.Errorf("%+v", s)
	}
	if r := b.host(usb.ModeCommand("RC32_ROUTER", "", "", "", "", "", false)); r.Result != "OK saved, applied" {
		t.Errorf("no change: %+v", r)
	}

	if r := b.host(usb.MoveSubnetCommand(181)); !r.OK() {
		t.Fatalf("%+v", r)
	}
	b.run(5)
	b.role(Lan, "192.168.181.1")
	b.lease("phone", "192.168.181.120")
	b.run(5)
	b.stored(Lan)

	if r := b.host(usb.ModeCommand("PHONE_ROUTER", "10.48.3.2", "255.255.255.0", "10.48.3.1", "10.48.3.1", "", true)); !r.OK() {
		t.Fatalf("%+v", r)
	}
	b.answers["10.48.3.1"] = true
	b.run(25)
	b.stored(Wan)
	if s := usb.ParseBoardStatus(b.host("status").JSON); s.Usb.Mode != "wan" || s.Usb.IP != "10.48.3.2" || s.Usb.Gw != "10.48.3.1" {
		t.Errorf("%+v", s)
	}
	// "internet" is what the board gives the host, not what it gets.
	if out := b.talk("status\n"); b.p.Get().State.Internet != "on" || !strings.Contains(out, `"internet":"none"`) {
		t.Error(out)
	}
}

func TestTheConsoleRefuses(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	for _, line := range []string{
		`config set {"sys":{"admin_pass":"password"}}`, `config set {"usb":{"offer_gateway":true}}`, `config set {"hostMaySwitch":true}`,
		`config set {"usb":{"mode":"both"}}`, `config set {"usb":{"mode":"lan"}`, `config set {"usb":{"lan":{"mask":"255.255.0.0"}}}`,
		`config set {"usb":{"lan":{"ip":"192.168.5.1","dhcp_start":"192.168.6.100"}}}`, `config set {"wan":{"ifs":{"eth":{"dhcp":true}}}}`,
		`config set {"wan":{"ifs":{"usb":{"dhcp":false,"ip":"10.48.1.2","mask":"255.0.255.0","gw":"10.48.1.1"}}}}`,
		`config export`, `clients`, `reboot`, `factory`,
	} {
		if r := b.host(line); !strings.HasPrefix(r.Result, "ERR ") || r.JSON != nil && !strings.Contains(line, "{") {
			t.Errorf("%s: %q", line, r.Raw)
		}
	}
	if _, ok := b.Files[File]; ok || b.p.Get().Pending != nil {
		t.Error("something changed")
	}
	b.must(b.p.store(with(Off, func(c *Config) { c.HostMaySwitch = false })))
	if r := b.host(`config set {"usb":{"mode":"lan"}}`); r.OK() || !strings.Contains(r.Result, "owner") {
		t.Errorf("%+v", r)
	}
}

func TestTheConsoleIsSilentUntilAsked(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	if out := b.talk("\n"); out != "" {
		t.Errorf("%q", out)
	}
	// A person at a terminal: Enter is CR, and nothing is shown.
	if out := b.talk("\r\r"); !strings.Contains(out, "login") {
		t.Errorf("%q", out)
	}
	if out := b.talk("\r\n"); out != "" {
		t.Errorf("CR LF is one Enter: %q", out)
	}
	if out := b.talk("helo\x7fp\r"); !strings.HasPrefix(out, "commands:") {
		t.Errorf("%q", out)
	}
	c := &tty{Reader: strings.NewReader("login\rroot\r")}
	if err := b.p.console(c); !errors.Is(err, errLogin) || c.out.Len() != 0 {
		t.Errorf("%v %q", err, c.out.String())
	}
	if out := b.talk(strings.Repeat("x", 20000) + "\nstatus\n"); !strings.HasPrefix(out, "ERR ") || !strings.Contains(out, `"usb"`) {
		t.Errorf("after a long line: %.80q", out)
	}
}

// systemd's reset of a terminal writes control codes: the test on a real board found them in front of the next answer.
func TestSystemdIsSilentToo(t *testing.T) {
	const dir = "../../../../package/linux/usbport/files/usr/lib/systemd/system/"
	for _, u := range []string{unitConsole, unitLogin} {
		data, err := os.ReadFile(dir + u)
		if err != nil {
			t.Fatal(err)
		}
		if s := string(data); !strings.Contains(s, "\nTTYReset=no\n") {
			t.Errorf("%s:\n%s", u, s)
		}
	}
}
