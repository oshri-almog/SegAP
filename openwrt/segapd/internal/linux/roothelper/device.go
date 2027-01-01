package roothelper

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/compile"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/debup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/remoteup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Device is the part of the helper that works on the device itself for segapd, which has no rights but those over the
// network (platform.Act*). segapd may have been broken into: so every value is checked here, against the fixed lists of this
// file or against what the kernel shows, and nothing of a command, a path, a file's text or a unit's name comes from there.
type Device struct {
	sys     system.System
	version string // of SegAP
	now     func() time.Time
	logf    func(format string, a ...any)
	hidden  func(path string) bool // a plain file that others may not read
	folder  func(path string) error
	chown   func(path string, uid int) error
	passwd  string // /etc/passwd
	port    func() *usbport.Port
	release func() remoteup.Options

	mu sync.Mutex // one change at a time

	countMu sync.Mutex
	asked   map[string][]time.Time // when each action was asked for, within its window
	failed  map[string]failure     // the last failure of each, for the log
}

type failure struct {
	text string
	at   time.Time
}

// NewDevice works on this device. version is SegAP's.
func NewDevice(version string, logf func(string, ...any)) *Device {
	s := system.Real{SyncDir: true}
	d := &Device{sys: s, version: version, now: time.Now, logf: logf, hidden: hidden, folder: openFolder, chown: giveTty,
		passwd: "/etc/passwd"}
	d.port = func() *usbport.Port { return usbport.New(s, logf) }
	d.release = func() remoteup.Options { return debup.Options(s, version) }
	return d
}

// limits are how often each action may be asked for. segapd needs far less; what comes more often is not its work.
var limits = map[string]struct {
	n      int
	window time.Duration
}{
	platform.ActUnit: {60, time.Minute}, platform.ActUnmanage: {60, time.Minute},
	platform.ActRadio: {60, time.Minute}, platform.ActBoards: {30, time.Minute}, platform.ActRelease: {30, time.Minute},
	platform.ActNetworkdOn: {30, 10 * time.Minute}, platform.ActNetworkdOff: {30, 10 * time.Minute},
	platform.ActAdapter: {60, time.Minute}, // and adapterMost
	platform.ActTty:     {30, time.Minute},
	platform.ActSockets: {120, time.Minute}, platform.ActMessages: {120, time.Minute}, platform.ActClosed: {120, time.Minute},
	platform.ActPortSet: {30, 10 * time.Minute}, platform.ActPortKeep: {30, 10 * time.Minute}, platform.ActPortRevert: {30, 10 * time.Minute},
	platform.ActUpgrade: {10, time.Hour}, platform.ActUpgrading: {240, time.Minute},
}

// count is one more of key, unless there were n in the window already.
func (d *Device) count(key string, n int, window time.Duration) *Error {
	d.countMu.Lock()
	defer d.countMu.Unlock()
	now := d.now()
	if d.asked == nil {
		d.asked = map[string][]time.Time{}
	}
	d.asked[key] = slices.DeleteFunc(d.asked[key], func(t time.Time) bool { return now.Sub(t) >= window })
	if len(d.asked[key]) >= n {
		e := refuse(CodeWait, "The root helper was asked for this too often.")
		e.WaitS = int((d.asked[key][0].Add(window).Sub(now) + time.Second - 1) / time.Second)
		return e
	}
	d.asked[key] = append(d.asked[key], now)
	return nil
}

