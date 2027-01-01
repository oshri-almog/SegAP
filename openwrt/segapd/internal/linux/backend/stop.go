package backend

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/compile"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Every step works from what the device holds, in any process, and leaves what it couldn't do to the next stop.

// StopWifi takes the access points down.
func (l *Linux) StopWifi(e *apply.Engine) error {
	l.eng, l.done = e, false
	// The engine removes it when everything worked. Else the next start looks at the device itself (Collect).
	errs := []error{e.Sys.WriteFile(e.Paths.DirtyFile, []byte("1\n"))}
	errs = append(errs, l.endWatch(), l.APs.StopAll())
	for band := range bandName {
		errs = append(errs, l.dropFiles(band, nil)) // passwords among them
	}
	return errors.Join(errs...)
}

// StopDHCP ends both dnsmasq.
func (l *Linux) StopDHCP(*apply.Engine) error {
	var errs []error
	for _, d := range servers {
		errs = append(errs, l.stopServer(d))
	}
	return errors.Join(errs...)
}

// onAir are the access points that are still there.
func (l *Linux) onAir() []string {
	names, _ := l.Sys.ListDir("/sys/class/net")
	var out []string
	for _, n := range names {
		if strings.HasPrefix(n, "segap-") && !strings.Contains(n, "-v") {
			out = append(out, n)
		}
	}
	return out
}

// StopFirewall removes SegAP's chains from other firewalls and table sgfw. An access point that couldn't be stopped keeps
// the table: without it, its devices would reach everything.
func (l *Linux) StopFirewall(*apply.Engine) error {
	err := host.CoexistOff(l.Sys)
	if left := l.onAir(); len(left) > 0 {
		return errors.Join(err, fmt.Errorf("%s is still there, so its firewall stays", strings.Join(left, " and ")))
	}
	// Routing goes off first: the table keeps it closed between the device's other networks.
	if serr := l.restoreSettings(); serr != nil {
		if v, _ := l.Sys.ReadFile("/proc/sys/net/ipv4/ip_forward"); strings.TrimSpace(string(v)) != "0" {
			return errors.Join(err, serr)
		}
	}
	derr := l.Sys.ExecInput(compile.FwDelete, "nft", "-f", "-")
	if derr == nil {
		derr = l.Sys.Remove(sgfwFile)
	}
	return errors.Join(err, derr)
}

// restoreSettings puts the device's own network settings back; done once, it does nothing.
func (l *Linux) restoreSettings() error {
	saved, err := host.Load(l.Sys)
	if err == nil {
		err = saved.Restore(l.Sys)
	}
	if err != nil {
		return fmt.Errorf("the %s's own network settings: %w", config.DeviceWord, err)
	}
	return nil
}

// policyRouting removes SegAP's ip rules and tables that are still there. The engine has done it, but takes an "ip" that
// doesn't answer for "there are none" (as a router always did).
func (l *Linux) policyRouting(e *apply.Engine) error {
	out, err := l.Sys.Query("ip", "-4", "rule", "show")
	if err != nil {
		return err
	}
	var errs []error
	for _, r := range system.ParseIPRules(out) {
		x := render.Rule{Pref: r.Pref, To: r.To, Iif: r.Iif, Table: r.Table, Suppress: r.Suppress}
		local := r.Pref >= render.LocalPrefFirst && r.Pref <= render.LocalPrefLast && r.Iif == "" && r.To != "" && r.Table == "main"
		if local || strings.HasPrefix(r.Iif, "br-sg") || render.OwnMainRule(r.Pref, r.Iif) {
			errs = append(errs, e.Run([]string{"No such file"}, append([]string{"ip", "rule", "del"}, x.Args()...)...))
		}
	}
	if out, err = l.Sys.Query("ip", "-4", "route", "show", "table", "all"); err != nil {
		return errors.Join(append(errs, err)...)
	}
	for t := render.TableFirst; t <= render.TableLast; t++ {
		if name := strconv.Itoa(t); slices.Contains(strings.Fields(out), name) {
			errs = append(errs, l.Sys.Exec("ip", "route", "flush", "table", name))
		}
	}
	return errors.Join(errs...)
}

// StopLast puts the device's own settings back.
func (l *Linux) StopLast(e *apply.Engine) error {
	errs := []error{l.policyRouting(e)}
	if left := l.onAir(); len(left) > 0 {
		errs = append(errs, fmt.Errorf("the Wi-Fi radio of %s isn't given back: it is still in use", strings.Join(left, " and ")))
	} else {
		// No access point is there any more, so nothing has to be looked after meanwhile.
		errs = append(errs, host.ReleaseHeld(l.Sys), host.SystemdOff(l.Sys))
	}
	errs = append(errs, l.restoreSettings()) // again: what failed before, or wasn't tried
	putBack := l.putBack
	var err error
	if putBack {
		err = l.oldCountry()
	}
	if err == nil {
		err = l.Sys.Remove(countryFile)
	}
	errs = append(errs, err)
	l.Guard.Close()
	l.forget()
	l.putBack = putBack && err != nil // the next stop tries it again
	return errors.Join(errs...)
}

// oldCountry puts back the Wi-Fi country that a change replaced which is being undone. (An ordinary stop leaves it: it is
// the device's own setting.)
func (l *Linux) oldCountry() error {
	old, err := l.Sys.ReadFile(countryFile)
	if system.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	return host.RestoreCountry(l.Sys, strings.TrimSpace(string(old)))
}

// boardIfaces are the interfaces of the boards SegAP holds.
func (l *Linux) boardIfaces() []string {
	if len(l.boards) == 0 {
		return nil
	}
	scan := usb.ScanUSB(l.Sys)
	var out []string
	for _, s := range l.boards {
		if b := scan.Board(s); b != nil && b.Iface != "" {
			out = append(out, b.Iface)
		}
	}
	return out
}
