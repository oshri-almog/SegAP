package backend

import (
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// What runs while nothing happens, with two access points of networks whose devices are kept apart. A program costs
// about 10 to 20 ms on a Zero 2 W (an estimate; PI-DESIGN.md §17 has what was measured), reading files next to nothing.
//
//	every second   no program: files in /run, /sys and /proc
//	every 5 s      nft -j list table netdev sgap, once for each access point (package wifi)
//	every 10 s     ip addr, ip route (RefreshUplinks); nft list tables (the engine); ip rule (here), and ip route again
//	               when a network is pinned to an uplink
//	every 30 s     ip neigh; iw phy, iw dev, iw reg and 2 nmcli (RefreshRadios)
//	every 60 s     iw reg; systemctl, iw dev, ss, nft -j list ruleset and iptables (Coexist: other firewalls)
//
// That is one program a second. "nft monitor" sleeps beside it until the rules change, whoever does it: that ruleset is
// looked at within a second, and other firewalls within 10. Without it (it doesn't start) the tables are looked at every 2
// seconds and other firewalls every 10. While the guard watches (a minute or two after a change) 3 "ip" run every 2 seconds,
// and a ping and "ip route get" every 5 for each gateway.
//
// Everything that can take long asks with commands, each of which is a sign of life for the watchdog.

// watch is what the periodic work remembers.
type watch struct {
	neigh   neighbours
	servers map[string]*pauses // by unit

	nftAt     time.Time // the last try to start the monitor
	nftPid    int
	coexist   time.Time // the last look at other firewalls
	changed   bool      // the rules changed since
	blocked   string    // why the tables can't be loaded: no access point runs
	blockedAt time.Time

	replan  string // a plan has to be made at once, and why
	broken  pauses // an update that failed half way
	rebuilt pauses // networks that somebody took away were made again
	alone   time.Time
	rfkills time.Time
	phys    bool   // radios is known
	radios  string // the radios in /sys
}

const (
	nftChanged = platform.RunDir + "/nft-changed"
	nftPidFile = platform.RunDir + "/nft-watch.pid"
	// It outlives a crash of segapd, whose successor finds it by the pid file.
	nftScript = "echo $$ > " + nftPidFile + "; exec 2>/dev/null; nft monitor | while read -r x; do echo > " + nftChanged + "; done"
)

// Ensure repairs what others changed, and says what the guard thinks.
func (l *Linux) Ensure(e *apply.Engine, tick int) apply.Verdict {
	l.eng = e
	l.vigil.looked.Store(int64(time.Since(began)))
	l.settle(e)
	v := apply.Verdict{}
	if tick > 0 {
		v = l.look(e, tick)
	}
	ok, reason := l.Guard.Check()
	if !ok {
		l.putBack = true // a new country may be the reason
		v = apply.Verdict{Do: "rollback", Reason: reason}
	}
	if left := l.Guard.Left(); left > 0 {
		v.Guarded, v.Left = true, int((left+time.Second-1)/time.Second)
	}
	return v
}

func (l *Linux) look(e *apply.Engine, tick int) apply.Verdict {
	p, now := e.Applied(), l.Now()
	if p == nil {
		return l.halfDone(now)
	}
	if p.Os == nil {
		return apply.Verdict{}
	}
	if tick%5 == 0 && l.takenAway(p, now) {
		// The update looks at the device itself, takes the radios and boards again, and makes what is missing.
		e.SetApplied(nil)
		l.held, l.boarded, l.setFor = map[string]bool{}, false, ""
		return apply.Verdict{Do: "rerender", Reason: "SegAP's networks were removed by something else"}
	}
	l.watchNft(e, p, tick, now)
	if l.watch.blocked == "" {
		l.APs.Tick()
	}
	if tick%5 == 0 {
		l.lookAfterServers(p)
		l.lookAfterRadios(p, now)
	}
	if tick%10 == 0 {
		e.EnsureRules()
		l.keepRoutes(p)
		l.keepForwarding(p)
	}
	if every := l.coexistEvery(); now.Sub(l.watch.coexist) >= every || l.watch.changed && now.Sub(l.watch.coexist) >= 10*time.Second {
		l.watch.coexist, l.watch.changed = now, false
		if err := l.pass(p); err != nil {
			l.Logf("other firewalls: %v", err)
		}
	}
	if tick%30 == 0 && l.watch.neigh != nil {
		if err := l.setNeighbours(l.watch.neigh); err != nil {
			l.Logf("neighbour entries: %v", err)
		}
	}
	if tick%60 == 0 {
		l.noteCountry()
	}
	if l.later && l.connected() {
		l.later = false
		l.guardFirst(p)
	}
	if v := l.wayBack(p, now); v.Do != "" {
		return v
	}
	if tick%5 == 0 && l.changed("usb port", usbport.LanZone(l.Sys).String(), p.Os.UsbLan) {
		l.watch.replan = "the USB port changed" // its role, address or settings; looking reads files only
	}
	if why := l.watch.replan; why != "" {
		l.watch.replan = ""
		return apply.Verdict{Do: "rerender", Reason: why}
	}
	return apply.Verdict{}
}

// halfDone: an update failed in the middle, so it isn't known what is set up. It is done again, soon and then with pauses.
// Until then no access point runs without the firewall.
func (l *Linux) halfDone(now time.Time) apply.Verdict {
	if len(l.onAir()) > 0 && !l.tablesThere(nil) {
		l.Logf("SegAP's firewall isn't there: stopping the access points")
		l.allDown()
	}
	l.APs.Tick()
	if !l.watch.broken.due(now) {
		return apply.Verdict{}
	}
	return apply.Verdict{Do: "rerender", Reason: "the last update failed: trying again"}
}

// takenAway: a network's bridge is gone, by somebody's "ip link del" or a "segapd stop" that didn't find this segapd. When
// it happens again and again the pauses grow.
func (l *Linux) takenAway(p *render.Plan, now time.Time) bool {
	devs, err := l.Sys.ListDir("/sys/class/net")
	if err != nil {
		return false
	}
	w := &l.watch.rebuilt
	if !slices.ContainsFunc(p.Bridges, func(b render.Bridge) bool { return !slices.Contains(devs, b.Name) }) {
		if w.wait != 0 && w.settled(now) {
			*w = pauses{}
		}
		return false
	}
	return w.due(now)
}

// ---------------------------------------------------------------- the firewall's tables

// watchNft looks at the tables when somebody changed the rules, and loads them again if they are gone. Without them no
// access point runs.
func (l *Linux) watchNft(e *apply.Engine, p *render.Plan, tick int, now time.Time) {
	if p.Os.Fw == "" {
		return
	}
	watching := l.monitor(tick, now)
	look := !watching && tick%2 == 0
	if _, err := l.Sys.ReadFile(nftChanged); err == nil {
		_ = l.Sys.Remove(nftChanged) // first: what changes from here on is seen next time
		look, l.watch.changed = true, true
	}
	if l.vigil.silenced.Swap(false) && l.watch.blocked == "" {
		l.watch.blocked = "its tables were gone while segapd waited for something else" // as if it had been found here
	}
	if l.watch.blocked != "" {
		look = now.Sub(l.watch.blockedAt) >= 5*time.Second
	}
	if l.vigil.reloaded.Swap(false) {
		// From its files, which don't have every lease since then.
		l.watch.changed = true
		if err := errors.Join(l.loadFw(p, e.AclAddrs()), e.ReloadNft()); err != nil {
			l.Logf("SegAP's firewall: %v", err)
		}
	}
	if !look {
		return
	}
	there := l.tablesThere(p)
	if there && l.watch.blocked == "" {
		// The rules that keep a network's devices apart are in a table of their own.
		if err := l.APs.SyncRules(); err != nil {
			l.Logf("%v", err)
		}
		return
	}
	if err := l.needTables(e, p, e.AclAddrs()); err != nil {
		l.block(p, err, now)
		return
	}
	if err := l.APs.SyncRules(); err != nil {
		l.Logf("%v", err)
	}
	again := l.watch.blocked != ""
	l.watch.blocked = ""
	for _, r := range p.Os.Radios {
		if again {
			l.tended[r.Ifname] = r
			l.APs.Adopt(r)
		}
		l.APs.Retry(r.Ifname) // its unit may have refused to start without the tables
	}
}

// block takes the access points down until the tables can be loaded.
func (l *Linux) block(p *render.Plan, err error, now time.Time) {
	if l.watch.blocked == "" {
		l.Logf("SegAP's firewall can't be loaded (%v): stopping the access points", err)
	}
	l.watch.blocked, l.watch.blockedAt = err.Error(), now
	l.APs.Silence()
	for _, r := range p.Os.Radios {
		if err := l.APs.Stop(r.Ifname); err != nil {
			l.Logf("%v", err)
		}
	}
}

// monitor keeps "nft monitor" running and says whether it does.
func (l *Linux) monitor(tick int, now time.Time) bool {
	w := &l.watch
	if w.nftPid == 0 {
		w.nftPid = l.watcher()
	}
	if w.nftPid != 0 && (tick%5 != 0 || l.watcher() == w.nftPid) {
		return true
	}
	if w.nftPid = 0; now.Sub(w.nftAt) < time.Minute {
		return false
	}
	w.nftAt = now
	pid, err := l.Sys.Spawn("sh", "-c", nftScript)
	if err != nil {
		l.Logf("nft monitor: %v", err)
		return false
	}
	w.nftPid = pid
	return false // look once more: something may have changed before it ran
}

// watcher is the running monitor's process (0: there is none). The pid may be another program's by now.
func (l *Linux) watcher() int {
	data, err := l.Sys.ReadFile(nftPidFile)
	pid, perr := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || perr != nil || pid < 2 {
		return 0
	}
	line, err := l.Sys.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	if err != nil || !strings.Contains(string(line), nftChanged) {
		return 0
	}
	return pid
}

// endWatch stops it, also one that another segapd started.
func (l *Linux) endWatch() error {
	if pid := l.watcher(); pid != 0 {
		// The whole group: nft ends only when it can't write any more.
		if err := l.Sys.Exec("kill", "-TERM", "--", "-"+strconv.Itoa(pid)); err != nil && l.watcher() == pid {
			return err
		}
	}
	l.watch.nftPid = 0
	return errors.Join(l.Sys.Remove(nftPidFile), l.Sys.Remove(nftChanged))
}

// coexistEvery: with the monitor a change of iptables (its nft kind) is noticed at once, so the slow look can be rare.
func (l *Linux) coexistEvery() time.Duration {
	if l.watch.nftPid != 0 {
		return time.Minute
	}
	return 10 * time.Second
}

// keepRoutes puts back the pinned networks' routes. The kernel deletes them with the uplink's address, also when
// NetworkManager sets the same one again a moment later: then nothing else tells that they are gone.
func (l *Linux) keepRoutes(p *render.Plan) {
	if len(p.Routes) == 0 {
		return
	}
	out, err := l.Sys.Query("ip", "-4", "route", "show", "table", "all")
	if err != nil {
		return
	}
	for _, r := range p.Routes {
		there := slices.ContainsFunc(strings.Split(out, "\n"), func(line string) bool {
			f := strings.Fields(line)
			return !slices.ContainsFunc(r.Args(), func(a string) bool { return !slices.Contains(f, a) })
		})
		if there {
			continue
		}
		l.Logf("the route of table %d is gone: adding it again", r.Table)
		if err := l.Sys.Exec(append([]string{"ip", "route", "replace"}, r.Args()...)...); err != nil {
			l.Logf("%v", err) // its uplink is down: a new plan comes
		}
	}
}

// keepForwarding: a program that applies the system's sysctl files again switches routing off.
func (l *Linux) keepForwarding(p *render.Plan) {
	const file = "/proc/sys/net/ipv4/ip_forward"
	if v, err := l.Sys.ReadFile(file); err != nil || strings.TrimSpace(string(v)) != "0" || !p.Forwards() {
		return
	}
	l.Logf("net.ipv4.ip_forward was switched off: turning it on")
	if err := l.Sys.WriteFile(file, []byte("1")); err != nil {
		l.Logf("%v", err)
	}
}

// ---------------------------------------------------------------- radios and uplinks

// lookAfterRadios notices an adapter that was plugged in or out without a program, and switches a radio on again that
// NetworkManager or somebody else switched off.
func (l *Linux) lookAfterRadios(p *render.Plan, now time.Time) {
	key := ""
	phys, _ := l.Sys.ListDir("/sys/class/ieee80211")
	for _, phy := range phys {
		mac, _ := l.Sys.ReadFile("/sys/class/ieee80211/" + phy + "/macaddress")
		key += phy + " " + strings.TrimSpace(string(mac)) + "\n"
	}
	if l.watch.phys && key != l.watch.radios && l.run != nil {
		// Not from the short memory: this is news. One that is gone stays in the plan for a while (radios).
		l.read = radiosRead{}
		if list, err := l.radios(l.run.o.Platform.Country); err == nil && l.changed("radios", radiosKey(list), l.run.radios) {
			l.watch.replan = "the Wi-Fi radios changed"
		}
	}
	l.watch.radios, l.watch.phys = key, true
	for _, r := range p.Os.Radios {
		off := strings.Contains(l.APs.State(r.Ifname).Reason, "rfkill") && now.Sub(l.watch.rfkills) >= 30*time.Second
		if r.MAC == "" || !strings.Contains(key, " "+r.MAC+"\n") || l.held[r.MAC] && !off {
			continue
		}
		if off {
			l.watch.rfkills = now
		}
		if err := host.HoldRadio(l.Sys, r.MAC, true); err != nil {
			l.Logf("the Wi-Fi radio %s: %v", r.Netdev, err)
			continue
		}
		l.held[r.MAC] = true
		l.APs.Retry(r.Ifname)
	}
}

// connected: the device has a way out.
func (l *Linux) connected() bool {
	return slices.ContainsFunc(l.ifaces, func(i render.Iface) bool { return i.Default && i.Up })
}

// guardFirst opens the guard's window with the first connection the device has.
func (l *Linux) guardFirst(p *render.Plan) {
	_ = host.ForgetRoutes(l.Sys)
	r, err := host.RoutesBefore(l.Sys)
	if err != nil {
		l.Logf("the %s's own connections can't be read: %v", config.DeviceWord, err)
		return
	}
	if r = r.Without(l.given(p)...); !r.Empty() {
		l.Guard.Open(r, host.GuardWindow)
	}
}

// aloneFor: with SegAP on a radio the device could use itself, it may be without any other connection for so long.
const aloneFor = 60 * time.Second

// wayBack: SegAP was set up on a cable, on the radio the device's own Wi-Fi uses else, and now the cable is gone. Then the
// device gets its Wi-Fi back.
func (l *Linux) wayBack(p *render.Plan, now time.Time) apply.Verdict {
	own := ""
	if l.run != nil {
		for _, r := range p.Os.Radios {
			for _, x := range l.run.o.Radios {
				if x.PermMAC == r.MAC && x.InUse != "" && !strings.HasPrefix(x.InUse, "unknown:") {
					own = x.InUse
				}
			}
		}
	}
	if own == "" || l.connected() {
		l.watch.alone = time.Time{}
		return apply.Verdict{}
	}
	if l.watch.alone.IsZero() {
		l.watch.alone = now
	}
	if now.Sub(l.watch.alone) < aloneFor {
		return apply.Verdict{}
	}
	return apply.Verdict{Do: "stop", Reason: "the " + config.DeviceWord + " has no other connection than its own Wi-Fi (" + own + "), whose radio SegAP used"}
}

// noteCountry warns when the country in force isn't the one that was set. The kernel mixes it with the one the access point
// of the device's own Wi-Fi announces, and then takes no other until that connection ends: what both allow counts, and
// nothing more can be done.
func (l *Linux) noteCountry() {
	if l.run == nil {
		return
	}
	set := l.run.o.Platform.Country
	if set == "" { // only the USB port runs
		l.mixed = ""
		return
	}
	now, err := host.Country(l.Sys)
	if err != nil || now == set {
		l.mixed = ""
		return
	}
	if now != "98" {
		w := "The Wi-Fi country of this " + config.DeviceWord + " was changed to " + now + ", but SegAP is set to " + set
		if l.mixed != w {
			l.Logf("%s", w)
		}
		l.mixed = w
		return
	}
	if strings.HasPrefix(l.mixed, "Your router") && strings.Contains(l.mixed, " is set to "+set+":") {
		return // known
	}
	router := "another Wi-Fi country"
	for _, r := range l.run.o.Radios {
		if r.Channel == 0 || r.Netdev == "" {
			continue
		}
		if out, err := l.Sys.Query("iw", "dev", r.Netdev, "scan", "dump"); err == nil {
			if cc := announced(out); cc != "" {
				router = "the Wi-Fi country " + cc
			}
		}
	}
	l.mixed = "Your router announces " + router + ", this " + config.DeviceWord + " is set to " + set + ": only the channels that both allow can be used"
	l.Logf("%s", l.mixed)
}

// announced is the country of the access point `iw dev X scan dump` calls associated.
func announced(out string) string {
	mine := false
	for _, line := range strings.Split(out, "\n") {
		if strings.HasPrefix(line, "BSS ") {
			mine = strings.Contains(line, "associated")
		}
		if v, ok := strings.CutPrefix(strings.TrimSpace(line), "Country: "); ok && mine && len(v) >= 2 {
			return v[:2]
		}
	}
	return ""
}