// actions are the lines of Helper.actions.
func (d *Device) actions() map[string]func(peer, json.RawMessage) (any, error) {
	all := map[string]func(json.RawMessage) (any, error){
		platform.ActUnit:        d.unit,
		platform.ActUnmanage:    d.unmanage,
		platform.ActRadio:       d.radio,
		platform.ActBoards:      d.boards,
		platform.ActRelease:     d.plain("everything SegAP held goes back", func() error { return host.ReleaseHeld(d.sys) }),
		platform.ActNetworkdOn:  d.plain("settings for udev and systemd-networkd", func() error { return host.SystemdOn(d.sys) }),
		platform.ActNetworkdOff: d.plain("settings for udev and systemd-networkd go", func() error { return host.SystemdOff(d.sys) }),
		platform.ActAdapter:     d.adapter,
		platform.ActTty:         d.tty,
		platform.ActSockets:     d.sockets,
		platform.ActMessages:    d.messages,
		platform.ActClosed:      d.closed,
		platform.ActPortSet:     d.portSet,
		platform.ActPortKeep:    d.plain("USB port: the change is kept", func() error { return d.port().Keep() }),
		platform.ActPortRevert:  d.plain("USB port: the change goes back", func() error { return d.port().Revert() }),
		platform.ActUpgrade:     d.upgrade,
		platform.ActUpgrading:   d.upgrading,
	}
	out := map[string]func(peer, json.RawMessage) (any, error){}
	for name, run := range all {
		l := limits[name]
		out[name] = func(_ peer, params json.RawMessage) (any, error) {
			if e := d.count(name, l.n, l.window); e != nil {
				if e := d.count("log "+name, 1, time.Minute); e == nil {
					d.logf("%s: asked for more than %d times in %v: refused", name, l.n, l.window)
				}
				return nil, e
			}
			return run(params)
		}
	}
	return out
}

// change does something, one at a time, and logs what. A failure that stays the same is logged again after ten minutes.
func (d *Device) change(what string, run func() error) (any, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return struct{}{}, d.done(what, run())
}

func (d *Device) done(what string, err error) error {
	d.countMu.Lock()
	defer d.countMu.Unlock()
	if d.failed == nil {
		d.failed = map[string]failure{}
	}
	if err == nil {
		delete(d.failed, what)
		d.logf("%s", what)
		return nil
	}
	now := d.now()
	for k, f := range d.failed {
		if now.Sub(f.at) >= 10*time.Minute {
			delete(d.failed, k)
		}
	}
	if d.failed[what].text != err.Error() {
		d.failed[what] = failure{err.Error(), now}
		d.logf("%s: failed: %v", what, err)
	}
	var c *host.ConflictError
	if errors.As(err, &c) {
		return &Error{Code: CodeBeside, Message: c.Error(), Program: c.Program, Fix: c.Fix}
	}
	if e := (*Error)(nil); errors.As(err, &e) {
		return e
	}
	return refuse(CodeFailed, "%v", err)
}

// plain is a change without an input.
func (d *Device) plain(what string, run func() error) func(json.RawMessage) (any, error) {
	return func(params json.RawMessage) (any, error) {
		if len(params) != 0 {
			return nil, errRequest
		}
		return d.change(what, run)
	}
}

// ---------------------------------------------------------------- units, NetworkManager, systemd-networkd

// unitArgs is systemctl's command line for each thing that may be done with each unit.
func unitArgs(in platform.RootUnit) []string {
	unit := platform.RootUnits[in.Unit]
	verbs := map[string][]string{}
	switch in.Unit {
	case "ap-2g", "ap-5g":
		// segapd waits itself: systemctl's own waiting can take 90 seconds.
		verbs = map[string][]string{"start": {"start", "--no-block"}, "stop": {"stop", "--no-block"}, "kill": {"kill", "-s", "KILL"}, "reset": {"reset-failed"}}
	case "dhcp", "dns":
		verbs = map[string][]string{"restart": {"restart"}, "stop": {"stop"}}
	case "segapd":
		verbs = map[string][]string{"start": {"start"}} // "segapd ctl start" by somebody with sudo
	}
	if unit == "" || verbs[in.Do] == nil {
		return nil
	}
	return append(append([]string{"systemctl"}, verbs[in.Do]...), unit)
}

func (d *Device) unit(params json.RawMessage) (any, error) {
	var in platform.RootUnit
	if decode(params, &in) != nil {
		return nil, errRequest
	}
	argv := unitArgs(in)
	if argv == nil {
		return nil, errRequest
	}
	// Not behind a change that takes long, such as NetworkManager's: an access point must stop at any time.
	return struct{}{}, d.done(strings.Join(argv, " "), d.sys.Exec(argv...))
}

