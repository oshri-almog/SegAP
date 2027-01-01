package backend

import (
	"encoding/json"
	"fmt"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/compile"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// draft is a plan with the facts it was made from.
type draft struct {
	plan   *render.Plan
	sha    string // the config's
	o      compile.Options
	boards []string // the serials of the boards in enabled links
	ifs    string   // the device's interfaces and radios, to notice that they changed
	radios string
	probs  []config.Problem
	warn   []string
}

// Collect reads the device.
func (l *Linux) Collect(e *apply.Engine) (*render.SysInfo, error) {
	l.eng = e
	l.settle(e)
	// Something was cut off in the middle (a crash of segapd, a stop that failed): what the state file says isn't true.
	if _, err := e.Sys.ReadFile(e.Paths.DirtyFile); err == nil {
		e.SetApplied(nil)
	}
	si, err := facts.Collect(e.Sys)
	if err == nil {
		l.ifaces = si.Interfaces
	}
	return si, err
}

// settle takes the mark of an unfinished apply away. After can't: the engine writes down what runs only after it, and a
// segapd that ends between the two would leave the old plan's state.json as the truth.
func (l *Linux) settle(e *apply.Engine) {
	if l.done && e.Sys.Remove(e.Paths.DirtyFile) == nil {
		l.done = false
	}
}

// AdaptSysInfo and Compile see one plan's options, made once.
func (l *Linux) AdaptSysInfo(c *config.Config, si *render.SysInfo) {
	if l.eng != nil {
		l.settle(l.eng)
	}
	l.draft = l.newDraft(c, si)
	compile.Adapt(c, si, l.draft.o)
}

// Compile completes the plan. One with a problem has no Os, and is never applied (Before).
func (l *Linux) Compile(c *config.Config, si *render.SysInfo, p *render.Plan) {
	d := l.draft
	compile.Compile(c, si, p, d.o)
	p.Problems = append(p.Problems, d.probs...)
	p.Warnings = append(p.Warnings, d.warn...)
	if len(p.Problems) > 0 {
		p.Os = nil
	}
	d.plan = p
}

func (l *Linux) newDraft(c *config.Config, si *render.SysInfo) *draft {
	d := &draft{sha: c.SHA(), ifs: ifacesKey(si.Interfaces)}
	problem := func(path, format string, a ...any) {
		d.probs = append(d.probs, config.Problem{Path: path, Message: fmt.Sprintf(format, a...)})
	}
	st, err := platform.Planned(l.Sys, si.Platform)
	if err != nil {
		problem("platform", "The country and radio settings can't be read (%v): choose them again", err)
	}
	cc := st.Country
	if !countryRe.MatchString(cc) {
		cc = "" // compile says what is wrong with it
	}
	radios, err := l.radios(cc)
	if err != nil {
		problem("platform.country", "The Wi-Fi radios can't be read: %v", err)
	}
	d.radios = radiosKey(radios)
	own, err := host.ForwardsOnlyForSegAP(l.Sys)
	if err != nil {
		problem("", "The %s's network settings can't be read: %v", config.DeviceWord, err)
	}
	d.o = compile.Options{Platform: st, Radios: radios, GuiPort: l.GuiPort, SshPorts: l.sshPorts(), CloseForward: own,
		UsbLan: usbport.LanZone(l.Sys), NoNodes: platform.Unprivileged(l.Sys)}
	d.o.Idle = cc == "" && l.mayIdle()
	if r := l.run; r != nil && r.sha == d.sha && reflect.DeepEqual(r.o.Platform, st) {
		d.o.Radios = asTheyRun(radios, r.o.Radios)
	}
	if p := l.current(); p != nil && p.Os != nil {
		d.o.Auto, d.o.Running = map[string]int{}, map[string]string{}
		for _, r := range p.Os.Radios {
			d.o.Auto[r.Band], d.o.Running[r.Band] = r.Channel, r.MAC
		}
	}
	l.linkedBoards(c, si, d, problem)
	return d
}

// mayIdle: a device without a Wi-Fi country has run for its USB port alone, and nobody has stopped SegAP since. Then it
// goes on without anything to serve, so that the port has internet at once when it is in the role LAN again, and so that a
// first setup of the Wi-Fi can be undone. Where Wi-Fi runs, a missing country is a mistake.
func (l *Linux) mayIdle() bool {
	return (l.run == nil || l.run.o.Platform.Country == "" || l.putBack) && !system.Exists(l.Sys, Paths().StoppedMarker)
}

// current is the plan the access points run with (nil: none is known).
func (l *Linux) current() *render.Plan {
	if l.eng != nil && l.eng.Applied() != nil {
		return l.eng.Applied()
	}
	if l.run != nil { // an apply failed half way; they are still what is on the air
		return l.run.plan
	}
	return nil
}

// linkedBoards notes the boards of the enabled links. One that is the device's own connection is lost to it.
func (l *Linux) linkedBoards(c *config.Config, si *render.SysInfo, d *draft, problem func(string, string, ...any)) {
	names := map[string]string{} // serial -> link
	for _, u := range c.UsbLinks {
		if s := config.NormalizeSerial(u.Serial); u.Enabled && s != "" {
			names[s] = u.Label()
			d.boards = append(d.boards, s)
		}
	}
	slices.Sort(d.boards)
	d.boards = slices.Compact(d.boards)
	if len(d.boards) == 0 {
		return
	}
	scan := usb.ScanUSB(l.Sys)
	linked := map[string]string{} // interface -> serial
	for _, s := range d.boards {
		if b := scan.Board(s); b != nil && b.Iface != "" {
			linked[b.Iface] = s
		}
	}
	other := false
	for _, i := range si.Interfaces {
		other = other || i.Default && i.Up && linked[i.Device] == ""
	}
	for _, i := range si.Interfaces {
		s := linked[i.Device]
		if s == "" || !i.Default || !i.Up || l.run != nil && slices.Contains(l.run.boards, s) {
			continue
		}
		if !other {
			problem("usbLinks", "%s: this board is the %s's only way to the internet, so SegAP can't use it. Connect the %s another way first",
				names[s], config.DeviceWord, config.DeviceWord)
			continue
		}
		d.warn = append(d.warn, fmt.Sprintf("%s: the %s no longer uses this board as its own connection", names[s], config.DeviceWord))
	}
}

var countryRe = regexp.MustCompile(`^[A-Z]{2}$`)

// sshPorts are the ports of sshd's settings, and always 22. (Not the ones it listens on now: it may be starting.)
func (l *Linux) sshPorts() []int {
	ports := []int{22}
	files := []string{"/etc/ssh/sshd_config"}
	names, _ := l.Sys.ListDir("/etc/ssh/sshd_config.d")
	for _, n := range names {
		if strings.HasSuffix(n, ".conf") {
			files = append(files, "/etc/ssh/sshd_config.d/"+n)
		}
	}
	add := func(v string) {
		if p, err := strconv.Atoi(v); err == nil && p > 0 && p < 65536 && !slices.Contains(ports, p) {
			ports = append(ports, p)
		}
	}
	for _, f := range files {
		data, _ := l.Sys.ReadFile(f)
		for _, line := range strings.Split(string(data), "\n") {
			w := strings.Fields(strings.Replace(line, "=", " ", 1))
			if len(w) < 2 {
				continue
			}
			switch strings.ToLower(w[0]) {
			case "port":
				add(w[1])
			case "listenaddress": // 192.0.2.1:2222, [::]:2222
				if i := strings.LastIndexByte(w[1], ':'); i > 0 && (strings.Count(w[1], ":") == 1 || w[1][i-1] == ']') {
					add(w[1][i+1:])
				}
			}
		}
	}
	slices.Sort(ports)
	return ports
}

// ---------------------------------------------------------------- radios

// radiosRead is the last answer of facts: a change is noticed, planned and applied within a moment, and reading the
// radios takes half a second on a Zero 2 W.
type radiosRead struct {
	at   time.Time
	cc   string
	list []platform.Radio
}

const (
	radiosFresh = 4 * time.Second
	// goneAfter: a radio of the running plan that is missing for less stays in the plan. Its driver may be loading, and
	// package wifi goes on by itself when it is back.
	goneAfter = 40 * time.Second
)

func (l *Linux) radios(cc string) ([]platform.Radio, error) {
	now := l.Now()
	if l.read.at.IsZero() || l.read.cc != cc || now.Sub(l.read.at) >= radiosFresh || now.Before(l.read.at) {
		list, err := facts.RadiosIn(l.Sys, cc)
		if err != nil {
			l.read = radiosRead{}
			return nil, err
		}
		l.read = radiosRead{at: now, cc: cc, list: list}
	}
	list := slices.Clone(l.read.list)
	if l.run == nil || l.run.plan.Os == nil {
		return list, nil
	}
	for _, r := range l.run.plan.Os.Radios {
		i := slices.IndexFunc(list, func(x platform.Radio) bool { return x.PermMAC == r.MAC })
		if r.MAC == "" || i >= 0 && list[i].Netdev != "" {
			delete(l.gone, r.MAC)
			continue
		}
		delete(l.held, r.MAC) // plugged in again it is a new one for NetworkManager
		since, known := l.gone[r.MAC]
		if !known {
			since, l.gone[r.MAC] = now, now
		}
		old := slices.IndexFunc(l.run.o.Radios, func(x platform.Radio) bool { return x.PermMAC == r.MAC })
		if old < 0 || now.Sub(since) >= goneAfter && !l.APs.State(r.Ifname).Loading {
			continue
		}
		if i >= 0 {
			list = slices.Delete(list, i, i+1)
		}
		list = append(list, l.run.o.Radios[old])
	}
	return list, nil
}

// asTheyRun are the radios with the channels and widths their access points were planned with, where these are all still
// there. More of them (the device's own connection ended, and with it its access point's limits) are no reason to restart
// an access point.
func asTheyRun(now, then []platform.Radio) []platform.Radio {
	within := func(a, b map[string][]int) bool {
		for band, list := range a {
			for _, v := range list {
				if !slices.Contains(b[band], v) {
					return false
				}
			}
		}
		return true
	}
	out := slices.Clone(now)
	for i, r := range out {
		for _, old := range then {
			if r.PermMAC != "" && r.PermMAC == old.PermMAC && within(old.Bands, r.Bands) && within(old.Widths, r.Widths) {
				out[i].Bands, out[i].Widths = old.Bands, old.Widths
			}
		}
	}
	return out
}

// radiosKey is what a plan depends on.
func radiosKey(list []platform.Radio) string {
	var b strings.Builder
	for _, r := range list {
		fmt.Fprintf(&b, "%s %s %s %v %v %v %v %v\n", r.PermMAC, r.Netdev, r.Bus, r.Ap, r.ApVlan, r.Bands, r.Widths, r.InUse != "")
	}
	return b.String()
}

func ifacesKey(list []render.Iface) string {
	data, _ := json.Marshal(list)
	return string(data)
}

// ---------------------------------------------------------------- a changing world

// toldOf is a change that was reported. The controller plans again at once; if that plan is refused, it is reported
// again after a while.
type toldOf struct {
	key  string
	at   time.Time
	wait time.Duration
}

const (
	tellAgain    = 30 * time.Second
	tellAgainMax = 10 * time.Minute
)

// changed reports whether a plan has to be made because what is not as it was in the running one.
func (l *Linux) changed(what, now, planned string) bool {
	if now == planned {
		delete(l.told, what)
		return false
	}
	t := l.told[what]
	if t.key != now {
		t = toldOf{key: now}
	} else if l.Now().Sub(t.at) < t.wait {
		return false
	}
	t.at, t.wait = l.Now(), min(max(2*t.wait, tellAgain), tellAgainMax)
	l.told[what] = t
	return true
}

// ifacesFresh: without a change in the kernel's own tables the interfaces are read again after so long.
const ifacesFresh = 10 * time.Second

// RefreshUplinks follows every interface, not only those that networks are pinned to.
func (l *Linux) RefreshUplinks(si *render.SysInfo, _ []string) bool {
	key := ""
	for _, f := range []string{"/proc/net/route", "/proc/net/fib_trie"} {
		data, err := l.Sys.ReadFile(f)
		if err != nil {
			key = ""
			break
		}
		key += string(data)
	}
	// Carriers aren't in there: NetworkManager leaves the routes for some seconds after a cable went out. If it was out only
	// for a moment, the tables are then as at the look that found no cable.
	if key != "" {
		seen := map[string]bool{}
		for _, line := range strings.Split(key, "\n") {
			if f := strings.Fields(line); len(f) > 7 && f[0] != "Iface" && !ownDev(f[0]) && !seen[f[0]] { // a line of /proc/net/route
				seen[f[0]] = true
				v, _ := l.Sys.ReadFile("/sys/class/net/" + f[0] + "/carrier")
				key += f[0] + " " + strings.TrimSpace(string(v)) + "\n"
			}
		}
	}
	if key == "" || key != l.ifs || l.Now().Sub(l.ifsAt) >= ifacesFresh {
		list, err := facts.Interfaces(l.Sys)
		if err != nil {
			return false
		}
		l.ifs, l.ifsAt, l.ifaces = key, l.Now(), list
	}
	now := ifacesKey(l.ifaces)
	if l.run == nil {
		old := ifacesKey(si.Interfaces)
		si.Interfaces = slices.Clone(l.ifaces)
		return now != old
	}
	si.Interfaces = slices.Clone(l.ifaces)
	return l.changed("uplinks", now, l.run.ifs)
}

// RefreshRadios notices an adapter that came, went for good, or has other channels.
func (l *Linux) RefreshRadios(si *render.SysInfo) bool {
	cc := ""
	if l.run != nil {
		cc = l.run.o.Platform.Country
	}
	list, err := l.radios(cc)
	if err != nil {
		return false
	}
	radios := facts.RenderRadios(list)
	same := reflect.DeepEqual(radios, si.Radios)
	si.Radios = radios
	if l.run == nil {
		return !same
	}
	return l.changed("radios", radiosKey(list), l.run.radios)
}

// ownDev: an interface SegAP makes for its access points or networks.
func ownDev(n string) bool { return strings.HasPrefix(n, "br-sg") || strings.HasPrefix(n, "segap-") }

func exists(s system.System, dev string) bool { return system.Exists(s, "/sys/class/net/"+dev) }
