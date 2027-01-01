// Package cli is segapd's command line: the daemon and the commands around it. cmd/segapd fills an App in for
// OpenWrt routers (its comment lists the commands).
package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/daemon"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/remoteup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/upgrade"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// App is what differs between the programs built on this package.
type App struct {
	Version string
	Paths   apply.Paths
	// NewController makes the controller on s.
	NewController func(s system.System, logf func(string, ...any)) *apply.Controller
	// StartService starts the service for a `ctl` method that needs the daemon; daemon.ErrNotRunning: there is none.
	StartService func() error

	// What follows is left empty on a router.

	Sys      system.System // nil: system.Real{}
	TsPaths  ts.Paths      // no RunDir: ts.DefaultPaths
	Mgmt     mgmt.Paths    // no Settings: mgmt.DefaultPaths
	RunDir   string        // the local HTTP API's token and port; "": /var/run/segapd
	HTTPPort int           // the local HTTP API's default port; 0: daemon.DefaultHTTPPort, below 0: off
	// Release are the options of an upgrade from a release (nil: remoteup.Defaults).
	Release func(s system.System, version string) remoteup.Options
	// Platform and Caps are what the management agent says of the device (no Platform: this is a router).
	Platform func(s system.System, c *apply.Controller) *mgmt.Platform
	Caps     []string
	// Host adds to what the management server's requests act on (nil: h as it is).
	Host func(h *mgmt.RouterHost, logf func(string, ...any)) mgmt.Host
	// Extra makes the daemon's additional methods (daemon.Daemon.Extra).
	Extra func(s system.System, c *apply.Controller) func(method string, p json.RawMessage) (any, bool, error)
	// Web starts the web server, which works through d.Handle, and returns at once; it ends with ctx.
	Web func(ctx context.Context, d *daemon.Daemon) error
	// Alive tells a service manager's watchdog that segapd works: after every tick, and while the start at boot, an
	// apply or a stop gets on with its commands, which can take longer than the watchdog waits. Silence means a hang.
	// It runs at most once a second, in any goroutine, and must return at once. A wait without a command (for a
	// socket) has no sign of life: it must be shorter than the watchdog's time.
	Alive func()
}

// alive is Alive, at most once a second.
func (a *App) alive() func() {
	var mu sync.Mutex
	var last time.Time
	return func() {
		mu.Lock()
		now := time.Now()
		due := last.IsZero() || now.Sub(last) >= time.Second
		if due {
			last = now
		}
		mu.Unlock()
		if due {
			a.Alive()
		}
	}
}

func (a *App) sys() system.System {
	if a.Sys != nil {
		return a.Sys
	}
	return system.Real{}
}

func (a *App) tsPaths() ts.Paths {
	if a.TsPaths.RunDir != "" {
		return a.TsPaths
	}
	return ts.DefaultPaths()
}

func (a *App) mgmtPaths() mgmt.Paths {
	if a.Mgmt.Settings != "" {
		return a.Mgmt
	}
	return mgmt.DefaultPaths()
}

func (a *App) release() remoteup.Options {
	if a.Release != nil {
		return a.Release(a.sys(), a.Version)
	}
	return remoteup.Defaults(a.sys(), a.Version)
}