func (d *Device) unmanage(params json.RawMessage) (any, error) {
	var in platform.RootUnmanage
	if decode(params, &in) != nil || in.Ifname != "segap-2g" && in.Ifname != "segap-5g" {
		return nil, errRequest
	}
	return d.change("NetworkManager leaves "+in.Ifname+" alone", func() error {
		return d.sys.Exec("nmcli", "device", "set", in.Ifname, "managed", "no")
	})
}

var macRe = regexp.MustCompile(`^[0-9a-f]{2}(:[0-9a-f]{2}){5}$`)

func (d *Device) radio(params json.RawMessage) (any, error) {
	var in platform.RootRadio
	if decode(params, &in) != nil || !macRe.MatchString(in.MAC) {
		return nil, errRequest
	}
	held, err := host.HeldRadios(d.sys)
	if err != nil {
		return nil, err
	}
	what := "radio " + in.MAC + " is given to SegAP"
	if in.Hold {
		if !d.hasRadio(in.MAC) {
			return nil, refuse(CodeMissing, "There is no Wi-Fi radio %s on this device.", in.MAC)
		}
		if err := d.folder("/etc/NetworkManager/conf.d"); err != nil {
			return nil, err
		}
	} else {
		if !slices.Contains(held, in.MAC) {
			return struct{}{}, nil
		}
		what = "radio " + in.MAC + " goes back"
	}
	return d.change(what, func() error { return host.HoldRadio(d.sys, in.MAC, in.Hold) })
}

const sysPhy = "/sys/class/ieee80211"

func (d *Device) hasRadio(mac string) bool {
	phys, _ := d.sys.ListDir(sysPhy)
	return slices.ContainsFunc(phys, func(p string) bool { return d.read(sysPhy+"/"+p+"/macaddress") == mac })
}

func (d *Device) read(path string) string {
	data, _ := d.sys.ReadFile(path)
	return strings.ToLower(strings.TrimSpace(string(data)))
}

// maxBoards is more than a device can have links to.
const maxBoards = 16

func (d *Device) boards(params json.RawMessage) (any, error) {
	var in platform.RootBoards
	if decode(params, &in) != nil || in.Serials == nil || len(in.Serials) > maxBoards {
		return nil, errRequest
	}
	for _, s := range in.Serials {
		if s == "" || config.NormalizeSerial(s) != s {
			return nil, errRequest
		}
	}
	if err := d.folder("/etc/udev/rules.d"); err != nil {
		return nil, err
	}
	what := "no HaLow board is given to SegAP"
	if len(in.Serials) > 0 {
		what = "HaLow boards given to SegAP: " + strings.Join(in.Serials, " ")
	}
	return d.change(what, func() error { return host.HoldBoards(d.sys, in.Serials) })
}

var ttyRe = regexp.MustCompile(`^ttyACM\d{1,3}$`)

// tty gives the console of a HaLow board to segapduser, until the board is plugged in again. Its group stays, which is for the
// people on this device. Other consoles are none of segapd's business: on the USB port's somebody may type a password.
func (d *Device) tty(params json.RawMessage) (any, error) {
	var in platform.RootTty
	if decode(params, &in) != nil || !ttyRe.MatchString(in.Tty) {
		return nil, errRequest
	}
	if !slices.ContainsFunc(usb.ScanUSB(d.sys).Boards, func(b usb.Board) bool { return b.Tty == in.Tty }) {
		return nil, refuse(CodeForbidden, "%s isn't the console of a HaLow board.", in.Tty)
	}
	f, err := fields(d.passwd, Segapd, 7)
	if err != nil {
		return nil, err
	}
	if f == nil {
		return nil, errMissing(Segapd)
	}
	uid, err := strconv.Atoi(f[2])
	if err != nil {
		return nil, err
	}
	return d.change("the console "+in.Tty+" of a HaLow board is given to SegAP", func() error { return d.chown("/dev/"+in.Tty, uid) })
}

