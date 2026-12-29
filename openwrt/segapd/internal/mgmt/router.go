package mgmt

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/remoteup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// RouterHost is the Host of segapd's daemon: the controller (config, apply, start/stop, status), its USB loop and
// Tailscale part, the router's files and commands.
type RouterHost struct {
	// Release is the upgrade from a release (segapd.upgrade); nil: the ops answer unavailable.
	Release *remoteup.Options
	Ctl     *apply.Controller
	// Sys runs the read-only commands (not logged): ubus, logread, ping, df.
	Sys system.System
	// Log is segapd's own log (logs.get app).
	Log func(lines int) []string
	// RollbackS is how long a change from the server waits for its confirmation (apply.DefaultRollbackS).
	RollbackS int
	Now       func() time.Time
	// Platform is what differs on a device that isn't an OpenWrt router (nil: it is one).
	Platform *Platform

	rates  RateTracker
	devMu  sync.Mutex
	device *Device
}

// Platform are the answers of a device without ubus, logread and /etc/openwrt_release. What is left out stays as on a
// router; the interfaces come from the controller's facts.
type Platform struct {
	Device    func() Device
	SystemLog func(lines int) ([]string, error) // the last lines of the system's log
	IsUplink  func(render.Iface) bool
	DiskPath  string // the filesystem whose free space is reported ("": /overlay)
	BlobDir   string // where firmware images go ("": RAM or SegAP storage)
}

func (h *RouterHost) now() time.Time {
	if h.Now != nil {
		return h.Now()
	}
	return time.Now()
}

func (h *RouterHost) rollback() int {
	if h.RollbackS > 0 {
		return h.RollbackS
	}
	return apply.DefaultRollbackS
}

