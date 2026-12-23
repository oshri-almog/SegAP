package remoteup

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// launcherRig runs launcher.sh with a fake init script, opkg and launcher: the storage's segapd answers "version"
// with what it is; the launcher (/usr/sbin/segapd) passes "version" and "luci-install" to it.
type launcherRig struct {
	t                         *testing.T
	root, work, storage, init string
	launcher, new, ipk, luci  string
	env                       []string
}

func newLauncherRig(t *testing.T, newSays string) *launcherRig {
	if runtime.GOOS == "windows" {
		t.Skip("needs a POSIX shell")
	}
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := t.TempDir()
	r := &launcherRig{t: t, root: root, work: filepath.Join(root, "work"), storage: filepath.Join(root, "mnt/segap/segap")}
	write := func(p, data string, mode os.FileMode) {
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(data), mode); err != nil {
			t.Fatal(err)
		}
	}
	r.init, r.launcher = filepath.Join(root, "init"), filepath.Join(root, "usr/sbin/segapd")
	write(r.init, `#!/bin/sh
echo "init $1" >> "$FAKEROOT/calls"
case "$1" in running) [ -f "$FAKEROOT/running" ] ;; start|restart) touch "$FAKEROOT/running" ;; stop) rm -f "$FAKEROOT/running" ;; esac
`, 0o755)
	write(r.launcher, `#!/bin/sh
echo "launcher $*" >> "$FAKEROOT/calls"
exec "$STORAGE/bin/segapd" "$@"
`, 0o755)
	write(filepath.Join(root, "bin/opkg"), `#!/bin/sh
echo "opkg $*" >> "$FAKEROOT/calls"
[ -f "$FAKEROOT/fail-opkg" ] && exit 255
exit 0
`, 0o755)
	write(filepath.Join(r.storage, "bin/segapd"), "#!/bin/sh\n[ \"$1\" = version ] && echo 0.5.0-1\nexit 0\n", 0o755)
	r.new = filepath.Join(r.storage, "bin/segapd.new")
	write(r.new, "#!/bin/sh\n[ \"$1\" = version ] && echo "+newSays+"\nexit 0\n", 0o644)
	r.ipk = filepath.Join(r.work, "dl/segap-launcher_0.6.0-1_all.ipk")
	write(r.ipk, "ipk", 0o644)
	r.luci = filepath.Join(r.storage, "pkg/luci-app-segap_0.6.0-1_all.ipk")
	write(r.luci, "ipk", 0o644)
	write(filepath.Join(root, "running"), "", 0o644)
	_ = os.MkdirAll(r.work, 0o755)
	r.env = append(os.Environ(), "FAKEROOT="+root, "STORAGE="+r.storage, "SEGAP_INIT="+r.init, "SEGAP_BIN="+r.launcher,
		"PATH="+filepath.Join(root, "bin")+":"+os.Getenv("PATH"))
	return r
}

type launcherResult struct {
	OK, RolledBack, WasRunning, Running bool
	From, To, Installed, Message        string
}

func (r *launcherRig) run() (launcherResult, string) {
	r.t.Helper()
	script := filepath.Join(r.work, "launcher.sh")
	if err := os.WriteFile(script, []byte(launcherRunner), 0o755); err != nil {
		r.t.Fatal(err)
	}
	cmd := exec.Command("sh", script, r.work, r.storage, "0.5.0-1", "0.6.0-1", r.new, r.ipk, r.luci+" ")
	cmd.Env = r.env
	if out, err := cmd.CombinedOutput(); err != nil {
		r.t.Fatalf("%v: %s", err, out)
	}
	data, err := os.ReadFile(filepath.Join(r.work, "result.json"))
	if err != nil {
		r.t.Fatal(err)
	}
	var res launcherResult
	if err := json.Unmarshal(data, &res); err != nil {
		r.t.Fatalf("%v: %s", err, data)
	}
	calls, _ := os.ReadFile(filepath.Join(r.root, "calls"))
	return res, string(calls)
}

func (r *launcherRig) bin() string {
	out, _ := exec.Command(filepath.Join(r.storage, "bin/segapd"), "version").Output()
	return strings.TrimSpace(string(out))
}

func TestLauncherRunnerUpgrades(t *testing.T) {
	r := newLauncherRig(t, "0.6.0-1")
	res, calls := r.run()
	if !res.OK || res.Installed != "0.6.0-1" || res.RolledBack || !res.WasRunning || !res.Running {
		t.Fatalf("%+v\n%s", res, calls)
	}
	if r.bin() != "0.6.0-1" {
		t.Fatalf("storage segapd says %s", r.bin())
	}
	if data, err := os.ReadFile(filepath.Join(r.storage, "bin/segapd.prev")); err != nil || !strings.Contains(string(data), "0.5.0-1") {
		t.Fatalf("old segapd not kept: %v", err)
	}
	if !strings.Contains(calls, "opkg install "+r.ipk) || !strings.Contains(calls, "launcher luci-install "+r.luci) {
		t.Fatalf("calls:\n%s", calls)
	}
	if _, err := os.Stat(filepath.Join(r.work, "pid")); err == nil {
		t.Error("pid left")
	}
}

func TestLauncherRunnerRefusesABinaryOfAnotherVersion(t *testing.T) {
	r := newLauncherRig(t, "0.6.0-9")
	res, calls := r.run()
	if res.OK || res.Installed != "0.5.0-1" || !strings.Contains(res.Message, "nothing changed") || strings.Contains(calls, "opkg") {
		t.Fatalf("%+v\n%s", res, calls)
	}
	if r.bin() != "0.5.0-1" {
		t.Fatalf("storage segapd says %s", r.bin())
	}
	if _, err := os.Stat(r.new); err == nil {
		t.Error("the wrong binary was kept")
	}
}

func TestLauncherRunnerPutsTheOldSegapdBackWhenTheLauncherDoesNotInstall(t *testing.T) {
	r := newLauncherRig(t, "0.6.0-1")
	_ = os.WriteFile(filepath.Join(r.root, "fail-opkg"), nil, 0o644)
	res, calls := r.run()
	if res.OK || !res.RolledBack || res.Installed != "0.5.0-1" || !res.Running {
		t.Fatalf("%+v\n%s", res, calls)
	}
	if r.bin() != "0.5.0-1" {
		t.Fatalf("storage segapd says %s", r.bin())
	}
}