func usage() {
	fmt.Fprint(os.Stderr, `usage: segapd <command>
  run [--http-port 7380]      run the daemon (the local API also on http://127.0.0.1:<port>; 0: off)
  ctl <method> [json]         status | config-get | validate | apply | confirm | rollback | start | stop | logs
                              usb_status | usb_link_save | usb_link_delete | usb_direction | usb_enable_networking
                              usb_move_subnet | board_get | board_set | board_reboot | board_fw | board_login
                              board_password_reset | watch | usb_console (root only: {serial, line} to a board's console)
                              ts_info | ts_install | ts_login | ts_logout | ts_auth_key | ts_exit_nodes | ts_restart | ts_gc
                              mgmt_status | mgmt_enroll {serverUrl, code, publicUrl?} or {link} | mgmt_connect | mgmt_disconnect
                              mgmt_remove | upgrade {ipk} | upgrade_status |
                              upgrade_release {version[, base]} | upgrade_releases
                              (JSON params on stdin or as the argument)
  stop                        remove everything SegAP set up
  hotplug                     attach a new VLAN port (env ACTION, DEVICENAME)
  usb-hotplug                 a USB device came or went (hotplug.d/usb)
  usb-dhcp-event <event>      a USB link's DHCP event (udhcpc's environment)
  render --config F --sysinfo F --out DIR
  sysinfo                     print this router's sysinfo JSON
  upgrade <ipk>               replace the segap package with <ipk> on a router whose flash can't hold both: checked,
                              run detached (it survives segapd's stop and a dropped SSH or management connection),
                              its progress followed here
  version
`)
}

// Main runs the command args (without the program's name) and returns the exit code.
func (a *App) Main(args []string) int {
	if len(args) < 1 {
		usage()
		return 2
	}
	var code int
	switch args[0] {
	case "run":
		code = a.cmdRun(args[1:])
	case "ctl":
		code = a.cmdCtl(args[1:])
	case "stop":
		code = a.cmdStop()
	case "hotplug":
		code = a.cmdHotplug()
	case "usb-hotplug":
		code = a.cmdUsbHotplug()
	case "usb-dhcp-event":
		code = a.cmdUsbDhcpEvent(args[1:])
	case "render":
		code = cmdRender(args[1:])
	case "sysinfo":
		code = a.cmdSysinfo()
	case "upgrade":
		code = a.cmdUpgrade(args[1:])
	case "version", "--version", "-v":
		fmt.Println(a.Version)
	default:
		usage()
		code = 2
	}
	return code
}

func stderrf(format string, a ...any) { fmt.Fprintf(os.Stderr, format+"\n", a...) }

