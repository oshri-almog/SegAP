// Package remoteup upgrades SegAP on the router from a release: the management server's segapd.upgrade op, and
// LuCI's or the GL page's "Upgrade" (ctl upgrade_release). A release is a folder of files with a SHA256SUMS (the
// GitHub release openwrt-v<version>, or any HTTPS address given): segapd reads SHA256SUMS, fetches the files for its
// edition and architecture over HTTPS, checks each one against it, and hands them to the upgrade:
//
//   - the full edition (segap): the detached runner of package upgrade (removes the old package first, safely on a
//     router with little flash), then the LuCI pages and the GL page of the new version when they are installed;
//   - the full edition from storage (segap-launcher): launcher.sh, also detached. The new segapd goes on the storage
//     next to the old one, which is kept until the new one says its version; then the launcher package, the LuCI
//     pages on the storage (segapd luci-install) and the GL page; SegAP restarted if it was running.
//
// The fetching runs in the background (a release can be 10 MB over a slow uplink): Start checks and answers at once;
// the progress is in Status (fetch.json, then the runner's log and result.json in the upgrade's work folder).
package remoteup

import (
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/tls"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/upgrade"
)

//go:embed launcher.sh
var launcherRunner string

// Repo is where the releases are (GitHub: oshri-almog/SegAP, tags openwrt-v<version>).
const (
	Repo        = "oshri-almog/SegAP"
	TagPrefix   = "openwrt-v"
	maxIPK      = 16 << 20
	maxBin      = 48 << 20
	maxSums     = 64 << 10
	maxReleases = 1 << 20
)

// VersionRE is a package version (0.6.0-1).
var VersionRE = regexp.MustCompile(`^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}-[0-9]{1,3}$`)

var hexRE = regexp.MustCompile(`^[0-9a-f]{64}$`)

// Edition is what is installed: "full" (segap), "launcher" (segap-launcher), "lite" or "" (none).
func Edition(s system.System, info string) string {
	for _, e := range [][2]string{{"segap", "full"}, {"segap-launcher", "launcher"}, {"segap-lite", "lite"}} {
		if _, err := s.ReadFile(info + "/" + e[0] + ".control"); err == nil {
			return e[1]
		}
	}
	return ""
}

