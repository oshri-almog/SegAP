package host

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const (
	forwardPath = "/proc/sys/net/ipv4/ip_forward"
	confDir     = "/proc/sys/net/ipv4/conf"
)

// Saved are the device's own settings from before SegAP's first change (platform.HostFile). The file is the truth: it
// exists from the first Snapshot until a Restore that worked, also across a crash of segapd. It is in /run, so a reboot
// takes it away together with the settings it is about.
type Saved struct {
	// Forward is ip_forward ("0" or "1"). Writing it also sets the next two and every interface's forwarding (kernel:
	// inet_forward_change), so they are kept with it.
	Forward   string  `json:"ipForward"`
	Redirects string  `json:"acceptRedirects,omitempty"`   // conf.all.accept_redirects
	Default   string  `json:"defaultForwarding,omitempty"` // conf.default.forwarding
	Ifaces    []Iface `json:"ifaces,omitempty"`
}

// Iface are one interface's settings. RpFilter and PowerSave are there only once SegAP changed them.
type Iface struct {
	Index      int    `json:"index"`
	Name       string `json:"name"`
	Forwarding string `json:"forwarding,omitempty"`
	RpFilter   string `json:"rpFilter,omitempty"`
	PowerSave  string `json:"powerSave,omitempty"`
}

// Load reads the saved settings; nil when there are none.
func Load(s system.System) (*Saved, error) {
	data, err := s.ReadFile(platform.HostFile)
	if system.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var h Saved
	if err := json.Unmarshal(data, &h); err != nil || h.Forward == "" {
		// Reading the settings again would take SegAP's own for the device's.
		return nil, fmt.Errorf("%s is damaged: restart the device, then its own network settings are back", platform.HostFile)
	}
	return &h, nil
}

func (h *Saved) save(s system.System) error {
	data, err := json.Marshal(h)
	if err != nil {
		return err
	}
	return setFile(s, platform.HostFile, string(data))
}

// Snapshot reads them once: later calls return the first ones. It must run before SegAP switches ip_forward on.
func Snapshot(s system.System) (*Saved, error) {
	if h, err := Load(s); h != nil || err != nil {
		return h, err
	}
	h := &Saved{}
	var err error
	if h.Forward, err = readTrim(s, forwardPath); err != nil {
		return nil, err
	}
	if h.Redirects, err = readTrim(s, confDir+"/all/accept_redirects"); err != nil {
		return nil, err
	}
	if h.Default, err = readTrim(s, confDir+"/default/forwarding"); err != nil {
		return nil, err
	}
	devs, err := interfaces(s)
	if err != nil {
		return nil, err
	}
	for _, i := range sortedKeys(devs) {
		v, err := readTrim(s, confDir+"/"+devs[i]+"/forwarding")
		if system.IsNotExist(err) {
			continue // it went away
		}
		if err != nil {
			return nil, err
		}
		h.Ifaces = append(h.Ifaces, Iface{Index: i, Name: devs[i], Forwarding: v})
	}
	return h, h.save(s)
}

func sortedKeys(m map[int]string) []int {
	var out []int
	for k := range m {
		out = append(out, k)
	}
	sort.Ints(out)
	return out
}

// Restore puts them back and ends the snapshot. It can be called again, after a failure, a crash or a stop that did
// it already (then it does nothing). A setting somebody else changed in the meantime stays theirs.
func (h *Saved) Restore(s system.System) error {
	saved, err := Load(s)
	if err != nil {
		if h == nil {
			return err
		}
		saved = h
	}
	if saved == nil {
		return nil
	}
	devs, err := interfaces(s)
	if err != nil {
		return err
	}
	var errs []string
	fail := func(err error) {
		if err != nil {
			errs = append(errs, err.Error())
		}
	}
	if saved.Forward == "0" {
		who, err := forwardingNeeded(s)
		fail(err)
		if err == nil && who == "" {
			fail(saved.restoreForwarding(s, devs))
		}
	}
	for _, i := range saved.Ifaces {
		dev, ok := devs[i.Index]
		if !ok {
			continue // gone, and its settings with it
		}
		if i.RpFilter != "" {
			path := confDir + "/" + dev + "/rp_filter"
			v, err := readTrim(s, path)
			if err == nil && v == looseRp {
				err = put(s, path, i.RpFilter)
			}
			if !system.IsNotExist(err) {
				fail(err)
			}
		}
		if i.PowerSave == "on" {
			v, err := powerSave(s, dev)
			if err == nil && v == "off" {
				err = setPowerSave(s, dev, "on")
			}
			fail(err)
		}
	}
	if len(errs) > 0 {
		return joined(errs)
	}
	return s.Remove(platform.HostFile)
}

