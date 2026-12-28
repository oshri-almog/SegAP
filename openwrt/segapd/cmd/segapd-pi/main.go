// segapd-pi is segapd for Raspberry Pi OS and Debian, installed as /usr/sbin/segapd: the same daemon and commands as on
// a router (cmd/segapd) with the Linux backend and the web GUI. It is a program of its own so that nothing of these is
// in the router's.
//
//	segapd webui setup-code           a new one-time code for the web GUI's first password
//	segapd webui passwd               set the web GUI's password (read from stdin)
//	segapd unit-stop                  the systemd unit's ExecStop
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/cli"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/daemon"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/api"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/backend"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/debup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/web"
)

var version = "dev"

func main() {
	config.DeviceWord, config.DeviceUI = platform.DefaultWord, "SegAP's web page"
	app := newApp()
	args := os.Args[1:]
	if len(args) > 0 {
		switch args[0] {
		case "webui":
			os.Exit(webui(args[1:]))
		case "unit-stop":
			// ExecStop also runs after a crash: then the access points stay, and systemd starts segapd again.
			if r := os.Getenv("SERVICE_RESULT"); r != "" && r != "success" {
				os.Exit(0)
			}
			os.Exit(app.Main([]string{"stop"}))
		}
	}
	os.Exit(app.Main(args))
}

func newApp() *cli.App {
	paths := backend.Paths()
	return &cli.App{
		Version: version,
		Paths:   paths,
		Sys:     system.Real{Private: []string{platform.RunDir + "/", platform.StateDir + "/"}, SyncDir: true},
		NewController: func(s system.System, logf func(string, ...any)) *apply.Controller {
			return apply.NewControllerWith(s, paths, backend.Options(s, logf), logf)
		},
		StartService: func() error {
			if out, err := exec.Command("systemctl", "start", "segap.service").CombinedOutput(); err != nil {
				return fmt.Errorf("systemctl start segap: %v: %s", err, strings.TrimSpace(string(out)))
			}
			return nil
		},
		TsPaths:  backend.TsPaths(),
		RunDir:   platform.RunDir,
		HTTPPort: -1,
		Release:  debup.Options,
		Caps:     append(append([]string{}, mgmt.Caps...), "linux"),
		Platform: func(s system.System, c *apply.Controller) *mgmt.Platform {
			return &mgmt.Platform{Device: func() mgmt.Device { return facts.Device(s) }, DiskPath: "/", BlobDir: platform.StateDir + "/blobs"}
		},
		Extra: api.New,
		Web: func(ctx context.Context, d *daemon.Daemon) error {
			_, err := web.Start(ctx, web.Options{Version: version, Logf: d.Log.Logf, Keep: d.Ctl.ConfirmID,
				Handle: func(method string, p json.RawMessage) (any, error) {
					return d.Handle(daemon.Request{Method: method, Params: p})
				}})
			return err
		},
	}
}

func webui(args []string) int {
	var err error
	switch {
	case len(args) == 1 && args[0] == "setup-code":
		var code string
		if code, err = web.SetupCode(platform.EtcDir); err == nil {
			fmt.Println(code)
		}
	case len(args) == 1 && args[0] == "passwd":
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		err = web.SetPassword(platform.EtcDir, strings.TrimRight(line, "\r\n"))
	default:
		fmt.Fprintln(os.Stderr, "usage: segapd webui setup-code | passwd")
		return 2
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "segapd webui:", err)
		return 1
	}
	return 0
}
