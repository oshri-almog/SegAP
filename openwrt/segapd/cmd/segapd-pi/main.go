// segapd-pi is segapd for Raspberry Pi OS and Debian, installed as /usr/sbin/segapd: the same daemon and commands as on
// a router (cmd/segapd) with the Linux backend and the web GUI. It is a program of its own so that nothing of these is
// in the router's.
//
//	segapd passwd [user]              set the password of the web GUI and the USB console, or the one of the management
//	                                  server's account (linux/roothelper; needs sudo)
//	segapd root-helper                the service segap-root: what needs root when segapd itself doesn't have it
//	segapd root-logins <folder>       the package's scripts: the Tailscale logins, before root has them again (linux/logins)
//	segapd webui setup-code           a new one-time code for the web GUI's first password
//	segapd webui fingerprint          the SHA-256 of the web GUI's certificate, to compare with the browser's
//	segapd webui port                 the port it is set to
//	segapd usbport <command>          the board's own USB port (linux/usbport), for its units
//	segapd unit-stop                  the systemd unit's ExecStop
//	segapd unit-teardown              segap-teardown.service: segapd failed for good
//
// segapd runs as segapduser (segap.service). What is typed with sudo changes to that user by itself, but for what is root's:
// passwd, root-helper, root-logins, usbport.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/cli"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/daemon"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/api"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/backend"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/debup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/keptlog"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/logins"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/priv"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/roothelper"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/users"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/web"
)

var version = "dev"

var kept *keptlog.Log // the log's copy on the card, of "segapd run"

func main() {
	config.DeviceWord, config.DeviceUI = platform.Word(system.Real{}), "SegAP's web page"
	args := os.Args[1:]
	if len(args) > 0 && !rootsOwn[args[0]] {
		if code, done := priv.Become(args); done {
			os.Exit(code)
		}
	}
	app := newApp()
	if len(args) > 0 {
		switch args[0] {
		case "passwd":
			os.Exit(roothelper.Passwd(args[1:]))
		case "root-helper":
			if len(args) != 1 {
				fmt.Fprintln(os.Stderr, "usage: segapd root-helper")
				os.Exit(2)
			}
			os.Exit(roothelper.Main(version))
		case "root-logins":
			os.Exit(logins.Main(args[1:]))
		case "usbport":
			os.Exit(usbport.Main(args[1:], version))
		case "webui":
			os.Exit(webui(args[1:]))
		case "unit-stop":
			if crashed(os.Getenv("SERVICE_RESULT")) {
				os.Exit(0)
			}
			os.Exit(app.Main([]string{"stop"}))
		case "unit-teardown":
			// Somebody may have started segapd again meanwhile, and "stop" would take its networks down.
			if _, err := daemon.Call(app.Paths.Socket, "ping", nil, 5*time.Second); err == nil {
				fmt.Fprintln(os.Stderr, "segapd runs again: nothing to do")
				os.Exit(0)
			}
			os.Exit(app.Main([]string{"stop"}))
		case "upgrade":
			if len(args) != 2 {
				fmt.Fprintln(os.Stderr, "usage: segapd upgrade <version>   (from SegAP's releases)")
				os.Exit(2)
			}
			params, _ := json.Marshal(map[string]string{"version": args[1]})
			os.Exit(app.Main([]string{"ctl", "upgrade_release", string(params)}))
		}
	}
	code := app.Main(args)
	kept.Close()
	os.Exit(code)
}

// rootsOwn are the commands that stay root's when root runs them. "version" and "render" touch nothing of the device.
var rootsOwn = map[string]bool{"passwd": true, "root-helper": true, "root-logins": true, "usbport": true, "version": true, "--version": true, "-v": true, "render": true}

// crashed: systemd's word on why the service ends. ExecStop= also runs after a crash: then the access points stay, and
// systemd starts segapd again.
func crashed(result string) bool { return result != "" && result != "success" }

func newApp() *cli.App {
	paths := backend.Paths()
	var sys system.System = system.Real{Private: []string{platform.RunDir + "/", platform.StateDir + "/"}, SyncDir: true}
	if os.Geteuid() != 0 {
		sys = priv.New(sys)
	}
	gui := web.Port(platform.EtcDir) // once: the page listens on the port that the firewall closes to SegAP's networks
	return &cli.App{
		Version: version,
		Paths:   paths,
		Sys:     sys,
		NewController: func(s system.System, logf func(string, ...any)) *apply.Controller {
			c := apply.NewControllerWith(s, paths, backend.Options(s, gui, logf), logf)
			if platform.Unprivileged(s) {
				// It switches a hub's port off and on, which needs root. The helper doesn't do it: on a Raspberry Pi the board's own
				// cable went with it (PI-USERS-DESIGN.md 2.3).
				c.Usb.ResetPort = nil
				c.Usb.Console = priv.Console{Console: c.Usb.Console, Sys: s}
			}
			return c
		},
		StartService: func() error {
			return sys.Exec("systemctl", "start", platform.RootUnits["segapd"])
		},
		TsPaths:  backend.TsPaths(),
		RunDir:   platform.RunDir,
		HTTPPort: -1,
		Release:  debup.Options,
		Caps:     append(append([]string{}, mgmt.Caps...), "linux"),
		Platform: func(s system.System, c *apply.Controller) *mgmt.Platform {
			return &mgmt.Platform{Device: func() mgmt.Device { return facts.Device(s) }, IsUplink: facts.IsUplink,
				DiskPath: "/", BlobDir: platform.StateDir + "/blobs"}
		},
		Host: users.NewHost,
		Extra: func(s system.System, c *apply.Controller) func(string, json.RawMessage) (any, bool, error) {
			more := api.New(s, c)
			return func(method string, p json.RawMessage) (any, bool, error) {
				if res, ok, err := debup.Extra(version, method, p); ok {
					return res, ok, err
				}
				if res, ok, err := kept.Extra(method, p); ok {
					return res, ok, err
				}
				return more(method, p)
			}
		},
		Alive: watchdog(os.Getenv("NOTIFY_SOCKET")),
		Web: func(ctx context.Context, d *daemon.Daemon) error {
			if l, ok := d.Ctl.Engine.OS.(*backend.Linux); ok {
				go l.Vigil(ctx)
			}
			kept = keptlog.Start(ctx, keptlog.Options{Dir: platform.StateDir, Root: "/", Last: d.Log.Last, Logf: d.Log.Logf,
				Handle: func(method string, p json.RawMessage) (any, error) {
					return d.Handle(daemon.Request{Method: method, Params: p})
				}})
			_, err := web.Start(ctx, web.Options{Version: version, Port: gui, Logf: d.Log.Logf, Keep: d.Ctl.ConfirmID,
				Hostname: func() string { return facts.Hostname(d.Ctl.Sys) },
				Handle: func(method string, p json.RawMessage) (any, error) {
					return d.Handle(daemon.Request{Method: method, Params: p})
				}})
			return err
		},
	}
}

func webui(args []string) int {
	what := map[string]func(etcDir string) (string, error){"setup-code": web.SetupCode, "fingerprint": web.Fingerprint,
		"port": func(etcDir string) (string, error) { return strconv.Itoa(web.Port(etcDir)), nil }}
	if len(args) != 1 || what[args[0]] == nil {
		fmt.Fprintln(os.Stderr, "usage: segapd webui setup-code | fingerprint | port")
		return 2
	}
	text, err := what[args[0]](platform.EtcDir)
	if err != nil {
		fmt.Fprintln(os.Stderr, "segapd webui:", err)
		return 1
	}
	fmt.Println(text)
	return 0
}
