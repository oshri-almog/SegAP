package remoteup

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/upgrade"
)

func sum(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

// release serves a release folder: files plus SHA256SUMS (bad names get a wrong sum).
func release(t *testing.T, files map[string][]byte, bad ...string) *httptest.Server {
	t.Helper()
	var sums strings.Builder
	for name, data := range files {
		s := sum(data)
		for _, b := range bad {
			if b == name {
				s = sum([]byte("other"))
			}
		}
		fmt.Fprintf(&sums, "%s  %s\n", s, name)
	}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/redir/") {
			http.Redirect(w, r, "/rel/"+strings.TrimPrefix(r.URL.Path, "/redir/")+"?X-Amz-Signature=abc", http.StatusFound)
			return
		}
		name := strings.TrimPrefix(r.URL.Path, "/rel/")
		if name == "SHA256SUMS" {
			w.(http.Flusher).Flush() // chunked: no Content-Length
			_, _ = w.Write([]byte(sums.String()))
			return
		}
		if r.URL.Path == "/api/releases" {
			_, _ = w.Write([]byte(`[{"tag_name":"openwrt-v0.5.0-1","name":"0.5.0","published_at":"2026-12-22T00:00:00Z"},
				{"tag_name":"v1.4","name":"app"},{"tag_name":"openwrt-v0.6.0-1","name":"0.6.0","prerelease":true},
				{"tag_name":"openwrt-v0.6.1-1","draft":true},{"tag_name":"openwrt-vbad"}]`))
			return
		}
		data, ok := files[name]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(data)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func opts(t *testing.T, srv *httptest.Server, arch string) Options {
	work := t.TempDir()
	return Options{Paths: upgrade.Paths{Work: work, Info: "/usr/lib/opkg/info", Overlay: "/overlay", Tmp: "/tmp"},
		Arch: arch, Current: "0.5.0-1", TLS: srv.Client().Transport.(*http.Transport).TLSClientConfig, BaseURL: func(string) string { return srv.URL + "/rel" },
		ReleasesURL: srv.URL + "/api/releases"}
}

func installed(f *system.Fake, pkgs ...string) {
	for _, p := range pkgs {
		f.Files["/usr/lib/opkg/info/"+p+".control"] = []byte("Package: " + p + "\nVersion: 0.5.0-1\n")
	}
}

// wait polls the fetch until it is over.
func wait(t *testing.T, s system.System, o Options) Fetch {
	t.Helper()
	for i := 0; i < 200; i++ {
		var f Fetch
		data, _ := s.ReadFile(o.fetchPath())
		if json.Unmarshal(data, &f) == nil && f.Phase != "fetching" {
			return f
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("the fetch didn't end")
	return Fetch{}
}

func TestNewer(t *testing.T) {
	for _, c := range [][3]string{{"0.6.0-1", "0.5.0-12", "true"}, {"0.5.0-12", "0.5.0-2", "true"}, {"0.5.0-1", "0.5.0-1", "false"},
		{"0.5.0-1", "0.5.1-1", "false"}, {"1.0.0-1", "0.9.9-9", "true"}} {
		if got := fmt.Sprint(Newer(c[0], c[1])); got != c[2] {
			t.Errorf("Newer(%s, %s) = %s", c[0], c[1], got)
		}
	}
}

func TestReleases(t *testing.T) {
	srv := release(t, map[string][]byte{})
	f := system.NewFake()
	installed(f, "segap")
	res, err := Releases(t.Context(), f, opts(t, srv, "mipsel_24kc"))
	if err != nil {
		t.Fatal(err)
	}
	rel := res["releases"].([]Release)
	if len(rel) != 2 || rel[0].Version != "0.6.0-1" || !rel[0].Prerelease || rel[1].Version != "0.5.0-1" {
		t.Fatalf("releases %+v", rel)
	}
	if res["newer"] != "0.6.0-1" || res["edition"] != "full" || res["current"] != "0.5.0-1" {
		t.Fatalf("res %+v", res)
	}
}

func TestStartRefusals(t *testing.T) {
	srv := release(t, map[string][]byte{})
	f := system.NewFake()
	o := opts(t, srv, "mipsel_24kc")
	for _, c := range []struct{ name, version, base, want string }{
		{"no SegAP", "0.6.0-1", "", "not installed"},
	} {
		if _, err := Start(f, o, c.version, c.base); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", c.name, err)
		}
	}
	installed(f, "segap-lite")
	if _, err := Start(f, o, "0.6.0-1", ""); err == nil || !strings.Contains(err.Error(), "segap-lite") {
		t.Errorf("lite: %v", err)
	}
	delete(f.Files, "/usr/lib/opkg/info/segap-lite.control")
	installed(f, "segap")
	for _, c := range []struct{ version, base, want string }{
		{"0.6", "", "look like"},
		{"0.5.0-1", "", "installed already"},
		{"0.6.0-1", "http://example.com/rel", "https"},
	} {
		if _, err := Start(f, o, c.version, c.base); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s %s: %v", c.version, c.base, err)
		}
	}
	o.Arch = "aarch64_cortex-a53"
	if _, err := Start(f, o, "0.6.0-1", ""); err == nil || !strings.Contains(err.Error(), "no full edition") {
		t.Errorf("arch: %v", err)
	}
	o.Arch = "mips_24kc"
	installed(f, "segap-launcher")
	delete(f.Files, "/usr/lib/opkg/info/segap.control")
	if _, err := Start(f, o, "0.6.0-1", ""); err == nil || !strings.Contains(err.Error(), "storage") {
		t.Errorf("launcher without storage: %v", err)
	}
}

func TestFullEditionFetchesAndChecks(t *testing.T) {
	main, luci, gl := []byte("segap 0.6.0-1 ipk"), []byte("luci ipk"), []byte("gl ipk")
	srv := release(t, map[string][]byte{"segap_0.6.0-1_mipsel_24kc.ipk": main, "luci-app-segap_0.6.0-1_all.ipk": luci,
		"segap-gl-ui_0.6.0-1_all.ipk": gl, "segap_0.6.0-1_mips_24kc.ipk": []byte("other arch")})
	f := system.NewFake()
	installed(f, "segap", "luci-app-segap", "segap-gl-ui")
	o := opts(t, srv, "mipsel_24kc")
	var mu sync.Mutex
	var launched *Fetch
	o.Launch = func(s system.System, fe *Fetch) error {
		mu.Lock()
		defer mu.Unlock()
		cp := *fe
		launched = &cp
		return nil
	}
	plan, err := Start(f, o, "0.6.0-1", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Files) != 3 || plan.Files[0].Role != "main" || plan.Files[1].Role != "luci" || plan.Files[2].Role != "gl" || plan.Edition != "full" {
		t.Fatalf("plan %+v", plan)
	}
	if _, err := Start(f, o, "0.6.0-1", ""); err == nil || !strings.Contains(err.Error(), "running") {
		t.Errorf("second start: %v", err)
	}
	got := wait(t, f, o)
	if got.Phase != "started" || got.Done != 3 {
		t.Fatalf("fetch %+v", got)
	}
	mu.Lock()
	defer mu.Unlock()
	for _, x := range launched.Files {
		data, err := os.ReadFile(x.Dest)
		if err != nil || sum(data) != x.SHA256 {
			t.Errorf("%s at %s: %v", x.Name, x.Dest, err)
		}
	}
	st := Status(f, o)
	if st["running"] != false || st["fetch"] == nil {
		t.Errorf("status %+v", st)
	}
}

func TestWrongChecksumStops(t *testing.T) {
	srv := release(t, map[string][]byte{"segap_0.6.0-1_mipsel_24kc.ipk": []byte("tampered")}, "segap_0.6.0-1_mipsel_24kc.ipk")
	f := system.NewFake()
	installed(f, "segap")
	o := opts(t, srv, "mipsel_24kc")
	o.Launch = func(system.System, *Fetch) error { t.Error("launched a file with a wrong checksum"); return nil }
	if _, err := Start(f, o, "0.6.0-1", ""); err != nil {
		t.Fatal(err)
	}
	got := wait(t, f, o)
	if got.Phase != "failed" || !strings.Contains(got.Message, "SHA-256") {
		t.Fatalf("fetch %+v", got)
	}
	if _, err := os.Stat(o.Paths.Work + "/dl/segap_0.6.0-1_mipsel_24kc.ipk"); err == nil {
		t.Error("the bad file was kept")
	}
	// a file missing from SHA256SUMS
	srv2 := release(t, map[string][]byte{"other.ipk": []byte("x")})
	o2 := opts(t, srv2, "mipsel_24kc")
	if _, err := Start(f, o2, "0.6.0-1", ""); err != nil {
		t.Fatal(err)
	}
	if got := wait(t, f, o2); got.Phase != "failed" || !strings.Contains(got.Message, "not in the release") {
		t.Fatalf("fetch %+v", got)
	}
}

func TestLauncherEdition(t *testing.T) {
	bin, ipk, luci := []byte("segapd 0.6.0-1 binary"), []byte("launcher ipk"), []byte("luci ipk")
	srv := release(t, map[string][]byte{"segap-launcher_0.6.0-1_all.ipk": ipk, "segapd-mips_24kc-unpacked": bin,
		"luci-app-segap_0.6.0-1_all.ipk": luci})
	f := system.NewFake()
	installed(f, "segap-launcher")
	o := opts(t, srv, "mips_24kc")
	o.Storage = t.TempDir() + "/segap"
	f.Files[o.Storage+"/luci/version"] = []byte("0.5.0-1\n")
	plan, err := Start(f, o, "0.6.0-1", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Files) != 3 || plan.Files[1].Role != "bin" || plan.Files[2].Role != "luci" {
		t.Fatalf("plan %+v", plan)
	}
	got := wait(t, f, o)
	if got.Phase != "started" {
		t.Fatalf("fetch %+v", got)
	}
	if data, err := os.ReadFile(o.Storage + "/bin/segapd.new"); err != nil || string(data) != string(bin) {
		t.Fatalf("segapd.new: %v", err)
	}
	if data, err := os.ReadFile(o.Storage + "/pkg/luci-app-segap_0.6.0-1_all.ipk"); err != nil || string(data) != string(luci) {
		t.Fatalf("luci on storage: %v", err)
	}
	if !f.HasCall("sh -c") || !strings.Contains(strings.Join(f.Calls, "\n"), o.Storage+"/bin/segapd.new") {
		t.Fatalf("runner not started: %v", f.Calls)
	}
	if string(f.Files[o.Paths.Work+"/launcher.sh"]) != launcherRunner {
		t.Error("launcher.sh not written")
	}
}

func TestRedirectsAreFollowed(t *testing.T) {
	main := []byte(strings.Repeat("segap 0.6.0-1 ipk ", 4000)) // more than one TLS record
	srv := release(t, map[string][]byte{"segap_0.6.0-1_mipsel_24kc.ipk": main})
	f := system.NewFake()
	installed(f, "segap")
	o := opts(t, srv, "mipsel_24kc")
	o.BaseURL = func(string) string { return srv.URL + "/redir" }
	var got string
	o.Launch = func(s system.System, fe *Fetch) error { got = fe.file("main"); return nil }
	if _, err := Start(f, o, "0.6.0-1", ""); err != nil {
		t.Fatal(err)
	}
	if fe := wait(t, f, o); fe.Phase != "started" {
		t.Fatalf("fetch %+v", fe)
	}
	if data, err := os.ReadFile(got); err != nil || string(data) != string(main) {
		t.Fatalf("file: %v", err)
	}
}

func TestLauncherEditionOnAarch64(t *testing.T) {
	// A GL-AXT1800 (GL's aarch64_cortex-a53_neon-vfpv4): the launcher gets the one arm64 segapd; the full edition
	// on flash isn't built for it.
	bin := []byte("segapd 0.6.0-1 arm64")
	srv := release(t, map[string][]byte{"segap-launcher_0.6.0-1_all.ipk": []byte("launcher ipk"), "segapd-aarch64-unpacked": bin})
	f := system.NewFake()
	installed(f, "segap-launcher")
	o := opts(t, srv, "aarch64_cortex-a53_neon-vfpv4")
	o.Storage = t.TempDir() + "/segap"
	plan, err := Start(f, o, "0.6.0-1", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Files) != 2 || plan.Files[1].Name != "segapd-aarch64-unpacked" || plan.Files[1].Role != "bin" {
		t.Fatalf("plan %+v", plan)
	}
	if got := wait(t, f, o); got.Phase != "started" {
		t.Fatalf("fetch %+v", got)
	}
	if data, err := os.ReadFile(o.Storage + "/bin/segapd.new"); err != nil || string(data) != string(bin) {
		t.Fatalf("segapd.new: %v", err)
	}
	if BinArch("mipsel_24kc") != "mipsel_24kc" || !LauncherArch("aarch64_cortex-a53") || FullArch("aarch64_cortex-a53") || LauncherArch("arm_cortex-a7") {
		t.Error("arches")
	}
}