func installedVersion(s system.System, info, pkg string) string {
	data, err := s.ReadFile(info + "/" + pkg + ".control")
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		if v, ok := strings.CutPrefix(line, "Version:"); ok {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// Options are the router's facts.
type Options struct {
	Paths   upgrade.Paths
	Arch    string // mipsel_24kc, mips_24kc, aarch64_cortex-a53, … (DISTRIB_ARCH)
	Storage string // the launcher's <storage>/segap folder ("" for the full edition)
	Current string // segapd's own version
	// TLS replaces the TLS config (tests: the test server's roots); default the router's CA bundle (CAFile).
	TLS    *tls.Config
	CAFile string
	// Dial replaces the TCP dial (tests).
	Dial func(ctx context.Context, network, addr string) (net.Conn, error)
	// BaseURL makes a release's address from its version (tests); default the GitHub release.
	BaseURL func(version string) string
	// ReleasesURL is the list of releases (tests); default GitHub's API.
	ReleasesURL string
	Now         func() time.Time
	// Launch hands the checked files to the runner (tests); default the edition's runner.
	Launch func(s system.System, f *Fetch) error

	// For a system without opkg (empty on a router):
	TagPrefix string // the family of releases; "": the const TagPrefix
	Edition   string // what is installed; "": found out from opkg
	// Files are a version's files, each with the folder it goes to in Dest. With it nothing is asked of opkg, and
	// Launch gets the checked files.
	Files func(version string) []File
	// Elsewhere has another process fetch and install (nil: this one does it), one with more rights than segapd.
	Elsewhere Elsewhere
}

// Elsewhere is who upgrades in segapd's place.
type Elsewhere interface {
	Start(version, base string) (*Fetch, error)
	Status() (map[string]any, error)
}

func (o *Options) tagPrefix() string {
	if o.TagPrefix != "" {
		return o.TagPrefix
	}
	return TagPrefix
}

func (o *Options) edition(s system.System) string {
	if o.Edition != "" {
		return o.Edition
	}
	return Edition(s, o.Paths.Info)
}

func (o *Options) base(version string) string {
	if o.BaseURL != nil {
		return o.BaseURL(version)
	}
	return "https://github.com/" + Repo + "/releases/download/" + o.tagPrefix() + version
}

func (o *Options) now() time.Time {
	if o.Now != nil {
		return o.Now()
	}
	return time.Now()
}

// Release is one release of SegAP for OpenWrt.
type Release struct {
	Version    string `json:"version"`
	Name       string `json:"name"`
	Prerelease bool   `json:"prerelease"`
	Published  string `json:"published"`
	URL        string `json:"url"`
}

// The list of releases is read in pages of 30 (one of 100 would pass maxReleases), until 10 of the family are found:
// every family's releases (the app's, the routers', the Raspberry Pi's) are in the same list.
const (
	perPage    = 30
	maxPages   = 5
	enoughOwn  = 10
	releaseAPI = "https://api.github.com/repos/" + Repo + "/releases?per_page=30"
)

type rawRelease struct {
	Tag        string `json:"tag_name"`
	Name       string `json:"name"`
	Draft      bool   `json:"draft"`
	Prerelease bool   `json:"prerelease"`
	Published  string `json:"published_at"`
	HTML       string `json:"html_url"`
}

// releasePage reads page n (from 1) of the list.
func (o *Options) releasePage(ctx context.Context, n int) ([]rawRelease, error) {
	u := o.ReleasesURL
	if u == "" {
		u = releaseAPI
	}
	if n > 1 {
		sep := "?"
		if strings.Contains(u, "?") {
			sep = "&"
		}
		u += sep + "page=" + strconv.Itoa(n)
	}
	resp, err := o.getter().get(ctx, u, "application/vnd.github+json")
	if err != nil {
		return nil, fmt.Errorf("can't reach the releases (%v)", err)
	}
	defer resp.Close()
	if resp.Code != 200 {
		return nil, fmt.Errorf("the releases answered HTTP %d", resp.Code)
	}
	var raw []rawRelease
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxReleases)).Decode(&raw); err != nil {
		return nil, fmt.Errorf("the releases sent no list (%v)", err)
	}
	return raw, nil
}

// Releases lists the published releases, newest first, with the current version and the edition.
func Releases(ctx context.Context, s system.System, o Options) (map[string]any, error) {
	out := []Release{}
	seen := map[string]bool{}
	for n := 1; n <= maxPages; n++ {
		raw, err := o.releasePage(ctx, n)
		if err != nil {
			if n > 1 {
				break // what the first pages gave
			}
			return nil, err
		}
		for _, r := range raw {
			v, ok := strings.CutPrefix(r.Tag, o.tagPrefix())
			if !ok || r.Draft || !VersionRE.MatchString(v) || seen[v] {
				continue
			}
			seen[v] = true
			out = append(out, Release{Version: v, Name: r.Name, Prerelease: r.Prerelease, Published: r.Published, URL: r.HTML})
		}
		if len(raw) < perPage || len(out) >= enoughOwn {
			break
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return Newer(out[i].Version, out[j].Version) })
	res := map[string]any{"current": o.Current, "edition": o.edition(s), "releases": out}
	if len(out) > 0 && Newer(out[0].Version, o.Current) {
		res["newer"] = out[0].Version
	}
	return res, nil
}

// Newer reports whether version a is newer than b (0.6.0-1 > 0.5.0-12 > 0.5.0-2).
func Newer(a, b string) bool {
	pa, pb := parts(a), parts(b)
	for i := 0; i < len(pa) && i < len(pb); i++ {
		if pa[i] != pb[i] {
			return pa[i] > pb[i]
		}
	}
	return len(pa) > len(pb)
}

func parts(v string) []int {
	out := []int{}
	for _, f := range strings.FieldsFunc(v, func(r rune) bool { return r == '.' || r == '-' }) {
		n, err := strconv.Atoi(f)
		if err != nil {
			return out
		}
		out = append(out, n)
	}
	return out
}

// File is one file of the upgrade.
type File struct {
	Name   string `json:"name"`
	Role   string `json:"role"` // main, bin, luci, gl
	SHA256 string `json:"sha256"`
	Dest   string `json:"dest"`
}