func (h *RouterHost) read(path string) string {
	data, err := h.Sys.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

var releaseRe = regexp.MustCompile(`(?m)^(DISTRIB_[A-Z]+)=['"]?([^'"\n]*)['"]?$`)

// Device is the router: its host name, board name, OpenWrt release (and GL firmware), package arch and LAN MAC.
// Read once (the MAC again while it isn't known: the LAN may not be up yet at boot).
func (h *RouterHost) Device() Device {
	h.devMu.Lock()
	defer h.devMu.Unlock()
	if h.Platform != nil && h.Platform.Device != nil {
		if h.device == nil || h.device.MAC == "" {
			d := h.Platform.Device()
			h.device = &d
		}
		return *h.device
	}
	if h.device != nil {
		if h.device.MAC == "" {
			h.device.MAC = system.LanMAC(h.Sys)
		}
		return *h.device
	}
	d := Device{Name: h.read("/proc/sys/kernel/hostname"), Model: h.read("/tmp/sysinfo/model")}
	rel := map[string]string{}
	for _, m := range releaseRe.FindAllStringSubmatch(h.read("/etc/openwrt_release"), -1) {
		rel[m[1]] = strings.TrimSpace(m[2])
	}
	d.OS = rel["DISTRIB_DESCRIPTION"]
	if d.OS == "" && rel["DISTRIB_RELEASE"] != "" {
		d.OS = strings.TrimSpace(rel["DISTRIB_ID"] + " " + rel["DISTRIB_RELEASE"] + " " + rel["DISTRIB_REVISION"])
	}
	if gl := h.read("/etc/glversion"); gl != "" {
		d.OS = strings.TrimSpace(d.OS + " / GL " + gl)
	}
	d.Arch = rel["DISTRIB_ARCH"]
	if d.Model == "" {
		d.Model = h.read("/tmp/sysinfo/board_name")
	}
	if d.Name == "" {
		d.Name = d.Model
	}
	d.MAC = system.LanMAC(h.Sys)
	h.device = &d
	return d
}

func (h *RouterHost) ConfigRev() string                        { return h.Ctl.ConfigRev() }
func (h *RouterHost) Config() (json.RawMessage, string, error) { return h.Ctl.RemoteConfig() }

func (h *RouterHost) PutConfig(cfg json.RawMessage, baseRev string) (*apply.RemoteResult, error) {
	return h.Ctl.RemotePut(cfg, baseRev, h.rollback())
}

func (h *RouterHost) SelectProfile(id string) (*apply.RemoteResult, error) {
	return h.Ctl.RemoteChange(func(c *config.Config) (*config.Config, bool, error) {
		if c.ActiveProfile == id {
			for _, p := range c.Profiles {
				if p.ID == id {
					return c, false, nil
				}
			}
		}
		next, err := c.SelectProfile(id)
		return next, err == nil, err
	}, h.rollback())
}

func (h *RouterHost) SetNetworkEnabled(groupID string, on bool) (*apply.RemoteResult, error) {
	return h.Ctl.RemoteChange(func(c *config.Config) (*config.Config, bool, error) {
		changed, err := c.SetGroupEnabled(groupID, on)
		return c, changed, err
	}, h.rollback())
}

func (h *RouterHost) Confirm(token string) error         { return h.Ctl.Confirm(token) }
func (h *RouterHost) Start() (string, error)             { return h.Ctl.RemoteStart() }
func (h *RouterHost) Stop() (string, error)              { return h.Ctl.RemoteStop() }
func (h *RouterHost) EngineState() (string, string)      { return h.Ctl.EngineState() }
func (h *RouterHost) Watch(seconds int)                  { h.Ctl.Usb.Watch(seconds > 0, seconds) }
func (h *RouterHost) RelayBoards() []usb.RelayBoard      { return h.Ctl.Usb.RelayBoards() }
func (h *RouterHost) BoardSerials() []string             { return h.Ctl.Usb.BoardSerials() }
func (h *RouterHost) SetBoardLogin(s, u, p string) error { return h.Ctl.Usb.Logins.Set(s, u, p) }

func (h *RouterHost) BoardLogin(serial string) (string, string) {
	l := h.Ctl.Usb.Logins.Get(serial)
	return l.User, l.Pass
}

func (h *RouterHost) PairBoard(serial string, plan usb.PairPlan) (*usb.PairOutcome, error) {
	return h.Ctl.Usb.Pair(serial, plan)
}

func (h *RouterHost) LinkOfSerial(serial string) string {
	if c := h.Ctl.CurrentConfig(); c != nil {
		if l := c.UsbLinkBySerial(serial); l != nil {
			return l.ID
		}
	}
	return ""
}

func (h *RouterHost) AppLog(lines int) []string {
	if h.Log == nil {
		return nil
	}
	return h.Log(lines)
}

var (
	radioLogRe = regexp.MustCompile(`hostapd|wpa_supplicant|wpad|mac80211|cfg80211|netifd: radio|segap-[256]g|wifi`)
	usbLogRe   = regexp.MustCompile(`(?i)usb|cdc_|rndis|udhcpc|tether|halow|rc32|board`)
)

// SystemLog is the router's syslog (logread) for the radios or for USB (the kernel's USB lines, udhcpc, and
// segapd's own USB lines, which reach syslog through procd); without logread, segapd's own log filtered.
func (h *RouterHost) SystemLog(kind string, lines int) (string, error) {
	re := radioLogRe
	if kind == "usb" {
		re = usbLogRe
	}
	var src []string
	if h.Platform != nil && h.Platform.SystemLog != nil {
		var err error
		if src, err = h.Platform.SystemLog(5000); err != nil {
			return "", err
		}
	} else if out, err := h.Sys.Query("logread"); err == nil {
		src = strings.Split(out, "\n")
	} else if kind == "usb" {
		src = h.AppLog(1000)
	} else {
		return "", err
	}
	var keep []string
	for _, l := range src {
		if l != "" && re.MatchString(l) {
			keep = append(keep, l)
		}
	}
	if len(keep) > lines {
		keep = keep[len(keep)-lines:]
	}
	return strings.Join(keep, "\n"), nil
}

// Ping runs BusyBox's ping (output kept on failure: no answer is a result).
func (h *RouterHost) Ping(target string, count, timeoutS int) (string, error) {
	out, err := h.Sys.Query("ping", "-c", strconv.Itoa(count), "-W", strconv.Itoa(timeoutS), target)
	if out != "" {
		return out, nil
	}
	return "", err
}

func (h *RouterHost) HTTP(method, host string, port int, path string, headers [][2]string, body []byte, timeout time.Duration) (*usb.Head, []byte, error) {
	connect := timeout
	if connect > 10*time.Second {
		connect = 10 * time.Second
	}
	c := &usb.HTTP{Port: port, Connect: connect, Read: timeout}
	return c.Exchange(method, host, path, headers, body, MaxRelayBody+1)
}

// tsGroup checks that group is a network of the running config with a node of its own.
func (h *RouterHost) tsGroup(group string) error {
	if state, _ := h.Ctl.EngineState(); state != "RUNNING" {
		return &OpError{Code: CodeUnavailable, Message: "SegAP is stopped: start it first (its Tailscale nodes run only while it runs)"}
	}
	cfg := h.Ctl.CurrentConfig()
	var g *config.Group
	if cfg != nil {
		g = cfg.Group(group)
	}
	switch {
	case g == nil:
		return &OpError{Code: CodeInvalid, Message: "This " + config.DeviceWord + " has no network " + clip(group, 64)}
	case !g.HasTsNode():
		return &OpError{Code: CodeInvalid, Message: g.Name + " has no Tailscale node of its own (it needs an exit node or a shared subnet)"}
	case !g.Enabled:
		return &OpError{Code: CodeInvalid, Message: g.Name + " is switched off: its Tailscale node isn't running"}
	}
	return nil
}

func (h *RouterHost) TsAuthKey(group, key, hostname string, until time.Time) (string, error) {
	if err := h.tsGroup(group); err != nil {
		return "", err
	}
	return h.Ctl.Ts.AuthKeyLogin(group, key, hostname, until)
}

func (h *RouterHost) TsLogout(group string, until time.Time) (string, error) {
	if err := h.tsGroup(group); err != nil {
		return "", err
	}
	nodeID, err := h.Ctl.Ts.LogoutWait(group, until)
	if err != nil {
		if ts.ErrNoNode(err) {
			return "", &OpError{Code: CodeInvalid, Message: "This network has no Tailscale node to sign out"}
		}
		return "", err
	}
	return nodeID, nil
}

// Snapshot gathers a report.
func (h *RouterHost) Snapshot(watch bool) TelBody {
	st := h.Ctl.Status()
	cfg := h.Ctl.CurrentConfig()
	in := TelInputs{
		NowMs: h.now().UnixMilli(), ConfigRev: h.Ctl.ConfigRev(), Config: cfg, Status: st,
		Links: h.Ctl.Usb.LinkTelemetry(cfg), Nodes: h.Ctl.Ts.Nodes(cfg), RouterNode: h.Ctl.Ts.RouterStatus(), Radios: h.Ctl.Radios(),
		UptimeS: -1, MemMB: -1, FlashKB: -1, Rates: &h.rates,
	}
	disk := "/overlay"
	if h.Platform != nil {
		in.Ifaces, in.IsUplink = h.Ctl.Interfaces(), h.Platform.IsUplink
		if h.Platform.DiskPath != "" {
			disk = h.Platform.DiskPath
		}
	} else if out, err := h.Sys.Query("ubus", "call", "network.interface", "dump"); err == nil {
		if ifs, err := system.ParseInterfaceDump([]byte(out)); err == nil {
			in.Ifaces = ifs
		}
	}
	if f := strings.Fields(h.read("/proc/uptime")); len(f) > 0 {
		if v, err := strconv.ParseFloat(f[0], 64); err == nil {
			in.UptimeS = int64(v)
		}
	}
	if mem, ok := ts.ReadMemory(h.Sys); ok {
		in.MemMB, in.SwapMB = int64(mem.AvailableMB), int64(mem.SwapFreeMB)
	}
	if mb := freeKB(h.Sys, disk); mb >= 0 {
		in.FlashKB = mb
	}
	return BuildTel(in)
}

// freeKB is the free space of the filesystem holding path (df), -1 when unknown.
func freeKB(s system.System, path string) int64 {
	out, err := s.Query("df", "-Pk", path)
	if err != nil {
		return -1
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) < 2 {
		return -1
	}
	f := strings.Fields(lines[len(lines)-1])
	if len(f) < 4 {
		return -1
	}
	kb, err := strconv.ParseInt(f[3], 10, 64)
	if err != nil {
		return -1
	}
	return kb
}

func basicAuth(user, pass string) string {
	return base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))
}

