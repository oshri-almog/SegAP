package debup

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"strings"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/daemon"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/remoteup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/upgrade"
)

const current = "0.9.3-1"

func sum(data string) string { h := sha256.Sum256([]byte(data)); return hex.EncodeToString(h[:]) }

// box is a made-up device with SegAP 0.9.3-1, and a release server. A "package" is a text: "segap <version> <arch>".
type box struct {
	t       *testing.T
	sys     *system.Fake
	o       remoteup.Options
	keep    string
	release map[string]string // path on the server -> content
	asked   []string
	freeKB  string
	dpkg    string // what dpkg-query says
	service string // what systemctl is-active says
}

func newBox(t *testing.T) *box {
	b := &box{t: t, sys: system.NewFake(), keep: t.TempDir(), release: map[string]string{}, freeKB: "900000", dpkg: "ii " + current, service: "active\n"}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b.asked = append(b.asked, r.URL.Path)
		data, ok := b.release[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(data))
	}))
	t.Cleanup(srv.Close)
	u := &upgrader{arch: "arm64", keepDir: b.keep}
	work := t.TempDir()
	b.o = u.options(remoteup.Options{Paths: upgrade.Paths{Work: work, Tmp: work}, Current: current, TagPrefix: TagPrefix,
		BaseURL: func(v string) string { return srv.URL + "/" + TagPrefix + v },
		TLS:     srv.Client().Transport.(*http.Transport).TLSClientConfig})
	b.sys.OnQuery = func(argv []string) (string, bool) {
		switch argv[0] {
		case "dpkg-deb":
			f := strings.Fields(b.read(argv[2]))
			if argv[1] == "--contents" {
				return "", true
			}
			if len(f) < 3 {
				return "", true
			}
			return fmt.Sprintf("Package: %s\nVersion: %s\nArchitecture: %s\nInstalled-Size: 20000\n", f[0], f[1], f[2]), true
		case "dpkg-query":
			return b.dpkg, true
		case "systemctl":
			return b.service, true
		case "df":
			return "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 9 9 " + b.freeKB + " 1% /\n", true
		}
		return "", false
	}
	return b
}

func (b *box) read(file string) string {
	data, err := os.ReadFile(file)
	if err != nil {
		b.t.Fatal(err)
	}
	return string(data)
}

// publish puts version in the releases.
func (b *box) publish(version, content string) {
	dir := "/" + TagPrefix + version + "/"
	b.release[dir+Package(version, "arm64")] = content
	b.release[dir+"SHA256SUMS"] = sum(content) + "  " + Package(version, "arm64") + "\n"
}

func (b *box) keepPackage(content string) string {
	file := b.keep + "/" + Package(current, "arm64")
	if err := os.WriteFile(file, []byte(content), 0o600); err != nil {
		b.t.Fatal(err)
	}
	return file
}

// upgrade runs one to its end or to the start of the unit, and returns fetch.json.
func (b *box) upgrade(version, base string) remoteup.Fetch {
	b.t.Helper()
	if _, err := remoteup.Start(b.sys, b.o, version, base); err != nil {
		b.t.Fatal(err)
	}
	for range 500 {
		var f remoteup.Fetch
		data, _ := b.sys.ReadFile(b.o.Paths.Work + "/fetch.json")
		if json.Unmarshal(data, &f) == nil && f.Phase != "fetching" {
			return f
		}
		time.Sleep(10 * time.Millisecond)
	}
	b.t.Fatal("it doesn't end")
	return remoteup.Fetch{}
}

func (b *box) plan() string {
	data, err := b.sys.ReadFile(b.o.Paths.Work + "/plan")
	if err != nil {
		return ""
	}
	return string(data)
}