// Fetch is the background part's state (fetch.json).
type Fetch struct {
	Phase   string `json:"phase"` // fetching, failed, started
	Version string `json:"version"`
	From    string `json:"from"`
	Edition string `json:"edition"`
	Base    string `json:"base"`
	Files   []File `json:"files"`
	Done    int    `json:"done"`
	Message string `json:"message,omitempty"`
	At      int64  `json:"at"`
}

var mu sync.Mutex // one upgrade at a time per segapd

func (o *Options) fetchPath() string { return o.Paths.Work + "/fetch.json" }

func (o *Options) save(s system.System, f *Fetch) {
	f.At = o.now().Unix()
	data, _ := json.Marshal(f)
	_ = s.MkdirAll(o.Paths.Work)
	_ = s.WriteFile(o.fetchPath(), data)
}

// fetching reports whether a fetch is in progress (fetch.json says so and is fresh: a segapd restarted mid-fetch
// left it behind).
func (o *Options) fetching(s system.System) bool {
	data, err := s.ReadFile(o.fetchPath())
	if err != nil {
		return false
	}
	var f Fetch
	return json.Unmarshal(data, &f) == nil && f.Phase == "fetching" && o.now().Unix()-f.At < 15*60
}

// Start checks an upgrade to version (from base, default the GitHub release) and starts it in the background: the
// answer is the plan; Status follows it.
func Start(s system.System, o Options, version, base string) (*Fetch, error) {
	if o.Elsewhere != nil {
		return o.Elsewhere.Start(version, base)
	}
	mu.Lock()
	defer mu.Unlock()
	version = strings.TrimSpace(version)
	if !VersionRE.MatchString(version) {
		return nil, errors.New("version must look like 0.6.0-1")
	}
	ed := o.edition(s)
	switch {
	case o.Files != nil, ed == "full", ed == "launcher":
	case ed == "lite":
		return nil, errors.New("this router runs segap-lite: upgrade it with the installer (sh install.sh) or opkg")
	default:
		return nil, errors.New("SegAP is not installed with opkg here")
	}
	if version == o.Current {
		return nil, fmt.Errorf("SegAP %s is installed already", version)
	}
	if upgrade.Running(s, o.Paths) || o.fetching(s) {
		return nil, errors.New("an upgrade is running already")
	}
	if o.Files == nil && ((ed == "full" && !FullArch(o.Arch)) || (ed == "launcher" && !LauncherArch(o.Arch))) {
		return nil, fmt.Errorf("there is no full edition for %q", o.Arch)
	}
	if base = strings.TrimRight(strings.TrimSpace(base), "/"); base == "" {
		base = o.base(version)
	}
	if u, err := url.Parse(base); err != nil || u.Scheme != "https" || u.Host == "" {
		return nil, errors.New("the release's address must be https://…")
	}
	tmp := o.Paths.Work + "/dl"
	f := &Fetch{Phase: "fetching", Version: version, From: o.Current, Edition: ed, Base: base}
	add := func(name, role, dest string) { f.Files = append(f.Files, File{Name: name, Role: role, Dest: dest}) }
	if o.Files != nil {
		f.Files = append(f.Files, o.Files(version)...)
	} else if ed == "full" {
		add("segap_"+version+"_"+o.Arch+".ipk", "main", tmp)
		if installedVersion(s, o.Paths.Info, "luci-app-segap") != "" {
			add("luci-app-segap_"+version+"_all.ipk", "luci", tmp)
		}
	} else {
		if o.Storage == "" {
			return nil, errors.New("can't find SegAP storage (the launcher's segapd runs from <storage>/segap/bin)")
		}
		add("segap-launcher_"+version+"_all.ipk", "main", tmp)
		add("segapd-"+BinArch(o.Arch)+"-unpacked", "bin", o.Storage+"/bin")
		if _, err := s.ReadFile(o.Storage + "/luci/version"); err == nil || installedVersion(s, o.Paths.Info, "luci-app-segap") != "" {
			add("luci-app-segap_"+version+"_all.ipk", "luci", o.Storage+"/pkg")
		}
	}
	if o.Files == nil && installedVersion(s, o.Paths.Info, "segap-gl-ui") != "" {
		add("segap-gl-ui_"+version+"_all.ipk", "gl", tmp)
	}
	for _, p := range []string{"result.json", "log"} {
		_ = s.Remove(o.Paths.Work + "/" + p)
	}
	o.save(s, f)
	plan := *f
	plan.Files = append([]File(nil), f.Files...)
	go o.run(s, f)
	return &plan, nil
}

