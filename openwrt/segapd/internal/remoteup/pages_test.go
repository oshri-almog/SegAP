package remoteup

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// pages serves lists of tags as GitHub does, and says which pages were asked for.
func pages(t *testing.T, tags func(page string) []string) (*httptest.Server, *[]string) {
	t.Helper()
	asked := &[]string{}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*asked = append(*asked, r.URL.Query().Get("page"))
		list := tags(r.URL.Query().Get("page"))
		if list == nil {
			http.Error(w, "no", 500)
			return
		}
		var out []map[string]any
		for _, tag := range list {
			out = append(out, map[string]any{"tag_name": tag})
		}
		_ = json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(srv.Close)
	return srv, asked
}

func many(prefix string, n, from int) []string {
	var out []string
	for i := 0; i < n; i++ {
		out = append(out, fmt.Sprintf("%s1.0.%d-1", prefix, from+i))
	}
	return out
}

func list(t *testing.T, o Options) []Release {
	t.Helper()
	res, err := Releases(context.Background(), system.NewFake(), o)
	if err != nil {
		t.Fatal(err)
	}
	return res["releases"].([]Release)
}

func TestReleasesAreReadPageByPage(t *testing.T) {
	// 30 releases of the other family push the router's to the second page.
	srv, asked := pages(t, func(p string) []string {
		switch p {
		case "":
			return many("linux-v", 30, 0)
		case "2":
			return append(many("openwrt-v", 2, 0), "v1.5")
		}
		t.Errorf("page %s", p)
		return nil
	})
	if got := list(t, opts(t, srv, "mips_24kc")); len(got) != 2 || got[0].Version != "1.0.1-1" {
		t.Fatalf("%+v", got)
	}
	if len(*asked) != 2 {
		t.Fatalf("asked %v", *asked)
	}
	o := opts(t, srv, "arm64")
	o.TagPrefix = "linux-v"
	if got := list(t, o); len(got) != 30 || len(*asked) != 3 {
		t.Fatalf("%d releases, asked %v", len(got), *asked)
	}
}

func TestReleasesStopAtFivePagesAndKeepWhatCame(t *testing.T) {
	srv, asked := pages(t, func(p string) []string { return many("linux-v", 30, 0) })
	if got := list(t, opts(t, srv, "mips_24kc")); len(got) != 0 || len(*asked) != 5 {
		t.Fatalf("%d releases, asked %v", len(got), *asked)
	}
	srv, _ = pages(t, func(p string) []string {
		if p != "" {
			return nil // HTTP 500
		}
		return append(many("openwrt-v", 3, 0), many("linux-v", 27, 0)...)
	})
	if got := list(t, opts(t, srv, "mips_24kc")); len(got) != 3 {
		t.Fatalf("%d releases", len(got))
	}
}

func TestAnotherSystemsFilesGoToItsLaunch(t *testing.T) {
	name := "segap_0.6.0-1_arm64.deb"
	srv := release(t, map[string][]byte{name: []byte("package")})
	o := opts(t, srv, "arm64")
	dir := t.TempDir()
	o.Edition, o.TagPrefix = "linux", "linux-v"
	o.Files = func(v string) []File { return []File{{Name: "segap_" + v + "_arm64.deb", Role: "main", Dest: dir}} }
	var got string
	o.Launch = func(s system.System, f *Fetch) error { got = f.Files[0].Dest; return nil }
	s := system.Real{}
	if _, err := Start(s, o, "0.6.0-1", ""); err != nil {
		t.Fatal(err)
	}
	if f := wait(t, s, o); f.Phase != "started" || f.Edition != "linux" {
		t.Fatalf("%+v", f)
	}
	if data, err := os.ReadFile(got); err != nil || string(data) != "package" || got != filepath.ToSlash(filepath.Join(dir, name)) {
		t.Fatalf("%s %v", got, err)
	}
	kept := filepath.Join(t.TempDir(), "kept.deb")
	if err := o.FetchFile(context.Background(), "0.6.0-1", name, kept); err != nil {
		t.Fatal(err)
	}
	if err := o.FetchFile(context.Background(), "0.6.0-1", "other.deb", kept); err == nil {
		t.Fatal("a file that isn't in SHA256SUMS")
	}
}