// giveTty: the group stays.
func giveTty(path string, uid int) error {
	fi, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if fi.Mode()&os.ModeCharDevice == 0 {
		return fmt.Errorf("%s isn't a terminal", path)
	}
	return os.Lchown(path, uid, -1)
}

// ---------------------------------------------------------------- the driver of an adapter

const (
	usbDevices = "/sys/bus/usb/devices"
	usbDrivers = "/sys/bus/usb/drivers"
	// takenOff are the adapters whose driver is off: interface -> driver. Only these get one put on, and only that one.
	takenOff = RunDir + "/adapters.json"

	// segapd loads a driver again at most five times in half an hour (wifi.Limits).
	adapterMost   = 6
	adapterWindow = 30 * time.Minute
)

var (
	usbInterfaceRe = regexp.MustCompile(`^\d{1,3}-\d{1,3}(\.\d{1,3}){0,6}:\d{1,3}\.\d{1,3}$`)
	driverRe       = regexp.MustCompile(`^[A-Za-z0-9_-]{1,40}$`)
)

// adapter takes the driver off one USB interface with a Wi-Fi radio that is given to SegAP, or puts the same one on again.
// Neither touches another device, also none with the same driver.
func (d *Device) adapter(params json.RawMessage) (any, error) {
	var in platform.RootAdapter
	if decode(params, &in) != nil || !usbInterfaceRe.MatchString(in.Interface) || !driverRe.MatchString(in.Driver) ||
		in.Do != "unbind" && in.Do != "bind" {
		return nil, errRequest
	}
	d.mu.Lock()
	off := map[string]string{}
	if data, err := d.sys.ReadFile(takenOff); err == nil {
		_ = json.Unmarshal(data, &off)
	}
	now := d.driverOf(in.Interface)
	err := func() error {
		if in.Do == "bind" {
			if off[in.Interface] != in.Driver || now != "" {
				return refuse(CodeForbidden, "SegAP hasn't taken the driver %s off %s.", in.Driver, in.Interface)
			}
			return nil
		}
		if now != in.Driver || !d.givenRadio(in.Interface) {
			return refuse(CodeForbidden, "%s isn't a Wi-Fi adapter with the driver %s that is given to SegAP.", in.Interface, in.Driver)
		}
		if e := d.count("unbind "+in.Interface, adapterMost, adapterWindow); e != nil {
			return e
		}
		off[in.Interface] = in.Driver
		data, _ := json.Marshal(off)
		return d.sys.WriteFile(takenOff, data) // before, so that it is known after a crash
	}()
	d.mu.Unlock()
	if err != nil {
		return nil, err
	}
	// Without the lock: a driver that talks to a device that doesn't answer can take minutes, and nothing can break it off.
	file, what := usbDrivers+"/"+in.Driver+"/"+in.Do, "the driver "+in.Driver+" is taken off "+in.Interface
	if in.Do == "bind" {
		what = "the driver " + in.Driver + " is put on " + in.Interface
	}
	return struct{}{}, d.done(what, d.sys.WriteFile(file, []byte(in.Interface)))
}

func (d *Device) driverOf(name string) string {
	l, err := d.sys.Readlink(usbDevices + "/" + name + "/driver")
	if err != nil {
		return ""
	}
	return l[strings.LastIndexByte(l, '/')+1:]
}

// givenRadio: the USB interface has a radio, and SegAP has been given it.
func (d *Device) givenRadio(name string) bool {
	held, err := host.HeldRadios(d.sys)
	if err != nil {
		return false
	}
	dir := usbDevices + "/" + name + "/ieee80211"
	phys, _ := d.sys.ListDir(dir)
	return slices.ContainsFunc(phys, func(p string) bool {
		mac := d.read(dir + "/" + p + "/macaddress")
		return mac != "" && slices.Contains(held, mac)
	})
}

// ---------------------------------------------------------------- what only root can read