func (o *Options) fail(s system.System, f *Fetch, format string, a ...any) {
	f.Phase = "failed"
	f.Message = fmt.Sprintf(format, a...)
	o.save(s, f)
}

func (o *Options) run(s system.System, f *Fetch) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
	defer cancel()
	sums, err := o.sums(ctx, f.Base)
	if err != nil {
		o.fail(s, f, "%v", err)
		return
	}
	for i := range f.Files {
		file := &f.Files[i]
		sum, ok := sums[file.Name]
		if !ok {
			o.fail(s, f, "%s is not in the release's SHA256SUMS (%s)", file.Name, f.Base)
			return
		}
		file.SHA256 = sum
		limit := int64(maxIPK)
		if file.Role == "bin" || o.Files != nil {
			limit = maxBin
		}
		dest := file.Dest + "/" + file.Name
		if file.Role == "bin" && o.Files == nil {
			dest = file.Dest + "/segapd.new"
		}
		if err := o.download(ctx, f.Base+"/"+url.PathEscape(file.Name), dest, sum, limit); err != nil {
			o.fail(s, f, "%s: %v", file.Name, err)
			o.cleanup(f)
			return
		}
		file.Dest = dest
		f.Done = i + 1
		o.save(s, f)
	}
	launch := o.launch
	if o.Launch != nil {
		launch = o.Launch
	} else if o.Files != nil {
		launch = func(system.System, *Fetch) error { return errors.New("nothing installs these files") }
	}
	if err := launch(s, f); err != nil {
		o.fail(s, f, "%v", err)
		o.cleanup(f)
		return
	}
	f.Phase = "started"
	o.save(s, f)
}

func (o *Options) cleanup(f *Fetch) {
	for _, file := range f.Files {
		if o.Files != nil {
			if path.Base(file.Dest) == file.Name { // downloaded: else it is still the folder
				_ = os.Remove(file.Dest)
			}
			continue
		}
		if strings.HasSuffix(file.Dest, "/segapd.new") || strings.HasSuffix(file.Dest, ".ipk") && strings.Contains(file.Dest, "/dl/") {
			_ = os.Remove(file.Dest)
		}
	}
}

// FetchFile downloads one file of a release to dest, checked against the release's SHA256SUMS.
func (o Options) FetchFile(ctx context.Context, version, name, dest string) error {
	if !VersionRE.MatchString(version) {
		return errors.New("version must look like 0.6.0-1")
	}
	base := o.base(version)
	sums, err := o.sums(ctx, base)
	if err != nil {
		return err
	}
	sum, ok := sums[name]
	if !ok {
		return fmt.Errorf("%s is not in the release's SHA256SUMS (%s)", name, base)
	}
	return o.download(ctx, base+"/"+url.PathEscape(name), dest, sum, maxBin)
}

// sums reads the release's SHA256SUMS ("<hex>  <name>" lines).
func (o *Options) sums(ctx context.Context, base string) (map[string]string, error) {
	resp, err := o.getter().get(ctx, base+"/SHA256SUMS", "*/*")
	if err != nil {
		return nil, fmt.Errorf("can't reach the release (%v)", err)
	}
	defer resp.Close()
	if resp.Code != 200 {
		return nil, fmt.Errorf("the release's SHA256SUMS answered HTTP %d (%s)", resp.Code, base)
	}
	out := map[string]string{}
	sc := bufio.NewScanner(io.LimitReader(resp.Body, maxSums))
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) == 2 && hexRE.MatchString(strings.ToLower(fields[0])) {
			out[strings.TrimPrefix(fields[1], "*")] = strings.ToLower(fields[0])
		}
	}
	if len(out) == 0 {
		return nil, errors.New("the release's SHA256SUMS lists no file")
	}
	return out, nil
}