// restoreForwarding switches ip_forward off and gives every interface its own setting back. The order matters: writing
// ip_forward sets all the others.
func (h *Saved) restoreForwarding(s system.System, devs map[int]string) error {
	if err := put(s, forwardPath, "0"); err != nil {
		return err
	}
	var errs []string
	set := func(path, v string) {
		if v == "" {
			return
		}
		if err := put(s, path, v); err != nil {
			errs = append(errs, err.Error())
		}
	}
	set(confDir+"/all/accept_redirects", h.Redirects)
	set(confDir+"/default/forwarding", h.Default)
	own := map[int]string{}
	for _, i := range h.Ifaces {
		own[i.Index] = i.Forwarding
	}
	for _, i := range sortedKeys(devs) {
		v, had := own[i]
		if !had {
			v = h.Default // what a new interface would have got without SegAP
		}
		set(confDir+"/"+devs[i]+"/forwarding", v)
	}
	return joined(errs)
}

// put writes a setting that differs; one whose interface is gone is no error.
func put(s system.System, path, v string) error {
	cur, err := readTrim(s, path)
	if system.IsNotExist(err) || (err == nil && cur == v) {
		return nil
	}
	if err := s.WriteFile(path, []byte(v)); err != nil && !system.IsNotExist(err) {
		return err
	}
	return nil
}

// ---------------------------------------------------------------- who else needs forwarding

// vmBridge are the bridges of programs that forward for their containers and virtual machines.
var vmBridge = regexp.MustCompile(`^(docker|virbr|podman|cni|lxcbr|lxdbr|incusbr)|^br-[0-9a-f]{12}$`)

// forwardingNeeded names what else on the device forwards packets now ("": nothing). Such a program may have been
// started after SegAP and found ip_forward on already.
func forwardingNeeded(s system.System) (string, error) {
	devs, err := interfaces(s)
	if err != nil {
		return "", err
	}
	tailscale := false
	for _, i := range sortedKeys(devs) {
		if vmBridge.MatchString(devs[i]) {
			return devs[i], nil
		}
		tailscale = tailscale || devs[i] == "tailscale0"
	}
	if asked, err := sysctlForwarding(s); err != nil || asked {
		return "the system's sysctl files", err
	}
	// NetworkManager runs a dnsmasq for each connection it shares.
	run, err := s.ListDir("/run")
	if err != nil {
		return "", err
	}
	for _, f := range run {
		if pid, ok := strings.CutPrefix(f, "nm-dnsmasq-"); ok && strings.HasSuffix(pid, ".pid") {
			v, err := readTrim(s, "/run/"+f)
			if err == nil && v != "" {
				if _, err = s.ReadFile("/proc/" + v + "/comm"); err == nil {
					return "NetworkManager's shared connection", nil
				}
			}
			if err != nil && !system.IsNotExist(err) {
				return "", err
			}
		}
	}
	if tailscale {
		var prefs struct {
			AdvertiseRoutes []string // an exit node advertises 0.0.0.0/0
		}
		// Not readable: it may be a subnet router, so forwarding stays.
		if err := queryJSON(s, &prefs, "tailscale", "debug", "prefs"); err != nil || len(prefs.AdvertiseRoutes) > 0 {
			return "Tailscale", nil
		}
	}
	return "", nil
}

// sysctlForwarding: the system's own files switch ip_forward on at boot. Read as systemd-sysctl does: of files with one
// name the first folder's counts, then in the order of the names the last value; ufw's own file comes after them.
func sysctlForwarding(s system.System) (bool, error) {
	files := map[string]string{}
	var names []string
	for _, dir := range []string{"/etc/sysctl.d", "/run/sysctl.d", "/usr/local/lib/sysctl.d", "/usr/lib/sysctl.d"} {
		list, err := s.ListDir(dir)
		if err != nil {
			return false, err
		}
		for _, f := range list {
			if strings.HasSuffix(f, ".conf") && files[f] == "" {
				files[f] = dir + "/" + f
				names = append(names, f)
			}
		}
	}
	sort.Strings(names)
	var paths []string
	for _, n := range names {
		paths = append(paths, files[n])
	}
	on := false
	for _, p := range append(paths, "/etc/sysctl.conf", "/etc/ufw/sysctl.conf") {
		data, err := s.ReadFile(p)
		if system.IsNotExist(err) {
			continue // also a link to nowhere
		}
		if err != nil {
			return false, err
		}
		for _, line := range strings.Split(string(data), "\n") {
			k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
			if !ok || strings.HasPrefix(k, "#") || strings.HasPrefix(k, ";") {
				continue
			}
			k = strings.ReplaceAll(strings.TrimPrefix(strings.TrimSpace(k), "-"), "/", ".")
			if k == "net.ipv4.ip_forward" || k == "net.ipv4.conf.all.forwarding" {
				on = strings.TrimSpace(v) != "0"
			}
		}
	}
	return on, nil
}

