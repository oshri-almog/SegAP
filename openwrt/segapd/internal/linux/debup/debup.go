// Package debup upgrades SegAP from its Debian packages: remoteup fetches and checks the new version's .deb, a systemd
// unit of its own (segap-upgrade.service, which runs run.sh) installs it, and the running version's package comes back
// when the new one doesn't work.
//
// It only goes to a newer version, and only from SegAP's own releases: an older one with a known hole must not come in
// this way (PI-USERS-DESIGN.md 12.1). An older version needs sudo on the device: apt install ./segap_....deb.
// All its files are in folders that only root may read or write.
package debup

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/remoteup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/upgrade"
)

//go:embed run.sh
var runner string

// TagPrefix starts the tags of the Linux releases.
const TagPrefix = "linux-v"

const (
	// WorkDir has the download, the plan, the log and the result.
	WorkDir = platform.RootStateDir + "/upgrade"
	// KeepDir has the running version's package, for the way back (install.sh and run.sh put it there).
	KeepDir = "/var/cache/segap-root"
	// Unit runs the installation: it survives segapd's stop, and goes on after a power cut.
	Unit = "segap-upgrade.service"

	marginKB = 32 << 10 // left over on the card at least
)

var errForeign = errors.New("SegAP is upgraded from its own releases only")

// Paths are the upgrade's places.
func Paths() upgrade.Paths { return upgrade.Paths{Work: WorkDir, Tmp: WorkDir} }

// Package is the name of version's package for the Debian architecture arch.
func Package(version, arch string) string { return "segap_" + version + "_" + arch + ".deb" }

// Options are the upgrade's from a release.
func Options(s system.System, version string) remoteup.Options {
	// Go and Debian have the same names for the two architectures there are packages for, arm64 and amd64.
	u := &upgrader{arch: runtime.GOARCH, keepDir: KeepDir}
	o := u.options(remoteup.Options{Paths: Paths(), Current: version, TagPrefix: TagPrefix, BaseURL: releaseURL})
	if platform.Unprivileged(s) {
		o.Elsewhere = byRoot{s}
	}
	return o
}

// byRoot has the root helper upgrade, which does it with Options of its own.
type byRoot struct{ s system.System }

func (b byRoot) Start(version, base string) (*remoteup.Fetch, error) {
	if base = strings.TrimRight(strings.TrimSpace(base), "/"); base != "" && base != releaseURL(version) {
		return nil, errForeign
	}
	var f remoteup.Fetch
	if err := platform.AskRootFor(b.s, platform.ActUpgrade, platform.RootUpgrade{Version: version}, &f); err != nil {
		return nil, err
	}
	return &f, nil
}

func (b byRoot) Status() (map[string]any, error) {
	var raw map[string]json.RawMessage
	if err := platform.AskRootFor(b.s, platform.ActUpgrading, nil, &raw); err != nil {
		return nil, err
	}
	st := map[string]any{}
	for k, v := range raw {
		if k == "fetch" || k == "result" { // as their files have them
			st[k] = v
			continue
		}
		var x any
		if err := json.Unmarshal(v, &x); err != nil {
			return nil, err
		}
		st[k] = x
	}
	return st, nil
}

func releaseURL(version string) string {
	return "https://github.com/" + remoteup.Repo + "/releases/download/" + TagPrefix + version
}

type upgrader struct{ arch, keepDir string }

// options completes o, whose BaseURL is the only place a package may come from.
func (u *upgrader) options(o remoteup.Options) remoteup.Options {
	o.Arch, o.Edition = u.arch, "linux"
	o.Files = func(v string) []remoteup.File {
		return []remoteup.File{{Name: Package(v, u.arch), Role: "main", Dest: o.Paths.Work + "/dl"}}
	}
	o.Launch = func(s system.System, f *remoteup.Fetch) error { return u.launch(s, o, f) }
	return o
}

// Extra answers what the daemon's own upgrade methods must not do here (daemon.Daemon.Extra); ok is false for the rest.
// launch checks the same once more: the management server's order doesn't come this way.
func Extra(current, method string, p json.RawMessage) (any, bool, error) {
	switch method {
	case "upgrade": // of an .ipk
		return nil, true, errors.New("on this device SegAP is a Debian package: use upgrade_release, or sudo apt install ./segap_....deb")
	case "upgrade_release":
		var in struct{ Version, Base string }
		if json.Unmarshal(p, &in) != nil {
			return nil, false, nil // the daemon says what is wrong
		}
		version, base := strings.TrimSpace(in.Version), strings.TrimRight(strings.TrimSpace(in.Base), "/")
		if base != "" && base != releaseURL(version) {
			return nil, true, errForeign
		}
		if err := refuseOld(current, version); err != nil {
			return nil, true, err
		}
	}
	return nil, false, nil
}

// refuseOld: only a newer version. What isn't a version, and the installed one, are left to remoteup.
func refuseOld(current, version string) error {
	if !remoteup.VersionRE.MatchString(version) || version == current || remoteup.Newer(version, current) {
		return nil
	}
	return fmt.Errorf("SegAP %s is older than the installed %s. To go back, install its package on the device: sudo apt install --allow-downgrades ./%s",
		version, current, Package(version, runtime.GOARCH))
}