func (a *App) cmdRun(args []string) int {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	port := a.HTTPPort
	if port == 0 {
		port = daemon.DefaultHTTPPort
	}
	httpPort := fs.Int("http-port", max(port, 0), "the local API's port on 127.0.0.1 (0: off)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *httpPort < 0 || *httpPort > 65535 {
		stderrf("segapd run: --http-port must be 0-65535")
		return 2
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	signal.Ignore(syscall.SIGHUP, syscall.SIGPIPE)
	log := daemon.NewLogBuf(1000)
	log.Logf("segapd %s", a.Version)
	paths := a.Paths
	sys := system.Logged{System: a.sys(), Logf: log.Logf}
	var alive func()
	ctlSys := system.System(sys)
	if a.Alive != nil {
		alive = a.alive()
		alive()
		// Only the controller's commands count: the management agent goes on when the controller hangs.
		ctlSys = system.Beating{System: sys, Beat: alive}
	}
	ctl := a.NewController(ctlSys, log.Logf)
	release := a.release()
	host := &mgmt.RouterHost{Ctl: ctl, Sys: a.sys(), Log: func(n int) []string { return log.Last(n) }, Release: &release}
	if a.Platform != nil {
		host.Platform = a.Platform(sys, ctl)
	}
	var agentHost mgmt.Host = host
	if a.Host != nil {
		agentHost = a.Host(host, log.Logf)
	}
	agent := &mgmt.Agent{Host: agentHost, Sys: sys, Paths: a.mgmtPaths(), Logf: log.Logf, Version: a.Version, Node: ctl.Ts, Caps: a.Caps}
	// Giving GL's tethering back restarts GL's Tailscale, which carries the management connection: the server is told.
	ctl.Usb.OnHandBack = func() {
		agent.Notify("router.reconnecting", map[string]any{"reason": "tethering", "expectedS": 60,
			"message": "handing the HaLow board back to GL's tethering: GL restarts its Tailscale (the management connection reconnects)"})
	}
	d := &daemon.Daemon{Ctl: ctl, Log: log, Path: paths.Socket, HTTPPort: *httpPort, RunDir: a.RunDir, Mgmt: agent, Release: release, Alive: alive}
	if a.Extra != nil {
		d.Extra = a.Extra(sys, ctl)
	}
	if a.Web != nil {
		if err := a.Web(ctx, d); err != nil {
			// Not fatal: SegAP and the command line work without it.
			log.Logf("web: %v", err)
		}
	}
	if err := d.Run(ctx); err != nil {
		stderrf("segapd: %v", err)
		return 1
	}
	return 0
}

// methods that take params.
var withParams = map[string]bool{"apply": true, "validate": true, "confirm": true, "logs": true,
	"usb_link_save": true, "usb_link_delete": true, "usb_direction": true, "usb_enable_networking": true,
	"usb_move_subnet": true, "board_get": true, "board_set": true, "board_reboot": true, "board_fw": true,
	"board_login": true, "board_password_reset": true, "watch": true, "usb_console": true,
	"ts_install": true, "ts_login": true, "ts_logout": true, "ts_auth_key": true, "ts_exit_nodes": true, "ts_restart": true,
	"mgmt_enroll": true, "upgrade": true, "upgrade_release": true}

// methods that wait for a board's API (up to 2 x 8 s with a pending password) or an apply.
var slowMethods = map[string]bool{"apply": true, "start": true, "stop": true, "rollback": true, "usb_link_save": true,
	"usb_link_delete": true, "board_get": true, "board_set": true, "board_reboot": true, "board_fw": true, "board_login": true,
	"mgmt_enroll": true}

// methods that start the service when it isn't running.
var needsDaemon = map[string]bool{"apply": true, "confirm": true, "rollback": true, "start": true, "mgmt_enroll": true,
	"mgmt_connect": true}

func readParams(method string, args []string) (json.RawMessage, error) {
	if len(args) > 0 {
		if !json.Valid([]byte(args[0])) {
			return nil, errors.New("the argument is not JSON")
		}
		return json.RawMessage(args[0]), nil
	}
	if !withParams[method] {
		return nil, nil
	}
	fi, err := os.Stdin.Stat()
	if err != nil || fi.Mode()&os.ModeCharDevice != 0 {
		return nil, nil
	}
	data, err := io.ReadAll(os.Stdin)
	if err != nil {
		return nil, err
	}
	data = bytes.TrimSpace(data)
	if len(data) == 0 {
		return nil, nil
	}
	if !json.Valid(data) {
		return nil, errors.New("stdin is not JSON")
	}
	return data, nil
}

func printJSON(v any) {
	data, _ := json.Marshal(v)
	os.Stdout.Write(append(data, '\n'))
}

func fail(err error) int {
	printJSON(map[string]string{"error": err.Error()})
	return 1
}

func (a *App) localController() *apply.Controller {
	return a.NewController(a.sys(), stderrf)
}

func (a *App) cmdCtl(args []string) int {
	if len(args) == 0 {
		usage()
		return 2
	}
	method := strings.ReplaceAll(args[0], "-", "_")
	if method == "config_get" {
		method = "config-get"
	}
	params, err := readParams(method, args[1:])
	if err != nil {
		return fail(err)
	}
	paths := a.Paths
	timeout := 30 * time.Second
	if slowMethods[method] {
		timeout = 180 * time.Second
	}
	res, err := daemon.Call(paths.Socket, method, params, timeout)
	if errors.Is(err, daemon.ErrNotRunning) {
		res, err = a.notRunning(method, params, timeout)
	}
	if err != nil {
		return fail(err)
	}
	os.Stdout.Write(append(res, '\n'))
	return 0
}

// notRunning answers what it can without the daemon, and starts the service for the rest.
func (a *App) notRunning(method string, params json.RawMessage, timeout time.Duration) (json.RawMessage, error) {
	paths := a.Paths
	marshal := func(v any, err error) (json.RawMessage, error) {
		if err != nil {
			return nil, err
		}
		return json.Marshal(v)
	}
	switch method {
	case "status":
		st := status.NotRunning()
		us := a.localController().Usb.Offline(fileConfig(paths))
		st.Usb = &us
		info := ts.New(a.sys(), a.tsPaths(), nil).Info(fileConfig(paths), false)
		st.Tailscale = &info
		return marshal(st, nil)
	case "usb_status":
		return marshal(a.localController().Usb.Offline(fileConfig(paths)), nil)
	case "ts_info":
		return marshal(ts.New(a.sys(), a.tsPaths(), nil).Info(fileConfig(paths), true), nil)
	case "usb_console":
		var in struct {
			Serial string `json:"serial"`
			Line   string `json:"line"`
		}
		if len(params) > 0 {
			if err := json.Unmarshal(params, &in); err != nil {
				return nil, err
			}
		}
		return marshal(usb.New(a.sys(), paths.Usb, nil).ConsoleLine(in.Serial, in.Line))
	case "config-get":
		return marshal(apply.ConfigGetLocal(a.localController()))
	case "validate":
		var in apply.ValidateParams
		if len(params) > 0 {
			if err := json.Unmarshal(params, &in); err != nil {
				return nil, err
			}
		}
		return marshal(a.localController().ValidateChange(in))
	case "logs":
		return marshal(map[string][]string{"lines": {}}, nil)
	case "usb_link_save", "usb_link_delete":
		// SegAP isn't running: the link is only saved (checked as for an apply), as with the daemon while stopped.
		var in struct {
			ID        string          `json:"id"`
			Link      json.RawMessage `json:"link"`
			ReachFrom []string        `json:"reachFrom"`
		}
		if len(params) > 0 {
			if err := json.Unmarshal(params, &in); err != nil {
				return nil, err
			}
		}
		if method == "usb_link_delete" {
			return marshal(a.localController().UsbLinkDelete(in.ID))
		}
		return marshal(a.localController().UsbLinkSave(apply.LinkSaveParams{Link: in.Link, ReachFrom: in.ReachFrom}))
	case "stop":
		return marshal(map[string]bool{"ok": true}, a.localController().Stop(true))
	case "mgmt_status":
		return marshal(mgmt.OfflineStatus(a.sys(), a.mgmtPaths()), nil)
	case "upgrade_release", "upgrade_releases", "upgrade_status":
		res, _, err := daemon.HandleRelease(a.sys(), a.release(), method, params, true)
		return marshal(res, err)
	case "upgrade":
		res, _, err := daemon.HandleUpgrade(a.sys(), upgrade.DefaultPaths(), method, params)
		return marshal(res, err)
	case "mgmt_disconnect", "mgmt_remove":
		// Without the daemon nothing is connected: the enrollment file only.
		st := &mgmt.Store{Sys: a.sys(), File: a.mgmtPaths().Settings}
		if method == "mgmt_remove" {
			return marshal(map[string]bool{"ok": true}, st.Clear())
		}
		s := st.Load()
		if s == nil {
			return nil, errors.New("this " + config.DeviceWord + " is not enrolled with a management server")
		}
		s.Enabled = false
		return marshal(map[string]bool{"ok": true}, st.Save(s))
	}
	if !needsDaemon[method] {
		return nil, daemon.ErrNotRunning
	}
	if err := a.StartService(); err != nil {
		return nil, err
	}
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := daemon.Call(paths.Socket, "ping", nil, 5*time.Second); err == nil {
			return daemon.Call(paths.Socket, method, params, timeout)
		}
		time.Sleep(300 * time.Millisecond)
	}
	return nil, daemon.ErrNotRunning
}