// SegapdUpgrade starts an upgrade to a release (segapd.upgrade): checked now, fetched and run in the background.
func (h *RouterHost) SegapdUpgrade(version, base string) (any, error) {
	if h.Release == nil {
		return nil, &OpError{Code: CodeUnavailable, Message: "upgrades from a release are not available here"}
	}
	f, err := remoteup.Start(h.Sys, *h.Release, version, base)
	if err != nil {
		return nil, &OpError{Code: CodeInvalid, Message: err.Error()}
	}
	return f, nil
}

// SegapdUpgradeStatus is the upgrade's state (segapd.upgrade.status).
func (h *RouterHost) SegapdUpgradeStatus() any {
	if h.Release == nil {
		return map[string]any{"running": false}
	}
	return remoteup.Status(h.Sys, *h.Release)
}

// SegapdReleases lists the published releases (segapd.releases).
func (h *RouterHost) SegapdReleases(until time.Time) (any, error) {
	if h.Release == nil {
		return nil, &OpError{Code: CodeUnavailable, Message: "upgrades from a release are not available here"}
	}
	ctx, cancel := context.WithDeadline(context.Background(), until)
	defer cancel()
	res, err := remoteup.Releases(ctx, h.Sys, *h.Release)
	if err != nil {
		return nil, &OpError{Code: CodeUnavailable, Message: err.Error()}
	}
	return res, nil
}