// launch hands the downloaded package over to run.sh. Nothing of the running SegAP changes before that.
func (u *upgrader) launch(s system.System, o remoteup.Options, f *remoteup.Fetch) error {
	if f.Base != o.BaseURL(f.Version) {
		return errForeign
	}
	if err := refuseOld(o.Current, f.Version); err != nil {
		return err
	}
	pkg := f.Files[0].Dest
	size, err := u.checkPackage(s, pkg, f.Version)
	if err != nil {
		return err
	}
	if v := installedVersion(s); v != o.Current {
		return fmt.Errorf("SegAP %s runs, but dpkg says that %s is installed. Restart it (sudo systemctl restart segap) and try again",
			o.Current, orNone(v))
	}
	kept, err := u.kept(s, o)
	if err != nil {
		return err
	}
	// dpkg writes the new files next to the old ones, and the way back needs the same room again.
	if free := freeKB(s, "/usr"); free >= 0 && free < size+marginKB {
		return fmt.Errorf("not enough room on the card: %d MB free, %d MB needed", free>>10, (size+marginKB)>>10)
	}
	return start(s, o.Paths.Work, plan{From: o.Current, To: f.Version, New: pkg, Kept: kept, Active: active(s)})
}

// checkPackage makes sure that file is SegAP's package of version for this device, and complete. It returns its size when
// installed, in KB.
func (u *upgrader) checkPackage(s system.System, file, version string) (int64, error) {
	out, err := s.Query("dpkg-deb", "--field", file, "Package", "Version", "Architecture", "Installed-Size")
	if err != nil {
		return 0, fmt.Errorf("%s is not a Debian package (%v)", file, err)
	}
	c := map[string]string{}
	for _, l := range strings.Split(out, "\n") {
		if k, v, ok := strings.Cut(l, ":"); ok {
			c[k] = strings.TrimSpace(v)
		}
	}
	if c["Package"] != "segap" || c["Version"] != version || c["Architecture"] != u.arch {
		return 0, fmt.Errorf("%s holds %s %s for %s, not segap %s for %s", file, c["Package"], c["Version"], c["Architecture"], version, u.arch)
	}
	// Reads all of it: a file that a power cut left short is noticed.
	if _, err := s.Query("dpkg-deb", "--contents", file); err != nil {
		return 0, fmt.Errorf("%s is damaged (%v)", file, err)
	}
	size, _ := strconv.ParseInt(c["Installed-Size"], 10, 64)
	return size, nil
}

// kept finds the running version's package, or downloads it again: without it there is no way back, so no upgrade.
func (u *upgrader) kept(s system.System, o remoteup.Options) (string, error) {
	name := Package(o.Current, u.arch)
	file := u.keepDir + "/" + name
	if _, err := u.checkPackage(s, file, o.Current); err == nil {
		return file, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	err := o.FetchFile(ctx, o.Current, name, file)
	if err == nil {
		_, err = u.checkPackage(s, file, o.Current)
	}
	if err != nil {
		return "", fmt.Errorf("the package of the running SegAP %s is needed for the way back, and it is neither in %s nor in the releases (%v). Nothing was changed",
			o.Current, u.keepDir, err)
	}
	return file, nil
}

// plan is what run.sh reads.
type plan struct {
	From, To, New, Kept string
	Active              bool // segap.service runs: it has to run afterwards too
}

func (p plan) text() (string, error) {
	newSum, err := fileSum(p.New)
	if err != nil {
		return "", err
	}
	keptSum, err := fileSum(p.Kept)
	if err != nil {
		return "", err
	}
	run := 0
	if p.Active {
		run = 1
	}
	return fmt.Sprintf("from=%s\nto=%s\nnew=%s\nkept=%s\nnewsum=%s\nkeptsum=%s\nactive=%d\n",
		p.From, p.To, p.New, p.Kept, newSum, keptSum, run), nil
}

// start writes the script, then the plan, and starts the unit. From the moment the plan is there the upgrade goes on by
// itself, also after a power cut.
func start(s system.System, work string, p plan) error {
	text, err := p.text()
	if err != nil {
		return err
	}
	_ = s.Remove(work + "/phase")
	script, file := work+"/run.sh", work+"/plan"
	if err := s.WriteFile(script, []byte(runner)); err != nil {
		return err
	}
	// All of it must be on the card, not only in memory, before the plan is.
	if err := s.Exec("sync", p.New, p.Kept, script, work); err != nil {
		return err
	}
	err = s.WriteFile(file, []byte(text))
	if err == nil {
		err = s.Exec("sync", file, work)
	}
	if err == nil {
		// Until run.sh writes its own number: process 1 always runs, so upgrade.Running says yes from here on. After the
		// plan: a power cut before it would leave a mark that nobody takes away, and no upgrade would ever begin again.
		err = s.WriteFile(work+"/pid", []byte("1\n"))
	}
	if err == nil {
		err = s.Exec("systemctl", "start", "--no-block", Unit)
	}
	if err != nil {
		_ = s.Remove(work + "/plan")
		_ = s.Remove(work + "/pid")
	}
	return err
}

func fileSum(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// installedVersion is dpkg's, "" if the package isn't installed completely.
func installedVersion(s system.System) string {
	out, err := s.Query("dpkg-query", "-W", "-f", "${db:Status-Abbrev}${Version}", "segap")
	v, ok := strings.CutPrefix(out, "ii")
	if err != nil || !ok {
		return ""
	}
	return strings.TrimSpace(v)
}

func orNone(v string) string {
	if v == "" {
		return "no SegAP"
	}
	return v
}

func active(s system.System) bool {
	out, _ := s.Query("systemctl", "is-active", "segap.service")
	return strings.TrimSpace(out) == "active"
}

// freeKB is the free space at path, -1 if unknown.
func freeKB(s system.System, path string) int64 {
	out, err := s.Query("df", "-Pk", path)
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if err != nil || len(lines) < 2 {
		return -1
	}
	f := strings.Fields(lines[len(lines)-1])
	if len(f) < 4 {
		return -1
	}
	n, err := strconv.ParseInt(f[3], 10, 64)
	if err != nil {
		return -1
	}
	return n
}