// fileConfig is config.json, parsed (nil if it can't be read).
func fileConfig(paths apply.Paths) *config.Config {
	data, err := os.ReadFile(paths.ConfigFile)
	if err != nil {
		return nil
	}
	c, err := config.Parse(data)
	if err != nil {
		return nil
	}
	return c
}

// cmdStop is the service's stop: everything SegAP set up goes, the config stays, and SegAP starts again at boot.
func (a *App) cmdStop() int {
	paths := a.Paths
	_, err := daemon.Call(paths.Socket, "teardown", nil, 180*time.Second)
	if errors.Is(err, daemon.ErrNotRunning) {
		s := a.sys()
		terr := ts.Cleanup(s, a.tsPaths(), stderrf)
		ts.RouterCleanupAt(s, a.tsPaths(), stderrf)
		uerr := usb.Cleanup(s, paths.Usb, true, stderrf)
		err = a.localController().Engine.Stop()
		if err == nil {
			err = uerr
		}
		if err == nil {
			err = terr
		}
	}
	if err != nil {
		stderrf("segapd stop: %v", err)
		return 1
	}
	return 0
}

// cmdHotplug attaches a VLAN port hostapd just created (segap-2g-v1...) to its group's bridge.
func (a *App) cmdHotplug() int {
	dev := os.Getenv("DEVICENAME")
	if dev == "" {
		dev = os.Getenv("INTERFACE")
	}
	if os.Getenv("ACTION") != "add" || !strings.HasPrefix(dev, "segap-") || !strings.Contains(dev, "-v") {
		return 0
	}
	if a.Platform != nil {
		return 0 // only a router's hotplug script calls this: elsewhere package linux/wifi has the ports
	}
	s := system.Real{Timeout: 10 * time.Second}
	_ = apply.FilterNewPort(s, a.Paths.PortsFile, dev) // also at boot, before there is a port map
	for _, p := range apply.LoadPorts(s, a.Paths.PortsFile) {
		if p.Name != dev {
			continue
		}
		if !system.Exists(s, "/sys/class/net/"+p.Bridge) {
			return 0 // SegAP isn't running; the daemon attaches it when it starts
		}
		filter, err := apply.AttachPort(s, p)
		if err == nil {
			err = filter
		}
		if err != nil {
			_ = exec.Command("logger", "-t", "segapd", "hotplug: "+err.Error()).Run()
			return 1
		}
		return 0
	}
	return 0
}

