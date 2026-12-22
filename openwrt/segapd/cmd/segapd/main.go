// segapd: SegAP for OpenWrt routers.
//
//	segapd run                        the daemon (procd runs it from /etc/init.d/segap)
//	segapd ctl <method> [json]        the local API (JSON params on stdin or as the argument; JSON out)
//	segapd stop                       remove everything SegAP set up (the service's stop; package removal)
//	segapd hotplug                    from /etc/hotplug.d/net/30-segap: attach a new VLAN port to its bridge
//	segapd render --config F --sysinfo F --out DIR
//	                                  write the plan's files without touching the router
//	segapd sysinfo                    print what segapd reads from this router (a render --sysinfo input)
//	segapd version
package main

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
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/daemon"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

var version = "dev"

const initScript = "/etc/init.d/segap"

func usage() {
	fmt.Fprint(os.Stderr, `usage: segapd <command>
  run                         run the daemon
  ctl <method> [json]         status | config-get | validate | apply | confirm | rollback | start | stop | logs
                              (JSON params on stdin or as the argument)
  stop                        remove everything SegAP set up
  hotplug                     attach a new VLAN port (env ACTION, DEVICENAME)
  render --config F --sysinfo F --out DIR
  sysinfo                     print this router's sysinfo JSON
  version
`)
}

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	var code int
	switch os.Args[1] {
	case "run":
		code = cmdRun()
	case "ctl":
		code = cmdCtl(os.Args[2:])
	case "stop":
		code = cmdStop()
	case "hotplug":
		code = cmdHotplug()
	case "render":
		code = cmdRender(os.Args[2:])
	case "sysinfo":
		code = cmdSysinfo()
	case "version", "--version", "-v":
		fmt.Println(version)
	default:
		usage()
		code = 2
	}
	os.Exit(code)
}

func stderrf(format string, a ...any) { fmt.Fprintf(os.Stderr, format+"\n", a...) }

func cmdRun() int {
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	signal.Ignore(syscall.SIGHUP, syscall.SIGPIPE)
	log := daemon.NewLogBuf(1000)
	log.Logf("segapd %s", version)
	paths := apply.DefaultPaths()
	ctl := apply.NewController(system.Logged{System: system.Real{}, Logf: log.Logf}, paths, log.Logf)
	d := &daemon.Daemon{Ctl: ctl, Log: log, Path: paths.Socket}
	if err := d.Run(ctx); err != nil {
		stderrf("segapd: %v", err)
		return 1
	}
	return 0
}

// methods that take params.
var withParams = map[string]bool{"apply": true, "validate": true, "confirm": true, "logs": true}

// methods that start the service when it isn't running.
var needsDaemon = map[string]bool{"apply": true, "confirm": true, "rollback": true, "start": true}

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

func localController() *apply.Controller {
	return apply.NewController(system.Real{}, apply.DefaultPaths(), func(f string, a ...any) { stderrf(f, a...) })
}

func cmdCtl(args []string) int {
	if len(args) == 0 {
		usage()
		return 2
	}
	method := args[0]
	params, err := readParams(method, args[1:])
	if err != nil {
		return fail(err)
	}
	paths := apply.DefaultPaths()
	timeout := 30 * time.Second
	if method == "apply" || method == "start" || method == "stop" || method == "rollback" {
		timeout = 180 * time.Second
	}
	res, err := daemon.Call(paths.Socket, method, params, timeout)
	if errors.Is(err, daemon.ErrNotRunning) {
		res, err = notRunning(method, params, paths, timeout)
	}
	if err != nil {
		return fail(err)
	}
	os.Stdout.Write(append(res, '\n'))
	return 0
}

// notRunning answers what it can without the daemon, and starts the service for the rest.
func notRunning(method string, params json.RawMessage, paths apply.Paths, timeout time.Duration) (json.RawMessage, error) {
	marshal := func(v any, err error) (json.RawMessage, error) {
		if err != nil {
			return nil, err
		}
		return json.Marshal(v)
	}
	switch method {
	case "status":
		return marshal(status.NotRunning(), nil)
	case "config-get":
		return marshal(apply.ConfigGetLocal(localController()))
	case "validate":
		var in struct {
			Config json.RawMessage `json:"config"`
		}
		if len(params) > 0 {
			if err := json.Unmarshal(params, &in); err != nil {
				return nil, err
			}
		}
		return marshal(localController().Validate(in.Config))
	case "logs":
		return marshal(map[string][]string{"lines": {}}, nil)
	case "stop":
		return marshal(map[string]bool{"ok": true}, localController().Stop(true))
	}
	if !needsDaemon[method] {
		return nil, daemon.ErrNotRunning
	}
	if _, err := os.Stat(initScript); err != nil {
		return nil, daemon.ErrNotRunning
	}
	if out, err := exec.Command(initScript, "start").CombinedOutput(); err != nil {
		return nil, fmt.Errorf("%s start: %v: %s", initScript, err, strings.TrimSpace(string(out)))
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

// cmdStop is the service's stop: everything SegAP set up goes, the config stays, and SegAP starts again at boot.
func cmdStop() int {
	paths := apply.DefaultPaths()
	_, err := daemon.Call(paths.Socket, "teardown", nil, 180*time.Second)
	if errors.Is(err, daemon.ErrNotRunning) {
		err = localController().Engine.Stop()
	}
	if err != nil {
		stderrf("segapd stop: %v", err)
		return 1
	}
	return 0
}

// cmdHotplug attaches a VLAN port hostapd just created (segap-2g-v1...) to its group's bridge.
func cmdHotplug() int {
	dev := os.Getenv("DEVICENAME")
	if dev == "" {
		dev = os.Getenv("INTERFACE")
	}
	if os.Getenv("ACTION") != "add" || !strings.HasPrefix(dev, "segap-") || !strings.Contains(dev, "-v") {
		return 0
	}
	s := system.Real{Timeout: 10 * time.Second}
	for _, p := range apply.LoadPorts(s, apply.DefaultPaths().PortsFile) {
		if p.Name != dev {
			continue
		}
		if !system.Exists(s, "/sys/class/net/"+p.Bridge) {
			return 0 // SegAP isn't running; the daemon attaches it when it starts
		}
		if err := apply.AttachPort(s, p); err != nil {
			_ = exec.Command("logger", "-t", "segapd", "hotplug: "+err.Error()).Run()
			return 1
		}
		return 0
	}
	return 0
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
var OutputNames = []string{"uci.batch", "dnsmasq.conf", "segap.nft", "commands.sh", "warnings.txt", "problems.txt"}

// WriteOutputs writes the render files into dir and removes outputs of an earlier render that are not in files.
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
	return nil
}

func cmdSysinfo() int {
	s := system.Real{}
	si, err := system.CollectSysInfo(s, apply.LoadRadioOrig(s, apply.DefaultPaths().RadioOrigFile))
	if err != nil {
		stderrf("%v", err)
		return 1
	}
	data, _ := json.MarshalIndent(si, "", "  ")
	os.Stdout.Write(append(data, '\n'))
	return 0
}