// sockets is ss's table with the programs' names, which it tells only root.
func (d *Device) sockets(params json.RawMessage) (any, error) {
	var in platform.RootSockets
	if decode(params, &in) != nil {
		return nil, errRequest
	}
	argv := SocketArgs[in.Which]
	if argv == nil {
		return nil, errRequest
	}
	return d.sys.Query(argv...)
}

// SocketArgs are ss's command lines by platform.RootSockets.Which.
var SocketArgs = map[string][]string{
	"tcp":  {"ss", "-H", "-tanp"},
	"dhcp": {"ss", "-H", "-ulnp", "sport = :67"},
	"dns":  {"ss", "-H", "-ulnp", fmt.Sprintf("sport = :%d", compile.DnsPort)},
}

var runRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

// messages are hostapd's or dnsmasq's in one run, for the reason why it ended. The journal has every program's, with codes and
// commands that are none of segapd's business: so the unit counts as well, which journald knows from the process.
func (d *Device) messages(params json.RawMessage) (any, error) {
	var in platform.RootMessages
	if decode(params, &in) != nil || !runRe.MatchString(in.Run) || in.Lines < 1 || in.Lines > 200 {
		return nil, errRequest
	}
	argv := []string{"journalctl", "-o", "cat", "--no-pager", "-n", strconv.Itoa(in.Lines), "_SYSTEMD_INVOCATION_ID=" + in.Run}
	for _, unit := range []string{"ap-2g", "ap-5g", "dhcp", "dns"} {
		argv = append(argv, "_SYSTEMD_UNIT="+platform.RootUnits[unit]) // any of these
	}
	return d.sys.Query(argv...)
}

var (
	sshdLine   = regexp.MustCompile(`(?i)^\s*(port|listenaddress)[\s=]+([0-9A-Za-z.:\[\]%_-]+)\s*$`)
	matchLine  = regexp.MustCompile(`(?i)^\s*match\s`)
	sysctlLine = regexp.MustCompile(`^\s*-?net[./]ipv4[./](ip_forward|conf[./]all[./]forwarding)\s*=\s*\d+\s*$`)
	pidLine    = regexp.MustCompile(`^\s*\d{1,10}\s*$`)
	nameLine   = regexp.MustCompile(`^[a-z_]{1,32}$`)
)

// closed are the few lines SegAP needs of files that others than root can't read on this device, by the file's path: sshd's ports,
// which interfaces a file of systemd-networkd's is for, whether routing is switched on at boot, which tables iptables has. The
// rest, which can be secret, stays here.
func (d *Device) closed(params json.RawMessage) (any, error) {
	if len(params) != 0 {
		return nil, errRequest
	}
	out := map[string]string{}
	add := func(path string, text func(path, data string) string) {
		if !d.hidden(path) {
			return
		}
		if data, err := d.sys.ReadFile(path); err == nil && len(data) <= maxFile {
			out[path] = text(path, string(data))
		}
	}
	all := func(dir, suffix string, text func(path, data string) string) {
		names, _ := d.sys.ListDir(dir)
		for _, n := range names {
			if strings.HasSuffix(n, suffix) {
				add(dir+"/"+n, text)
			}
		}
	}
	sshd := lines(func(l string) string {
		if matchLine.MatchString(l) {
			return "Match all" // what follows doesn't count for everybody
		}
		if m := sshdLine.FindStringSubmatch(l); m != nil {
			return m[1] + " " + m[2]
		}
		return ""
	})
	add("/etc/ssh/sshd_config", sshd)
	all("/etc/ssh/sshd_config.d", ".conf", sshd)
	for _, dir := range facts.NetworkdDirs {
		all(dir+"network", ".network", facts.OnlyMatch)
		names, _ := d.sys.ListDir(dir + "network")
		for _, n := range names {
			if strings.HasSuffix(n, ".network.d") {
				all(dir+"network/"+n, ".conf", facts.OnlyMatch)
			}
		}
	}
	sysctl := matching(sysctlLine)
	for _, dir := range []string{"/etc/sysctl.d", "/run/sysctl.d", "/usr/local/lib/sysctl.d", "/usr/lib/sysctl.d"} {
		all(dir, ".conf", sysctl)
	}
	add("/etc/sysctl.conf", sysctl)
	add("/etc/ufw/sysctl.conf", sysctl)
	add("/proc/net/ip_tables_names", matching(nameLine))
	names, _ := d.sys.ListDir("/run")
	for _, n := range names {
		if strings.HasPrefix(n, "nm-dnsmasq-") && strings.HasSuffix(n, ".pid") {
			add("/run/"+n, matching(pidLine))
		}
	}
	return out, nil
}

