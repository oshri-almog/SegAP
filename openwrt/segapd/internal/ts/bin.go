package ts

import (
	"errors"
	"fmt"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The Tailscale binary (P3-SPEC.md "The Tailscale binary"):
//  1. SegAP storage (DESIGN.md §11): a mounted filesystem (SD card, USB drive) holding segap/, found under /mnt or
//     named by the router field tailscaleStorage. segapd installs the official static build there, pinned to
//     PinnedVersion and checked against its SHA-256, as <storage>/segap/tailscale/{tailscale,tailscaled,version}.
//  2. Otherwise the router's own /usr/sbin/tailscale(d) (GL ships 1.32.3: no `tailscale set`, so every change
//     goes through `tailscale up --reset` with every flag).
// The CLI's version and what it can do are found out once per binary, by running it.

// PinnedVersion is the Tailscale segapd installs (and was tested with).
const PinnedVersion = "1.106.6"

// pinnedSHA256 are the published SHA-256 sums of PinnedVersion's packages
// (https://pkgs.tailscale.com/stable/tailscale_1.106.6_<arch>.tgz.sha256, read 2026-12-22).
var pinnedSHA256 = map[string]string{
	"mipsle":  "36b447847894dd056c958ed95401f1a2783221f88fee87ad94e3f26f1bebad33",
	"mips":    "7bb61c6c4d02474f1ab94d7fdb419917243c4c1c70c2b5f2b213803a45f75324",
	"arm":     "ea9d0c86cc5018233ad4a0669e0ddda5de9b38c97d86782ff59cbfee04d620fc",
	"arm64":   "76acc25127c51ea02241030e996e986144d8b9e1097140bba84bd37853ed0c28",
	"amd64":   "c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7",
	"386":     "5d720941e1c418a5514bb1a135171de4abb7816c56ef4b36daa6cc74853e3b54",
	"riscv64": "7412ded7d6a69540fd677395d421c843413c5d1d498005ff07a6608c2057e61a",
}

// PkgURL is the official package of version for arch.
func PkgURL(version, arch string) string {
	return "https://pkgs.tailscale.com/stable/tailscale_" + version + "_" + arch + ".tgz"
}

// Arch is this router's architecture as pkgs.tailscale.com names it (segapd is built for the router's).
func Arch() string { return runtime.GOARCH }

// InstallMB is the free space an install needs on the storage (the package about 37 MB, unpacked about 77 MB).
const InstallMB = 130

// Storage is SegAP's storage.
type Storage struct {
	Path       string `json:"path"`
	Configured bool   `json:"configured,omitempty"` // named by tailscaleStorage (else found under /mnt)
	Device     string `json:"device,omitempty"`
	FS         string `json:"fs,omitempty"`
	NoExec     bool   `json:"noexec,omitempty"`
	FreeMB     int64  `json:"freeMB,omitempty"`
	Error      string `json:"error,omitempty"` // configured but not usable
}

// Binary is the Tailscale the nodes run.
type Binary struct {
	Source  string `json:"source"` // storage | router
	CLI     string `json:"cli"`
	Daemon  string `json:"daemon"`
	Version string `json:"version,omitempty"`
	// What it can do (known once Detected).
	Detected    bool   `json:"detected"`
	Set         bool   `json:"set"`    // `tailscale set` exists (else changes go through `up --reset`)
	NoLogs      bool   `json:"noLogs"` // tailscaled --no-logs-no-support
	UpJSON      bool   `json:"upJson"`
	UpTimeout   bool   `json:"upTimeout"`
	AuthKeyFile bool   `json:"authKeyFile"` // --auth-key=file:<path>
	Error       string `json:"error,omitempty"`
}

type mount struct{ dev, dir, fs, opts string }

func readMounts(s system.System) []mount {
	data, err := s.ReadFile("/proc/mounts")
	if err != nil {
		return nil
	}
	var out []mount
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) < 4 || strings.Contains(line, `\0`) {
			continue
		}
		out = append(out, mount{dev: f[0], dir: f[1], fs: f[2], opts: f[3]})
	}
	return out
}

// diskFS: a filesystem on a block device that isn't the router's own flash or RAM.
func diskFS(m mount) bool {
	switch m.fs {
	case "overlay", "tmpfs", "squashfs", "jffs2", "ubifs", "ramfs", "proc", "sysfs", "devtmpfs", "debugfs", "cgroup", "cgroup2", "pstore", "bpf", "tracefs":
		return false
	}
	return strings.HasPrefix(m.dev, "/dev/") && m.dir != "/" && m.dir != "/overlay" && !strings.HasPrefix(m.dir, "/rom")
}