// cmdUsbHotplug: a USB device came or went; the daemon (if it runs) looks at once.
func (a *App) cmdUsbHotplug() int {
	_, _ = daemon.Call(a.Paths.Socket, "usb_hotplug", nil, 20*time.Second)
	return 0
}

// cmdUsbDhcpEvent hands a USB link's DHCP event (udhcpc's environment) to the daemon, which checks it.
func (a *App) cmdUsbDhcpEvent(args []string) int {
	if len(args) < 1 {
		return 2
	}
	ev := usb.DhcpEvent{Event: args[0], Interface: os.Getenv("interface"), IP: os.Getenv("ip"), Mask: os.Getenv("mask"),
		Subnet: os.Getenv("subnet"), Router: os.Getenv("router"), DNS: os.Getenv("dns")}
	data, _ := json.Marshal(ev)
	if _, err := daemon.Call(a.Paths.Socket, "usb_dhcp_event", data, 30*time.Second); err != nil && !errors.Is(err, daemon.ErrNotRunning) {
		stderrf("segapd usb-dhcp-event: %v", err)
	}
	return 0 // udhcpc goes on either way
}

func cmdRender(args []string) int {
	fs := flag.NewFlagSet("render", flag.ContinueOnError)
	cfgPath := fs.String("config", "", "config.json")
	siPath := fs.String("sysinfo", "", "sysinfo.json (segapd sysinfo)")
	out := fs.String("out", "", "output directory")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *cfgPath == "" || *siPath == "" || *out == "" {
		fs.Usage()
		return 2
	}
	data, err := os.ReadFile(*cfgPath)
	if err != nil {
		stderrf("%v", err)
		return 1
	}
	cfg, err := config.Parse(data)
	if err != nil {
		stderrf("%v", err)
		return 1
	}
	si, err := render.LoadSysInfo(*siPath)
	if err != nil {
		stderrf("%v", err)
		return 1
	}
	files := apply.RenderFiles(cfg, si)
	if err := WriteOutputs(*out, files); err != nil {
		stderrf("%v", err)
		return 1
	}
	var names []string
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)
	stderrf("wrote %s: %s", *out, strings.Join(names, ", "))
	if _, bad := files["problems.txt"]; bad {
		stderrf("%s", strings.TrimSpace(files["problems.txt"]))
		return 1
	}
	return 0
}