// download writes url to dest (through dest.part), checked against sum.
func (o *Options) download(ctx context.Context, src, dest, sum string, limit int64) error {
	if err := os.MkdirAll(path.Dir(dest), 0o755); err != nil {
		return err
	}
	resp, err := o.getter().get(ctx, src, "*/*")
	if err != nil {
		return fmt.Errorf("download failed (%v)", err)
	}
	defer resp.Close()
	if resp.Code != 200 {
		return fmt.Errorf("download answered HTTP %d", resp.Code)
	}
	if resp.Length > limit {
		return fmt.Errorf("too large (%d bytes)", resp.Length)
	}
	part := dest + ".part"
	out, err := os.OpenFile(part, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, h), io.LimitReader(resp.Body, limit+1))
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > limit {
		err = fmt.Errorf("too large (more than %d bytes)", limit)
	}
	if err == nil && resp.Length >= 0 && n != resp.Length {
		err = fmt.Errorf("cut short (%d of %d bytes)", n, resp.Length)
	}
	if err == nil && hex.EncodeToString(h.Sum(nil)) != sum {
		err = errors.New("wrong SHA-256 (a broken download, or not the release's file)")
	}
	if err != nil {
		_ = os.Remove(part)
		return err
	}
	return os.Rename(part, dest)
}

func (f *Fetch) file(role string) string {
	for _, x := range f.Files {
		if x.Role == role {
			return x.Dest
		}
	}
	return ""
}

// launch hands the checked files to the runner of the edition.
func (o *Options) launch(s system.System, f *Fetch) error {
	extras := []string{}
	if x := f.file("luci"); x != "" && f.Edition == "full" {
		extras = append(extras, x)
	}
	if x := f.file("gl"); x != "" {
		extras = append(extras, x)
	}
	if f.Edition == "full" {
		pl, err := upgrade.Check(s, o.Paths, f.file("main"))
		if err != nil {
			return err
		}
		pl.Extras = extras
		return upgrade.Start(s, o.Paths, pl)
	}
	script := o.Paths.Work + "/launcher.sh"
	if err := s.WriteFile(script, []byte(launcherRunner)); err != nil {
		return err
	}
	_, err := s.Spawn("sh", "-c", `exec sh "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$8" </dev/null >/dev/null 2>&1`, "sh", script,
		o.Paths.Work, o.Storage, f.From, f.Version, f.file("bin"), f.file("main"), f.file("luci")+" "+f.file("gl"))
	return err
}

// Status is the upgrade's state: the fetch (when there was one) and the runner's (running, result, log).
func Status(s system.System, o Options) map[string]any {
	if o.Elsewhere != nil {
		st, err := o.Elsewhere.Status()
		if err != nil {
			return map[string]any{"running": false, "current": o.Current, "edition": o.edition(s), "error": err.Error()}
		}
		return st
	}
	st := upgrade.GetStatus(s, o.Paths)
	out := map[string]any{"running": st.Running || o.fetching(s), "current": o.Current, "edition": o.edition(s)}
	if data, err := s.ReadFile(o.fetchPath()); err == nil && json.Valid(data) {
		out["fetch"] = json.RawMessage(data)
	}
	if st.Result != nil {
		out["result"] = st.Result
	}
	if len(st.Log) > 0 {
		out["log"] = st.Log
	}
	return out
}

// FullArch: segap_<version>_<arch>.ipk, the full edition on flash, is built for arch.
func FullArch(arch string) bool { return arch == "mipsel_24kc" || arch == "mips_24kc" }

// LauncherArch: a segapd is built for arch that the launcher (an all package) runs from storage: the MIPS ones, and
// every aarch64_* router (OpenWrt's aarch64_cortex-a53, GL's aarch64_cortex-a53_neon-vfpv4, …) with the one static
// arm64 build.
func LauncherArch(arch string) bool { return FullArch(arch) || strings.HasPrefix(arch, "aarch64") }

// BinArch is the architecture in the name of the release's segapd-<arch>-unpacked for arch.
func BinArch(arch string) string {
	if strings.HasPrefix(arch, "aarch64") {
		return "aarch64"
	}
	return arch
}