// mountOf is the mount holding path (the longest mount point that is a prefix of it).
func mountOf(ms []mount, path string) *mount {
	var best *mount
	for i := range ms {
		d := ms[i].dir
		if path == d || strings.HasPrefix(path, strings.TrimRight(d, "/")+"/") {
			if best == nil || len(d) > len(best.dir) {
				best = &ms[i]
			}
		}
	}
	return best
}

func hasOpt(opts, o string) bool {
	for _, x := range strings.Split(opts, ",") {
		if x == o {
			return true
		}
	}
	return false
}

// FindStorage is SegAP's storage: the configured path (when it is on a disk), else the first disk mounted under
// mnt that holds segap/. nil when there is none.
func FindStorage(s system.System, configured, mnt string) *Storage {
	ms := readMounts(s)
	if configured != "" {
		p := strings.TrimRight(configured, "/")
		st := &Storage{Path: p, Configured: true}
		m := mountOf(ms, p)
		switch {
		case m == nil || !diskFS(*m):
			st.Error = p + " is not on an SD card or USB drive (not mounted?)"
		case !system.Exists(s, p):
			st.Error = p + " doesn't exist"
		default:
			st.Device, st.FS, st.NoExec = m.dev, m.fs, hasOpt(m.opts, "noexec")
		}
		return st
	}
	var dirs []string
	byDir := map[string]mount{}
	for _, m := range ms {
		if strings.HasPrefix(m.dir, strings.TrimRight(mnt, "/")+"/") && diskFS(m) {
			dirs = append(dirs, m.dir)
			byDir[m.dir] = m
		}
	}
	sort.Strings(dirs)
	for _, d := range dirs {
		if system.Exists(s, d+"/segap") {
			m := byDir[d]
			return &Storage{Path: d, Device: m.dev, FS: m.fs, NoExec: hasOpt(m.opts, "noexec")}
		}
	}
	return nil
}

// Usable reports whether the storage can hold the nodes' state.
func (st *Storage) Usable() bool { return st != nil && st.Error == "" }

// BinDir is where segapd installs Tailscale on the storage.
func (st *Storage) BinDir() string { return st.Path + "/segap/tailscale" }

// FreeMB is the free space at path (df -Pk), -1 if unknown.
func FreeMB(s system.System, path string) int64 {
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
	return kb / 1024
}

// routerBinaries are where a router's own Tailscale package puts its binaries.
var routerBinaries = [][2]string{{"/usr/sbin/tailscale", "/usr/sbin/tailscaled"}, {"/usr/bin/tailscale", "/usr/bin/tailscaled"}}

// FindBinary is the Tailscale to use: on the storage when installed there (and the storage can run it), else the
// router's own. nil when there is none.
func FindBinary(s system.System, st *Storage) *Binary {
	if b := storageBinary(s, st); b != nil {
		return b
	}
	for _, p := range routerBinaries {
		if system.Exists(s, p[0]) && system.Exists(s, p[1]) {
			return &Binary{Source: "router", CLI: p[0], Daemon: p[1]}
		}
	}
	return nil
}

// storageBinary is the Tailscale installed on the storage, if the storage can run it.
func storageBinary(s system.System, st *Storage) *Binary {
	if st.Usable() && !st.NoExec {
		dir := st.BinDir()
		if system.Exists(s, dir+"/tailscaled") && system.Exists(s, dir+"/tailscale") {
			b := &Binary{Source: "storage", CLI: dir + "/tailscale", Daemon: dir + "/tailscaled"}
			if v, err := s.ReadFile(dir + "/version"); err == nil {
				b.Version = strings.TrimSpace(string(v))
			}
			return b
		}
	}
	return nil
}

var versionRe = regexp.MustCompile(`^\s*(\d+\.\d+\.\d+)`)

// helpOf is a command's help text (stdout and stderr, whatever its exit code).
func helpOf(s system.System, argv ...string) string {
	out, _ := s.Query("sh", "-c", system.ShellLine(argv)+" 2>&1; true")
	return out
}

// Detect finds out what the binary can do by running it: its version, whether `tailscale set` exists (1.32's CLI
// prints its general usage for "set --help"), `up --json/--timeout/--auth-key file:`, and tailscaled's
// --no-logs-no-support.
func Detect(s system.System, b *Binary) {
	if out, err := s.Query(b.CLI, "version"); err == nil {
		if m := versionRe.FindStringSubmatch(out); m != nil {
			b.Version = m[1]
		}
	} else if b.Version == "" {
		b.Error = "the Tailscale CLI doesn't run: " + firstLine(err.Error())
		b.Detected = true
		return
	}
	set := helpOf(s, b.CLI, "set", "--help")
	b.Set = strings.Contains(set, "tailscale set [flags]")
	up := helpOf(s, b.CLI, "up", "--help")
	b.UpJSON = strings.Contains(up, "--json")
	b.UpTimeout = strings.Contains(up, "--timeout")
	b.AuthKeyFile = strings.Contains(up, `"file:"`)
	d := helpOf(s, b.Daemon, "--help")
	b.NoLogs = strings.Contains(d, "no-logs-no-support")
	if !strings.Contains(d, "statedir") {
		b.Error = "tailscaled doesn't run on this " + config.DeviceWord
	}
	b.Detected = true
}