// ForwardsOnlyForSegAP: without SegAP this device doesn't forward, so SegAP's firewall has to drop what it forwards
// between other interfaces (PI-DESIGN.md §7.2). It changes nothing; before the first Snapshot it answers from
// ip_forward as it is.
func ForwardsOnlyForSegAP(s system.System) (bool, error) {
	h, err := Load(s)
	if err != nil {
		return false, err
	}
	v := ""
	if h != nil {
		v = h.Forward
	} else if v, err = readTrim(s, forwardPath); err != nil {
		return false, err
	}
	if v != "0" {
		return false, nil
	}
	asked, err := sysctlForwarding(s)
	return !asked, err
}

// ---------------------------------------------------------------- single interfaces

const looseRp = "2"

// LooseUplinks sets the reverse-path filter of devs from strict to loose: the replies for a network pinned to an uplink
// arrive there while the device's default route may point elsewhere. An uplink without strict filtering is left alone.
func LooseUplinks(s system.System, devs []string) error {
	all, err := readTrim(s, confDir+"/all/rp_filter")
	if err != nil {
		return err
	}
	var u undo
	for _, dev := range devs {
		path := confDir + "/" + dev + "/rp_filter"
		cur, err := readTrim(s, path)
		if system.IsNotExist(err) {
			continue
		}
		if err != nil {
			return u.run(err)
		}
		if cur == looseRp || all == looseRp || (cur == "0" && all == "0") {
			continue // the higher of the two counts
		}
		err = change(s, dev, func(i *Iface) {
			if i.RpFilter == "" {
				i.RpFilter = cur
			}
		}, &u, func() error { return put(s, path, looseRp) }, func() error { return put(s, path, cur) })
		if err != nil {
			return u.run(err)
		}
	}
	return nil
}

// PowerSaveOff switches Wi-Fi power saving off on dev: a radio that sleeps loses frames of the access point beside it.
func PowerSaveOff(s system.System, dev string) error {
	if v, err := powerSave(s, dev); err != nil || v != "on" {
		return err
	}
	var u undo
	err := change(s, dev, func(i *Iface) { i.PowerSave = "on" }, &u,
		func() error { return setPowerSave(s, dev, "off") }, func() error { return setPowerSave(s, dev, "on") })
	if err != nil {
		return u.run(err)
	}
	return nil
}

// powerSave is "on", "off" or "" (not a Wi-Fi interface, or the driver doesn't say).
func powerSave(s system.System, dev string) (string, error) {
	out, err := s.Query("iw", "dev", dev, "get", "power_save")
	if err != nil {
		if strings.Contains(err.Error(), "command failed:") {
			return "", nil // the kernel's own answer
		}
		return "", err
	}
	_, v, _ := strings.Cut(out, "Power save:")
	return strings.TrimSpace(v), nil
}

func setPowerSave(s system.System, dev, v string) error {
	return s.Exec("iw", "dev", dev, "set", "power_save", v)
}

// change records an interface's own setting in the snapshot, then runs do. Both ways back go to u.
func change(s system.System, dev string, note func(*Iface), u *undo, do, back func() error) error {
	devs, err := interfaces(s)
	if err != nil {
		return err
	}
	index := 0
	for i, n := range devs {
		if n == dev {
			index = i
		}
	}
	if index == 0 {
		return fmt.Errorf("%s is gone", dev)
	}
	old, _ := s.ReadFile(platform.HostFile) // Snapshot says what is wrong with it
	h, err := Snapshot(s)
	if err != nil {
		return err
	}
	u.add(func() error { return putFile(s, platform.HostFile, string(old)) })
	h.entry(devs, index, note)
	if err := h.save(s); err != nil {
		return err
	}
	u.add(back)
	return do()
}

// entry is h's record of an interface, made if there is none; records of interfaces that are gone go.
func (h *Saved) entry(devs map[int]string, index int, note func(*Iface)) {
	var keep []Iface
	found := false
	for _, i := range h.Ifaces {
		if _, there := devs[i.Index]; !there {
			continue
		}
		if i.Index == index {
			found = true
			note(&i)
		}
		keep = append(keep, i)
	}
	if !found {
		// It appeared while SegAP runs: its forwarding came from the default.
		i := Iface{Index: index, Name: devs[index], Forwarding: h.Default}
		note(&i)
		keep = append(keep, i)
	}
	h.Ifaces = keep
}