// OutputNames are every file render may write (stale ones are removed).
var OutputNames = []string{"uci.batch", "dnsmasq.conf", "segap.nft", "commands.sh", "usb.sh", "ts.sh", "warnings.txt", "problems.txt"}

// WriteOutputs writes the render files into dir (another backend's plan has more than OutputNames) and removes outputs
// of an earlier render that are not in files.
func WriteOutputs(dir string, files map[string]string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	for _, n := range OutputNames {
		content, ok := files[n]
		p := filepath.Join(dir, n)
		if !ok {
			_ = os.Remove(p)
			continue
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			return err
		}
	}
	for n, content := range files {
		if slices.Contains(OutputNames, n) {
			continue // written
		}
		if err := os.WriteFile(filepath.Join(dir, n), []byte(content), 0o644); err != nil {
			return err
		}
	}
	return nil
}

// cmdUpgrade starts the upgrade (through the daemon when it runs, else here) and follows its log until its result:
// the runner goes on by itself if this command is cut off (an SSH session over the tailnet drops with GL's
// Tailscale).
func (a *App) cmdUpgrade(args []string) int {
	if len(args) != 1 {
		stderrf("usage: segapd upgrade <segap_<version>_<arch>.ipk>")
		return 2
	}
	ipk, err := filepath.Abs(args[0])
	if err != nil {
		return fail(err)
	}
	params, _ := json.Marshal(map[string]string{"ipk": filepath.ToSlash(ipk)})
	res, err := daemon.Call(a.Paths.Socket, "upgrade", params, 60*time.Second)
	if errors.Is(err, daemon.ErrNotRunning) {
		var v any
		if v, _, err = daemon.HandleUpgrade(a.sys(), upgrade.DefaultPaths(), "upgrade", params); err == nil {
			res, _ = json.Marshal(v)
		}
	}
	if err != nil {
		return fail(err)
	}
	var pl upgrade.Plan
	_ = json.Unmarshal(res, &pl)
	fmt.Printf("segap %s -> %s: started (flash: %d KB free + %d KB of the old package, %d KB needed)\n"+
		"It goes on by itself; follow it with: segapd ctl upgrade_status, or tail -f %s\n", pl.From, pl.To, pl.FreeKB, pl.OldKB, pl.NewKB, pl.Log)
	// Followed from a shell this process becomes: nothing may keep running from the segapd binary the upgrade
	// removes (jffs2 can't free a file a process still runs from).
	err = syscall.Exec("/bin/sh", []string{"sh", "-c", followScript, "sh", pl.Log, pl.Result}, os.Environ())
	stderrf("segapd upgrade: can't follow it here (%v)", err)
	return 0
}

// followScript prints the upgrade's log as it grows, then its result; exit 0 when it worked.
const followScript = `n=0 t=0
while [ $t -lt 1200 ]; do
	if [ -f "$1" ]; then
		c=$(wc -l < "$1")
		[ "$c" -gt "$n" ] && sed -n "$((n + 1)),${c}p" "$1" && n=$c
	fi
	if [ -f "$2" ]; then
		[ -f "$1" ] && sed -n "$((n + 1)),\$p" "$1"
		cat "$2"
		grep -q '"ok":true' "$2"
		exit $?
	fi
	sleep 1
	t=$((t + 1))
done
echo "no result after 20 minutes: see $1" >&2
exit 1`

func (a *App) cmdSysinfo() int {
	si, err := a.localController().Collect()
	if err != nil {
		stderrf("%v", err)
		return 1
	}
	data, _ := json.MarshalIndent(si, "", "  ")
	os.Stdout.Write(append(data, '\n'))
	return 0
}