func TestUpgrade(t *testing.T) {
	b := newBox(t)
	b.publish("0.9.4-1", "segap 0.9.4-1 arm64")
	kept := b.keepPackage("segap 0.9.3-1 arm64")
	if f := b.upgrade("0.9.4-1", ""); f.Phase != "started" {
		t.Fatalf("%+v", f)
	}
	work := b.o.Paths.Work
	want := "from=0.9.3-1\nto=0.9.4-1\nnew=" + work + "/dl/segap_0.9.4-1_arm64.deb\nkept=" + kept +
		"\nnewsum=" + sum("segap 0.9.4-1 arm64") + "\nkeptsum=" + sum("segap 0.9.3-1 arm64") + "\nactive=1\n"
	if b.plan() != want {
		t.Errorf("plan:\n%swant:\n%s", b.plan(), want)
	}
	// The packages and the script are on the card before the plan, and the plan before the start: a power cut finds nothing
	// or all of it. The mark "it runs" (pid) comes after the plan: without one nothing would ever take it away.
	order := []string{"cat > " + work + "/run.sh", "\nsync " + work + "/dl/", work + "/run.sh " + work + "\n", "> " + work + "/plan",
		"\nsync " + work + "/plan " + work + "\n", "> " + work + "/pid", "systemctl start --no-block segap-upgrade.service"}
	calls := strings.Join(b.sys.Calls, "\n")
	at := 0
	for _, c := range order {
		i := strings.Index(calls[at:], c)
		if i < 0 {
			t.Fatalf("%q is missing or too early in:\n%s", c, calls)
		}
		at += i
	}
	if st := remoteup.Status(running{b.sys}, b.o); st["running"] != true {
		t.Errorf("between the start and the script's first line the upgrade doesn't look running: %v", st)
	}
	for _, p := range b.asked {
		if strings.Contains(p, current) {
			t.Errorf("the running version was downloaded although its package is kept")
		}
	}
}

// running has a process 1, as every real system.
type running struct{ *system.Fake }

func (r running) ReadFile(p string) ([]byte, error) {
	if p == "/proc/1/cmdline" {
		return []byte("init"), nil
	}
	return r.Fake.ReadFile(p)
}

func TestStoppedServiceIsNotStarted(t *testing.T) {
	b := newBox(t)
	b.service = "inactive\n"
	b.publish("0.9.4-1", "segap 0.9.4-1 arm64")
	b.keepPackage("segap 0.9.3-1 arm64")
	if b.upgrade("0.9.4-1", ""); !strings.Contains(b.plan(), "\nactive=0\n") {
		t.Errorf("%s", b.plan())
	}
}

// Without the running version's package there is no way back: it is downloaded, or there is no upgrade.
func TestKeptPackage(t *testing.T) {
	for _, c := range []struct {
		name, kept, released, phase string
	}{
		{"none, but released", "", "segap 0.9.3-1 arm64", "started"},
		{"another version's, but released", "segap 0.9.2-1 arm64", "segap 0.9.3-1 arm64", "started"},
		{"none anywhere", "", "", "failed"},
		{"the release's is something else", "", "segap 0.9.3-1 amd64", "failed"},
	} {
		b := newBox(t)
		b.publish("0.9.4-1", "segap 0.9.4-1 arm64")
		if c.kept != "" {
			b.keepPackage(c.kept)
		} else {
			b.sys.Queries = map[string]string{}
			inner := b.sys.OnQuery
			b.sys.OnQuery = func(argv []string) (string, bool) {
				if argv[0] == "dpkg-deb" {
					if _, err := os.Stat(argv[2]); err != nil {
						return "", true // as good as an error: no field fits
					}
				}
				return inner(argv)
			}
		}
		if c.released != "" {
			b.publish(current, c.released)
		}
		f := b.upgrade("0.9.4-1", "")
		if f.Phase != c.phase || (c.phase == "failed") != (b.plan() == "") {
			t.Errorf("%s: %+v, plan %q", c.name, f, b.plan())
		}
		if c.phase == "failed" && !strings.Contains(f.Message, "way back") {
			t.Errorf("%s: %s", c.name, f.Message)
		}
	}
}

func TestRefused(t *testing.T) {
	for _, c := range []struct {
		name, version, want string
		set                 func(b *box) (base string)
	}{
		{"an older version", "0.9.2-9", "older", func(b *box) string { return "" }},
		{"another address", "0.9.4-1", "own releases", func(b *box) string {
			return strings.Replace(b.o.BaseURL("0.9.4-1"), TagPrefix, "other/", 1)
		}},
		{"another version in the package", "0.9.4-1", "holds segap 0.9.5-1", func(b *box) string {
			b.publish("0.9.4-1", "segap 0.9.5-1 arm64")
			return ""
		}},
		{"another package", "0.9.4-1", "holds hello", func(b *box) string { b.publish("0.9.4-1", "hello 0.9.4-1 arm64"); return "" }},
		{"another architecture", "0.9.4-1", "for amd64", func(b *box) string { b.publish("0.9.4-1", "segap 0.9.4-1 amd64"); return "" }},
		{"a wrong sum", "0.9.4-1", "SHA-256", func(b *box) string {
			b.release["/linux-v0.9.4-1/segap_0.9.4-1_arm64.deb"] = "segap 0.9.4-1 arm64 (changed)"
			return ""
		}},
		{"a full card", "0.9.4-1", "not enough room", func(b *box) string { b.freeKB = "30000"; return "" }},
		{"another version installed than running", "0.9.4-1", "no SegAP is installed", func(b *box) string { b.dpkg = "iU 0.9.4-1"; return "" }},
	} {
		b := newBox(t)
		b.publish(c.version, "segap "+c.version+" arm64")
		b.keepPackage("segap 0.9.3-1 arm64")
		base := c.set(b)
		if strings.Contains(base, "other/") {
			for p, data := range b.release {
				b.release[strings.Replace(p, "/"+TagPrefix, "/other/", 1)] = data
			}
		}
		f := b.upgrade(c.version, base)
		if f.Phase != "failed" || !strings.Contains(f.Message, c.want) {
			t.Errorf("%s: %+v", c.name, f)
		}
		if b.plan() != "" || strings.Contains(strings.Join(b.sys.Calls, "\n"), "systemctl start") {
			t.Errorf("%s: something was started", c.name)
		}
		if _, err := os.Stat(b.o.Paths.Work + "/dl/" + Package(c.version, "arm64")); err == nil {
			t.Errorf("%s: the download is still there", c.name)
		}
	}
}

