// segapd: SegAP for OpenWrt routers.
//
//	segapd run                        the daemon (procd runs it from /etc/init.d/segap)
//	segapd ctl <method> [json]        the local API (JSON params on stdin or as the argument; JSON out)
//	segapd stop                       remove everything SegAP set up (the service's stop; package removal)
//	segapd hotplug                    from /etc/hotplug.d/net/30-segap: attach a new VLAN port to its bridge
//	segapd usb-hotplug                from /etc/hotplug.d/usb/32-segap: a USB device came or went
//	segapd usb-dhcp-event <event>     from udhcpc's script (/usr/libexec/segap/udhcpc.sh): a USB link's lease
//	segapd render --config F --sysinfo F --out DIR
//	                                  write the plan's files without touching the router
//	segapd sysinfo                    print what segapd reads from this router (a render --sysinfo input)
//	segapd upgrade <ipk>              replace the segap package where flash can't hold two (detached; follows it)
//	segapd version
package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/cli"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/daemon"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

var version = "dev"

const initScript = "/etc/init.d/segap"

func main() {
	paths := apply.DefaultPaths()
	app := &cli.App{
		Version: version,
		Paths:   paths,
		NewController: func(s system.System, logf func(string, ...any)) *apply.Controller {
			return apply.NewController(s, paths, logf)
		},
		StartService: startService,
	}
	os.Exit(app.Main(os.Args[1:]))
}

func startService() error {
	if _, err := os.Stat(initScript); err != nil {
		return daemon.ErrNotRunning
	}
	if out, err := exec.Command(initScript, "start").CombinedOutput(); err != nil {
		return fmt.Errorf("%s start: %v: %s", initScript, err, strings.TrimSpace(string(out)))
	}
	return nil
}
