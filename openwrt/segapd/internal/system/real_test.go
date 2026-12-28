package system

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestPrivatePathsAreForRootOnly(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no file modes")
	}
	dir := t.TempDir()
	r := Real{Private: []string{dir + "/private/"}, SyncDir: true}
	for name, want := range map[string]os.FileMode{"private/a": 0o600, "other/a": 0o644} {
		p := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := r.WriteFile(p, []byte("x")); err != nil {
			t.Fatal(err)
		}
		st, err := os.Stat(p)
		if err != nil || st.Mode().Perm() != want {
			t.Errorf("%s: %v %v", name, st.Mode(), err)
		}
	}
	if err := syncDir(dir); err != nil {
		t.Error(err)
	}
}