// lines is the text that f makes of each line ("": nothing).
func lines(f func(line string) string) func(path, data string) string {
	return func(_, data string) string {
		var b strings.Builder
		for _, l := range strings.Split(data, "\n") {
			if l = f(strings.TrimRight(l, "\r")); l != "" {
				b.WriteString(l + "\n")
			}
		}
		return b.String()
	}
}

func matching(re *regexp.Regexp) func(path, data string) string {
	return lines(func(l string) string {
		if re.MatchString(l) {
			return l
		}
		return ""
	})
}

func hidden(path string) bool {
	fi, err := os.Stat(path)
	return err == nil && fi.Mode().IsRegular() && fi.Mode().Perm()&0o004 == 0
}

// openFolder makes a folder of the system's that isn't there, with the mode such a folder has: the helper's umask would close
// it, also to the program it is for.
func openFolder(path string) error {
	if _, err := os.Stat(path); err == nil {
		return nil
	}
	if i := strings.LastIndexByte(path, '/'); i > 0 {
		if err := openFolder(path[:i]); err != nil {
			return err
		}
	}
	if err := os.Mkdir(path, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	return os.Chmod(path, 0o755)
}

// ---------------------------------------------------------------- the USB port

// PortSet is the answer to platform.ActPortSet: the change that now waits to be kept, or null for one that needs no confirm.
type PortSet struct {
	Pending *usbport.PendingInfo `json:"pending"`
	Warning string               `json:"warning,omitempty"`
}

func (d *Device) portSet(params json.RawMessage) (any, error) {
	var in platform.RootPort
	if decode(params, &in) != nil || len(in.Config) == 0 || string(in.Config) == "null" {
		return nil, errRequest
	}
	p := d.port()
	c, err := usbport.Merge(usbport.Current(p.Sys), in.Config)
	if err != nil {
		return nil, err
	}
	var out PortSet
	// It checks every value of the settings (usbport.Config.Check).
	_, err = d.change("USB port: new settings, role "+role(c.Role), func() error {
		pd, err := p.Set(c, usbport.ByUser)
		if err == nil {
			out = PortSet{Pending: p.Info(pd), Warning: p.Warning}
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func role(r string) string {
	if r == usbport.Off || r == usbport.Lan || r == usbport.Wan {
		return r
	}
	return "unknown"
}

// ---------------------------------------------------------------- upgrades

// upgrade begins one to a newer release of SegAP's own. Everything else is done here: the download, the checks, and the unit that
// installs it, in folders that segapd can't write in.
func (d *Device) upgrade(params json.RawMessage) (any, error) {
	var in platform.RootUpgrade
	if decode(params, &in) != nil || !remoteup.VersionRE.MatchString(in.Version) {
		return nil, errRequest
	}
	if _, _, err := debup.Extra(d.version, "upgrade_release", params); err != nil {
		return nil, d.done("upgrade to SegAP "+in.Version, err)
	}
	f, err := remoteup.Start(d.sys, d.release(), in.Version, "")
	if err = d.done("upgrade from SegAP "+d.version+" to "+in.Version, err); err != nil {
		return nil, err
	}
	return f, nil
}

func (d *Device) upgrading(params json.RawMessage) (any, error) {
	if len(params) != 0 {
		return nil, errRequest
	}
	return remoteup.Status(d.sys, d.release()), nil
}