func firstLine(s string) string {
	l, _, _ := strings.Cut(strings.TrimSpace(s), "\n")
	return l
}

// ---------------------------------------------------------------- install

// InstallState is the progress of ts_install.
type InstallState struct {
	State   string `json:"state"` // running | done | failed
	Version string `json:"version"`
	Step    string `json:"step,omitempty"`
	Error   string `json:"error,omitempty"`
	Percent int    `json:"percent,omitempty"`
}

var semverRe = regexp.MustCompile(`^\d{1,3}\.\d{1,4}\.\d{1,4}$`)

// fetcher is the command that downloads url to file on this router: curl, else uclient-fetch, else wget
// (segapd itself has no TLS: it would cost about 2 MB).
func fetcher(s system.System, url, file string) []string {
	switch {
	case system.Exists(s, "/usr/bin/curl"):
		return []string{"curl", "-fsSL", "--connect-timeout", "20", "--retry", "2", "-o", file, url}
	case system.Exists(s, "/bin/uclient-fetch"):
		return []string{"uclient-fetch", "-q", "-T", "30", "-O", file, url}
	default:
		return []string{"wget", "-q", "-O", file, url}
	}
}

// installJob runs ts_install in the background: download into the storage, check the SHA-256 (the pinned one for
// PinnedVersion, else the published .sha256), unpack, check that tailscaled runs, move into place.
type installJob struct {
	m       *Manager
	st      *Storage
	version string
	arch    string
}

func (j *installJob) step(text string) {
	j.m.mu.Lock()
	j.m.install.Step, j.m.install.Percent = text, 0
	j.m.mu.Unlock()
	j.m.Logf("tailscale install: %s", text)
}

// background runs argv detached and waits until marker exists (success) or the process ends without it
// (failure), up to limit. While it runs, progress (if set) is called every 2 s.
func (j *installJob) background(argv []string, marker string, limit time.Duration, progress func()) error {
	m := j.m
	script := system.ShellLine(argv) + " && : > " + system.ShellLine([]string{marker})
	pid, err := m.Sys.Spawn("sh", "-c", script)
	if err != nil {
		return err
	}
	deadline := m.Now().Add(limit)
	for {
		if system.Exists(m.Sys, marker) {
			return nil
		}
		if !processAlive(m.Sys, pid) {
			if system.Exists(m.Sys, marker) {
				return nil
			}
			return fmt.Errorf("%s failed", argv[0])
		}
		if m.Now().After(deadline) {
			_ = m.Sys.Exec("kill", strconv.Itoa(pid))
			return fmt.Errorf("%s took longer than %s", argv[0], limit)
		}
		if progress != nil {
			progress()
		}
		m.sleep(2 * time.Second)
	}
}