// The plan can't be written (a full card): nothing may look like a running upgrade.
func TestPlanCannotBeWritten(t *testing.T) {
	b := newBox(t)
	b.publish("0.9.4-1", "segap 0.9.4-1 arm64")
	b.keepPackage("segap 0.9.3-1 arm64")
	b.sys.Fail["sync "+b.o.Paths.Work+"/plan"] = errors.New("no space left on device")
	f := b.upgrade("0.9.4-1", "")
	if f.Phase != "failed" || b.plan() != "" {
		t.Errorf("%+v, plan %q", f, b.plan())
	}
	if st := remoteup.Status(running{b.sys}, b.o); st["running"] != false {
		t.Errorf("%v", st)
	}
}

// If the unit can't be started, the next boot must not begin the upgrade by itself.
func TestStartFails(t *testing.T) {
	b := newBox(t)
	b.publish("0.9.4-1", "segap 0.9.4-1 arm64")
	b.keepPackage("segap 0.9.3-1 arm64")
	b.sys.Fail["systemctl start"] = errors.New("no such unit")
	f := b.upgrade("0.9.4-1", "")
	if f.Phase != "failed" || b.plan() != "" {
		t.Errorf("%+v, plan %q", f, b.plan())
	}
	if st := remoteup.Status(running{b.sys}, b.o); st["running"] != false {
		t.Errorf("%v", st)
	}
}

func TestExtra(t *testing.T) {
	for _, c := range []struct{ method, params, want string }{
		{"upgrade", `{"ipk":"/tmp/x.ipk"}`, "Debian package"},
		{"upgrade_release", `{"version":"0.9.2-1"}`, "older"},
		{"upgrade_release", `{"version":"0.9.4-1","base":"https://example.com/x"}`, "own releases"},
		{"upgrade_release", `{"version":"0.9.4-1"}`, ""},
		{"upgrade_release", `{"version":"0.9.4-1","base":"` + releaseURL("0.9.4-1") + `/"}`, ""},
		{"upgrade_release", `{"version":"nonsense"}`, ""}, // remoteup says what is wrong
		{"upgrade_status", ``, ""},
		{"status", ``, ""},
	} {
		_, ok, err := Extra(current, c.method, json.RawMessage(c.params))
		if ok != (c.want != "") || c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want)) {
			t.Errorf("%s %s: %v %v", c.method, c.params, ok, err)
		}
	}
}

// The real options: SegAP's own release and folders of root's.
func TestOptions(t *testing.T) {
	o := Options(system.NewFake(), current)
	if got := o.BaseURL("0.9.4-1"); got != "https://github.com/oshri-almog/SegAP/releases/download/linux-v0.9.4-1" {
		t.Error(got)
	}
	f := o.Files("0.9.4-1")[0]
	if !strings.HasPrefix(f.Dest, "/var/lib/segap-root/") || path.Ext(f.Name) != ".deb" || o.Edition != "linux" {
		t.Errorf("%+v %s", f, o.Edition)
	}
	// What the daemon asks for the page's upgrade card, before any upgrade.
	res, ok, err := daemon.HandleRelease(system.NewFake(), o, "upgrade_status", nil, false)
	if st, _ := res.(map[string]any); !ok || err != nil || st["running"] != false || st["current"] != current || st["edition"] != "linux" {
		t.Errorf("%v %v %v", res, ok, err)
	}
}