// Where firmware images (node.blob) go: /tmp while the router has RAM to spare (tmpfs is RAM), else SegAP storage
// (an SD card or USB drive), else /tmp while it still fits.
const (
	blobTmpDir      = "/tmp/segap-blobs"
	blobRAMSpareMB  = 48 // MemAvailable left after the image: /tmp
	blobRAMTightMB  = 16 // ... without SegAP storage: still /tmp
	blobStorageSub  = "/segap/blobs"
	blobStorageRoot = "/mnt"
	blobDiskSpareMB = 64 // left free on Platform.BlobDir's disk
)

func (h *RouterHost) storage() *ts.Storage {
	configured := ""
	if h.Ctl != nil && h.Ctl.Ts != nil && h.Ctl.Ts.FileStorage != nil {
		configured = h.Ctl.Ts.FileStorage()
	}
	st := ts.FindStorage(h.Sys, configured, blobStorageRoot)
	if !st.Usable() {
		return nil
	}
	return st
}

// memAvailMB is MemAvailable from /proc/meminfo, -1 if unknown.
func (h *RouterHost) memAvailMB() int64 {
	m := regexp.MustCompile(`MemAvailable:\s*(\d+)`).FindStringSubmatch(h.read("/proc/meminfo"))
	if m == nil {
		return -1
	}
	kb, _ := strconv.ParseInt(m[1], 10, 64)
	return kb / 1024
}

// BlobDir chooses the folder for a new image of size bytes. The images already held there count with what they still
// have to write (pending): two images started together must not both take the same room.
func (h *RouterHost) BlobDir(size int64, pending map[string]int64) (string, error) {
	mb := func(b int64) int64 { return (b + (1 << 20) - 1) >> 20 }
	needMB := mb(size)
	if h.Platform != nil && h.Platform.BlobDir != "" {
		dir := h.Platform.BlobDir
		free := ts.FreeMB(h.Sys, path.Dir(dir))
		if free < 0 || free >= mb(size+pending[dir])+blobDiskSpareMB {
			return dir, nil
		}
		return "", &OpError{Code: CodeUnavailable, Message: "Not enough free space on this " + config.DeviceWord + " for a firmware image of " +
			strconv.FormatInt(needMB, 10) + " MB"}
	}
	tmpNeed := mb(size + pending[blobTmpDir])
	mem := h.memAvailMB()
	tmpFree := ts.FreeMB(h.Sys, "/tmp")
	tmpFits := tmpFree < 0 || tmpFree >= tmpNeed+1
	if tmpFits && (mem < 0 || mem-tmpNeed >= blobRAMSpareMB) {
		return blobTmpDir, nil
	}
	if st := h.storage(); st != nil {
		dir := st.Path + blobStorageSub
		if free := ts.FreeMB(h.Sys, st.Path); free < 0 || free >= mb(size+pending[dir])+1 {
			return dir, nil
		}
	}
	if tmpFits && mem >= 0 && mem-tmpNeed >= blobRAMTightMB {
		return blobTmpDir, nil
	}
	return "", &OpError{Code: CodeUnavailable, Message: "Not enough memory or SegAP storage on this " + config.DeviceWord + " for a firmware image of " +
		strconv.FormatInt(needMB, 10) + " MB"}
}

// BlobDirs are the folders BlobDir may choose.
func (h *RouterHost) BlobDirs() []string {
	if h.Platform != nil && h.Platform.BlobDir != "" {
		return []string{h.Platform.BlobDir}
	}
	dirs := []string{blobTmpDir}
	if st := h.storage(); st != nil {
		dirs = append(dirs, st.Path+blobStorageSub)
	}
	return dirs
}