func (j *installJob) run() error {
	m, v, arch := j.m, j.version, j.arch
	dir := j.st.BinDir()
	work := j.st.Path + "/segap/.install"
	name := "tailscale_" + v + "_" + arch
	pkg := work + "/" + name + ".tgz"
	defer func() { _ = m.Sys.Exec("rm", "-rf", work) }()
	if err := m.Sys.Exec("rm", "-rf", work); err != nil {
		return err
	}
	if err := m.Sys.Exec("mkdir", "-p", work, dir); err != nil {
		return err
	}
	want := ""
	if v == PinnedVersion {
		want = pinnedSHA256[arch]
	}
	if want == "" {
		j.step("Reading the published checksum of " + name + ".tgz")
		sumFile := work + "/" + name + ".tgz.sha256"
		if err := j.background(fetcher(m.Sys, PkgURL(v, arch)+".sha256", sumFile), work+"/.sum-ok", 2*time.Minute, nil); err != nil {
			return fmt.Errorf("can't read %s.sha256: %v", PkgURL(v, arch), err)
		}
		data, _ := m.Sys.ReadFile(sumFile)
		want = strings.ToLower(strings.TrimSpace(strings.Fields(string(data) + " x")[0]))
		if len(want) != 64 {
			return fmt.Errorf("%s.sha256 is not a SHA-256", PkgURL(v, arch))
		}
	}
	j.step("Downloading " + name + ".tgz from pkgs.tailscale.com")
	err := j.background(fetcher(m.Sys, PkgURL(v, arch), pkg), work+"/.dl-ok", 20*time.Minute, func() {
		if out, err := m.Sys.Query("wc", "-c", pkg); err == nil {
			if n, err := strconv.ParseInt(strings.Fields(out + " 0")[0], 10, 64); err == nil {
				m.mu.Lock()
				m.install.Percent = int(n * 100 / 37_000_000)
				if m.install.Percent > 99 {
					m.install.Percent = 99
				}
				m.mu.Unlock()
			}
		}
	})
	if err != nil {
		return fmt.Errorf("download of %s: %v", PkgURL(v, arch), err)
	}
	j.step("Checking the SHA-256")
	out, err := m.Sys.Query("sha256sum", pkg)
	if err != nil {
		return fmt.Errorf("sha256sum: %v", err)
	}
	if got := strings.Fields(out + " x")[0]; got != want {
		return fmt.Errorf("the download doesn't match Tailscale's published checksum (%s, expected %s)", got, want)
	}
	j.step("Unpacking")
	if err := j.background([]string{"tar", "-xzf", pkg, "-C", work}, work+"/.tar-ok", 10*time.Minute, nil); err != nil {
		return fmt.Errorf("unpacking: %v", err)
	}
	src := work + "/" + name
	for _, b := range []string{"tailscale", "tailscaled"} {
		if !system.Exists(m.Sys, src+"/"+b) {
			return fmt.Errorf("%s is missing from the package", b)
		}
	}
	j.step("Checking that tailscaled runs on this " + config.DeviceWord)
	if err := m.Sys.Exec("chmod", "755", src+"/tailscale", src+"/tailscaled"); err != nil {
		return err
	}
	got, err := m.Sys.Query(src+"/tailscaled", "--version")
	if mm := versionRe.FindStringSubmatch(got); err != nil || mm == nil || mm[1] != v {
		return fmt.Errorf("tailscaled %s doesn't run on this "+config.DeviceWord+": %v %s", v, err, firstLine(got))
	}
	j.step("Installing into " + dir)
	// A rename keeps the files of nodes still running from the old binary.
	for _, b := range []string{"tailscale", "tailscaled"} {
		if err := m.Sys.Exec("mv", "-f", src+"/"+b, dir+"/"+b); err != nil {
			return err
		}
	}
	return m.Sys.WriteFile(dir+"/version", []byte(v+"\n"))
}

// Install starts installing Tailscale version ("" = PinnedVersion) into SegAP's storage. Progress: Info().Install.
func (m *Manager) Install(version string) error {
	if version == "" {
		version = PinnedVersion
	}
	if !semverRe.MatchString(version) {
		return fmt.Errorf("'%s' is not a Tailscale version (such as %s)", version, PinnedVersion)
	}
	m.mu.Lock()
	if m.install != nil && m.install.State == "running" {
		m.mu.Unlock()
		return errors.New("Tailscale is being installed already")
	}
	st := m.Paths.storage(m.Sys, m.storageCfg)
	m.mu.Unlock()
	switch {
	case st == nil:
		return errors.New("there is no SegAP storage: insert an SD card or USB drive with a folder \"segap\" (ext4 recommended), or set the Tailscale storage")
	case st.Error != "":
		return errors.New(st.Error)
	case st.NoExec:
		return fmt.Errorf("%s is mounted noexec: Tailscale can't run from it", st.Path)
	}
	if free := FreeMB(m.Sys, st.Path); free >= 0 && free < InstallMB {
		return fmt.Errorf("%s has %d MB free; installing Tailscale needs about %d MB", st.Path, free, InstallMB)
	}
	arch := m.Arch()
	if version == PinnedVersion && pinnedSHA256[arch] == "" {
		return fmt.Errorf("there is no Tailscale package for %s", arch)
	}
	j := &installJob{m: m, st: st, version: version, arch: arch}
	m.mu.Lock()
	m.install = &InstallState{State: "running", Version: version, Step: "Starting"}
	m.mu.Unlock()
	m.Logf("tailscale install: %s for %s into %s", version, arch, st.BinDir())
	m.Go(func() {
		err := j.run()
		m.mu.Lock()
		defer m.mu.Unlock()
		if err != nil {
			m.install.State, m.install.Error = "failed", err.Error()
			m.Logf("tailscale install: failed: %v", err)
			return
		}
		m.install.State, m.install.Step, m.install.Percent = "done", "Installed", 100
		m.Logf("tailscale install: %s installed", version)
		m.binAt = time.Time{} // look again: the nodes restart on the new binary
	})
	return nil
}
