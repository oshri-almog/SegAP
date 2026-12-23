package upgrade

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func controlText(pkg, version, arch, size string) string {
	return "Package: " + pkg + "\nVersion: " + version + "\nDepends: libc, firewall4\nArchitecture: " + arch + "\nInstalled-Size: " + size + "\n"
}

// fakeRouter: segap 0.4.0-1 (2,088 KB) on a router with 1,804 KB of flash free, an ipk in /tmp.
func fakeRouter(newControl string) *system.Fake {
	f := system.NewFake()
	f.Files["/tmp/segap_0.5.0-1_mipsel_24kc.ipk"] = []byte("ipk")
	f.Files["/usr/lib/opkg/info/segap.control"] = []byte(controlText("segap", "0.4.0-1", "mipsel_24kc", "2138112"))
	f.Queries["df -Pk /overlay"] = "Filesystem 1024-blocks Used Available Capacity Mounted on\noverlayfs:/overlay 26816 24992 1804 93% /overlay\n"
	f.Queries["df -Pk /tmp"] = "Filesystem 1024-blocks Used Available Capacity Mounted on\ntmpfs 61428 1200 60228 2% /tmp\n"
	f.OnQuery = func(argv []string) (string, bool) {
		if argv[0] == "sh" && strings.Contains(argv[2], "control.tar.gz") && argv[len(argv)-1] == "/tmp/segap_0.5.0-1_mipsel_24kc.ipk" {
			return "/etc/segap/config.json\n" + newControl + "#!/bin/sh\n", true
		}
		return "", false
	}
	return f
}

func TestCheck(t *testing.T) {
	ipk := "/tmp/segap_0.5.0-1_mipsel_24kc.ipk"
	f := fakeRouter(controlText("segap", "0.5.0-1", "mipsel_24kc", "2160640"))
	pl, err := Check(f, DefaultPaths(), ipk)
	if err != nil {
		t.Fatal(err)
	}
	if pl.From != "0.4.0-1" || pl.To != "0.5.0-1" || pl.Arch != "mipsel_24kc" || pl.FreeKB != 1804 || pl.OldKB != 2088 || pl.NewKB != 2110 ||
		pl.MarginKB != 256 || pl.TmpFreeKB != 60228 || pl.Log != "/tmp/segap-upgrade/log" {
		t.Fatalf("%+v", pl)
	}
	for name, c := range map[string]struct {
		control string
		prep    func(*system.Fake)
		path    string
		want    string
	}{
		"too little flash": {controlText("segap", "0.5.0-1", "mipsel_24kc", "4000000"), nil, ipk,
			"not enough flash: 1804 KB free + 2088 KB of segap 0.4.0-1 = 3892 KB, segap 0.5.0-1 needs 3907 KB + 390 KB to spare"},
		"another arch":     {controlText("segap", "0.5.0-1", "mips_24kc", "2160640"), nil, ipk, "is for mips_24kc; this router's segap is mipsel_24kc"},
		"another package":  {controlText("segap-lite", "0.5.0-1", "all", "100"), nil, ipk, "is segap-lite, not segap"},
		"the same version": {controlText("segap", "0.4.0-1", "mipsel_24kc", "2138112"), nil, ipk, "segap 0.4.0-1 is installed already"},
		"a relative path":  {controlText("segap", "0.5.0-1", "mipsel_24kc", "2160640"), nil, "segap.ipk", "full path"},
		"not a package":    {"garbage", nil, ipk, "is not an OpenWrt package"},
		"segap-launcher": {controlText("segap", "0.5.0-1", "mipsel_24kc", "2160640"), func(f *system.Fake) {
			delete(f.Files, "/usr/lib/opkg/info/segap.control")
			f.Files["/usr/lib/opkg/info/segap-launcher.control"] = []byte(controlText("segap-launcher", "0.5.0-1", "all", "30720"))
		}, ipk, "this router runs segap-launcher"},
		"one running": {controlText("segap", "0.5.0-1", "mipsel_24kc", "2160640"), func(f *system.Fake) {
			f.Files["/tmp/segap-upgrade/pid"] = []byte("4242\n")
			f.Files["/proc/4242/cmdline"] = []byte("sh\x00/tmp/segap-upgrade/run.sh")
		}, ipk, "an upgrade is running already"},
	} {
		f := fakeRouter(c.control)
		if c.prep != nil {
			c.prep(f)
		}
		if _, err := Check(f, DefaultPaths(), c.path); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// Start: the runner written, run detached with its arguments.
	f = fakeRouter(controlText("segap", "0.5.0-1", "mipsel_24kc", "2160640"))
	pl, _ = Check(f, DefaultPaths(), ipk)
	if err := Start(f, DefaultPaths(), pl); err != nil || !pl.Started {
		t.Fatal(err)
	}
	if string(f.Files["/tmp/segap-upgrade/run.sh"]) != runner ||
		!f.HasCall(`sh -c 'exec sh "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$8" "$9" </dev/null >/dev/null 2>&1' sh /tmp/segap-upgrade/run.sh `+ipk+
			" /tmp/segap-upgrade 0.4.0-1 0.5.0-1 2110 2088 256 1804 &") {
		t.Fatalf("%s", f.Changes())
	}
}

// ---------------------------------------------------------------- the runner, with a fake opkg

// fakeOpkg removes and installs segap in the test's root, with opkg's own space check against the fake df (and
// --force-space), as the real one does it.
const fakeOpkg = `#!/bin/sh
R=$FAKEROOT
echo "opkg $*" >> "$R/calls"
force=
if [ "$2" = --force-space ]; then force=1; c=$1; shift 2; set -- "$c" "$@"; fi
case "$1" in
remove)
	# a package cut short has no file list: opkg doesn't know its files
	[ -f "$OPKG_INFO/segap.list" ] || { echo "No packages removed."; exit 0; }
	"$SEGAP_INIT" stop
	"$SEGAP_INIT" disable
	rm -f "$SEGAP_BIN" "$OPKG_INFO"/segap.* "$SEGAP_ETC/segap/state/tethering-off"
	[ -f "$R/eat-mgmt" ] && rm -f "$SEGAP_ETC/segap/mgmt.json"
	date +%s > "$R/removed-at"
	echo "Removing package segap from root..." ;;
install)
	case "$2" in *luci-app-segap_*|*segap-gl-ui_*)
		[ -f "$R/fail-extra" ] && { echo " * Cannot install ${2##*/}"; exit 255; }
		echo "Installing ${2##*/}"; exit 0 ;;
	esac
	t=$(mktemp -d)
	tar -xzf "$2" -C "$t" && mkdir "$t/c" && tar -xzf "$t/control.tar.gz" -C "$t/c" || { echo " * malformed package"; exit 255; }
	v=$(sed -n 's/^Version: //p' "$t/c/control")
	kb=$(( ($(sed -n 's/^Installed-Size: //p' "$t/c/control") + 1023) / 1024 ))
	free=$(df -Pk /overlay | awk 'NR > 1 { print $4 }')
	if [ -z "$force" ] && { [ "$free" -lt "$kb" ] || [ -f "$R/conservative" ]; }; then
		echo " * verify_pkg_installable: Only have ${free}kb available on filesystem /overlay, pkg segap needs $kb"
		exit 255
	fi
	[ -f "$R/fail-$v" ] && { echo " * opkg_install_cmd: Cannot install package segap."; exit 255; }
	if [ -f "$R/partial-$v" ]; then
		# the extraction cut short: a partial binary and opkg's info file left, the flash nearly full
		mkdir -p "$(dirname "$SEGAP_BIN")" "$OPKG_INFO"
		echo PARTIAL > "$SEGAP_BIN"
		cp "$t/c/control" "$OPKG_INFO/segap.control"
		echo " * extract_archive: Cannot create /usr/sbin/segapd: No space left on device"
		exit 255
	fi
	mkdir -p "$(dirname "$SEGAP_BIN")" "$OPKG_INFO"
	said=$v
	[ -f "$R/binver-$v" ] && said=$(cat "$R/binver-$v")
	printf '#!/bin/sh\n[ "$1" = version ] && echo %s\n' "$said" > "$SEGAP_BIN"
	chmod 755 "$SEGAP_BIN"
	cp "$t/c/control" "$OPKG_INFO/segap.control"
	echo "$SEGAP_BIN" > "$OPKG_INFO/segap.list"
	"$SEGAP_INIT" enable
	[ -s "$SEGAP_ETC/segap/config.json" ] && "$SEGAP_INIT" start
	echo "Installing segap ($v) to root..." ;;
esac
`

// fakeDf is jffs2's lazy garbage collection: the removed package's space shows FAKE_LAG seconds after the removal,
// and only once no process holds the removed binary; a failed install's partial binary takes 1700 KB.
const fakeDf = `#!/bin/sh
free=$FAKE_FREE0
held=
for e in "$SEGAP_PROC"/*/exe; do [ -L "$e" ] && held=1; done
if [ -f "$FAKEROOT/removed-at" ] && [ -z "$held" ] && [ $(( $(date +%s) - $(cat "$FAKEROOT/removed-at") )) -ge "$FAKE_LAG" ]; then
	free=$((FAKE_FREE0 + FAKE_OLD))
fi
grep -qs PARTIAL "$SEGAP_BIN" && free=$((free - 1700))
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "overlayfs:/overlay 26816 20000 $free 70% /overlay"
`

// fakeKill: TERM ends a fake process (unless it is stubborn), -9 always.
const fakeKill = `#!/bin/sh
sig=TERM
[ "$1" = -9 ] && { sig=KILL; shift; }
echo "kill -$sig $1" >> "$FAKEROOT/calls"
[ "$sig" = TERM ] && [ -f "$FAKEROOT/stubborn-$1" ] && exit 0
rm -rf "$SEGAP_PROC/$1"
`

const fakeInit = `#!/bin/sh
S=$FAKEROOT/service
case "$1" in
running) [ -f "$S.running" ] ;;
enabled) [ -f "$S.enabled" ] ;;
start) touch "$S.running"; echo "init start" >> "$FAKEROOT/calls" ;;
stop) rm -f "$S.running"; echo "init stop" >> "$FAKEROOT/calls" ;;
enable) touch "$S.enabled" ;;
disable) rm -f "$S.enabled" ;;
esac
`

// ipkFile is an .ipk as ipkg-build makes it: a gzip'd tar of ./debian-binary, ./data.tar.gz, ./control.tar.gz.
func ipkFile(t *testing.T, path, control, binPath string) {
	t.Helper()
	tgz := func(files map[string]string) []byte {
		var b bytes.Buffer
		gz := gzip.NewWriter(&b)
		tw := tar.NewWriter(gz)
		for name, data := range files {
			_ = tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(data)), Typeflag: tar.TypeReg})
			_, _ = tw.Write([]byte(data))
		}
		_ = tw.Close()
		_ = gz.Close()
		return b.Bytes()
	}
	data := tgz(map[string]string{"./" + strings.TrimPrefix(binPath, "/"): "ELF"})
	ctl := tgz(map[string]string{"./control": control})
	if err := os.WriteFile(path, tgz(map[string]string{"./debian-binary": "2.0\n", "./data.tar.gz": string(data), "./control.tar.gz": string(ctl)}), 0o644); err != nil {
		t.Fatal(err)
	}
}

type runnerRig struct {
	t               *testing.T
	root, work, ipk string
	bin, init, info string
	etc             string
	env             []string
}

func newRunnerRig(t *testing.T, running, enabled bool) *runnerRig {
	if runtime.GOOS == "windows" {
		t.Skip("needs a POSIX shell")
	}
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := t.TempDir()
	r := &runnerRig{t: t, root: root, work: filepath.Join(root, "work"), ipk: filepath.Join(root, "segap_0.5.0-1_mipsel_24kc.ipk"),
		bin: filepath.Join(root, "usr/sbin/segapd"), init: filepath.Join(root, "init"), info: filepath.Join(root, "info"), etc: filepath.Join(root, "etc")}
	write := func(p, data string, mode os.FileMode) {
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(data), mode); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(root, "bin/opkg"), fakeOpkg, 0o755)
	write(filepath.Join(root, "bin/df"), fakeDf, 0o755)
	write(filepath.Join(root, "bin/kill"), fakeKill, 0o755)
	_ = os.MkdirAll(filepath.Join(root, "proc"), 0o755)
	write(filepath.Join(root, "mounts"), "/dev/sda1 "+filepath.Join(root, "mnt/usb")+" ext4 rw 0 0\n", 0o644)
	_ = os.MkdirAll(filepath.Join(root, "mnt/usb/segap"), 0o755)
	_ = os.MkdirAll(filepath.Join(root, "overlay"), 0o755)
	write(r.init, fakeInit, 0o755)
	write(r.bin, "#!/bin/sh\n[ \"$1\" = version ] && echo 0.4.0-1\n", 0o755)
	write(filepath.Join(r.info, "segap.control"), controlText("segap", "0.4.0-1", "mipsel_24kc", "2138112"), 0o644)
	write(filepath.Join(r.info, "segap.prerm"), "#!/bin/sh\n/etc/init.d/segap stop\n", 0o755)
	write(filepath.Join(r.info, "segap.list"), r.bin+"\n", 0o644)
	write(filepath.Join(r.etc, "segap/config.json"), `{"ssid":"Depot"}`, 0o600)
	write(filepath.Join(r.etc, "segap/mgmt.json"), `{"serverUrl":"https://x.ts.net","token":"t"}`, 0o600)
	write(filepath.Join(r.etc, "segap/state/tethering-off"), `{"ifname":"eth1"}`, 0o644)
	if running {
		write(filepath.Join(root, "service.running"), "", 0o644)
	}
	if enabled {
		write(filepath.Join(root, "service.enabled"), "", 0o644)
	}
	_ = os.MkdirAll(r.work, 0o755)
	ipkFile(t, r.ipk, controlText("segap", "0.5.0-1", "mipsel_24kc", "2160640"), r.bin)
	r.env = append(os.Environ(), "FAKEROOT="+root, "SEGAP_BIN="+r.bin, "SEGAP_INIT="+r.init, "OPKG_INFO="+r.info, "SEGAP_ETC="+r.etc,
		"SEGAP_TS_WAIT=1", "SEGAP_OVERLAY="+filepath.Join(root, "overlay"), "SEGAP_MNT="+filepath.Join(root, "mnt"),
		"SEGAP_MOUNTS="+filepath.Join(root, "mounts"), "SEGAP_SPACE_POLL=1", "SEGAP_SPACE_WAIT=10",
		"SEGAP_PROC="+filepath.Join(root, "proc"), "SEGAP_KILL="+filepath.Join(root, "bin/kill"),
		"FAKE_FREE0=1804", "FAKE_OLD=2088", "FAKE_LAG=0", "PATH="+filepath.Join(root, "bin")+":"+os.Getenv("PATH"))
	return r
}

type result struct {
	OK, RolledBack, WasRunning, Running, EtcKept      bool
	From, To, Installed, Previous, Kept, Message, Log string
	RestartedTailscale                                *bool
}

func (r *runnerRig) run() (result, string) {
	r.t.Helper()
	return r.runWith([]string{"2110", "2088", "256", "1804"})
}

// runWith runs the runner with its numbers: new KB, old KB, margin KB, free KB before.
func (r *runnerRig) runWith(numbers []string) (result, string) {
	r.t.Helper()
	script := filepath.Join(r.work, "run.sh")
	if err := os.WriteFile(script, []byte(runner), 0o755); err != nil {
		r.t.Fatal(err)
	}
	_ = os.Remove(filepath.Join(r.root, "calls"))
	cmd := exec.Command("sh", append([]string{script, r.ipk, r.work, "0.4.0-1", "0.5.0-1"}, numbers...)...)
	cmd.Env = r.env
	if out, err := cmd.CombinedOutput(); err != nil {
		r.t.Fatalf("%v: %s", err, out)
	}
	data, err := os.ReadFile(filepath.Join(r.work, "result.json"))
	if err != nil {
		r.t.Fatal(err)
	}
	var res result
	if err := json.Unmarshal(data, &res); err != nil {
		r.t.Fatalf("%v: %s", err, data)
	}
	calls, _ := os.ReadFile(filepath.Join(r.root, "calls"))
	return res, string(calls)
}

func (r *runnerRig) logText() string {
	data, _ := os.ReadFile(filepath.Join(r.work, "log"))
	return string(data)
}

func TestRunnerRemovesThenInstalls(t *testing.T) {
	r := newRunnerRig(t, true, true)
	res, calls := r.run()
	if !res.OK || res.Installed != "0.5.0-1" || res.RolledBack || !res.WasRunning || !res.Running || !res.EtcKept || res.RestartedTailscale != nil {
		t.Fatalf("%+v\n%s", res, r.logText())
	}
	if _, err := os.Stat(filepath.Join(r.etc, "segap/state/tethering-off")); err == nil {
		t.Fatal("the tethering marker the stop removed came back")
	}
	if !strings.Contains(calls, "opkg remove --force-depends segap\ninit stop\nopkg install "+r.ipk+"\ninit start") {
		t.Fatalf("calls:\n%s", calls)
	}
	if _, err := os.Stat(res.Previous); err != nil || !strings.HasSuffix(res.Previous, "/segap_0.4.0-1_previous.ipk") {
		t.Fatalf("no copy of the old package: %v %s", err, res.Previous)
	}
	if log := r.logText(); !strings.Contains(log, "GL's Tailscale restarts once") || !strings.Contains(log, "segap 0.4.0-1 -> 0.5.0-1: done") {
		t.Fatalf("log:\n%s", log)
	}
	if _, err := os.Stat(filepath.Join(r.root, "service.enabled")); err != nil {
		t.Fatal("not enabled at boot any more")
	}
	if _, err := os.Stat(filepath.Join(r.work, "pid")); err == nil {
		t.Fatal("pid file left")
	}
}

func TestRunnerPutsTheOldPackageBackWhenTheNewOneDoesNotInstall(t *testing.T) {
	r := newRunnerRig(t, true, true)
	_ = os.WriteFile(filepath.Join(r.root, "fail-0.5.0-1"), nil, 0o644)
	res, calls := r.run()
	if res.OK || !res.RolledBack || res.Installed != "0.4.0-1" || !res.Running || !strings.Contains(res.Message, "segap 0.4.0-1 is back") {
		t.Fatalf("%+v\n%s", res, r.logText())
	}
	if !strings.Contains(calls, "opkg install "+r.ipk+"\nopkg remove --force-depends segap\nopkg install "+res.Previous) {
		t.Fatalf("calls:\n%s", calls)
	}
}

func TestRunnerKeepsTheStateAndEtc(t *testing.T) {
	// Stopped and not enabled at boot before: so after (the postinst starts and enables it).
	r := newRunnerRig(t, false, false)
	res, calls := r.run()
	if !res.OK || res.WasRunning || res.Running || strings.Count(calls, "init start") != strings.Count(calls, "init stop")-1 {
		t.Fatalf("%+v\n%s", res, calls)
	}
	if _, err := os.Stat(filepath.Join(r.root, "service.enabled")); err == nil {
		t.Fatal("enabled at boot")
	}
	if !strings.Contains(r.logText(), "removing segap 0.4.0-1: SegAP stops and gives GL's tethering back") {
		t.Fatal(r.logText())
	}
	// A file of /etc/segap gone with the removal comes back before the new segapd starts.
	r2 := newRunnerRig(t, true, true)
	_ = os.WriteFile(filepath.Join(r2.root, "eat-mgmt"), nil, 0o644)
	res, _ = r2.run()
	data, _ := os.ReadFile(filepath.Join(r2.etc, "segap/mgmt.json"))
	if !res.OK || !res.EtcKept || string(data) != `{"serverUrl":"https://x.ts.net","token":"t"}` || !strings.Contains(r2.logText(), "put back") {
		t.Fatalf("%+v %s", res, data)
	}
}

// with sets an environment variable of the runner.
func (r *runnerRig) with(kv ...string) { r.env = append(r.env, kv...) }

func TestRunnerWaitsForTheFlashToShowTheFreedSpace(t *testing.T) {
	// jffs2: the removed package's space shows 2 s later. The install waits for it (opkg would refuse before).
	r := newRunnerRig(t, true, true)
	r.with("FAKE_LAG=2")
	res, calls := r.run()
	if !res.OK || res.Installed != "0.5.0-1" || strings.Contains(calls, "--force-space") {
		t.Fatalf("%+v\n%s\n%s", res, calls, r.logText())
	}
	if log := r.logText(); !strings.Contains(log, "waiting for the flash to show the freed space (1804 KB free, 2366 KB wanted)") ||
		!strings.Contains(log, "3892 KB free after") {
		t.Fatalf("log:\n%s", log)
	}
	// opkg's own check refuses although df shows the room: then, and only then, --force-space.
	r2 := newRunnerRig(t, true, true)
	_ = os.WriteFile(filepath.Join(r2.root, "conservative"), nil, 0o644)
	res, calls = r2.run()
	if !res.OK || !strings.Contains(calls, "opkg install --force-space "+r2.ipk) ||
		!strings.Contains(r2.logText(), "opkg's own space check refused although the flash shows 3892 KB free (2366 KB wanted)") {
		t.Fatalf("%+v\n%s\n%s", res, calls, r2.logText())
	}
}

func TestRunnerNeverForcesWhenTheSpaceDoesNotShow(t *testing.T) {
	// The space never shows: nothing is installed (no --force-space on arithmetic), and it stops with the reason.
	r := newRunnerRig(t, true, true)
	r.with("FAKE_LAG=100", "SEGAP_SPACE_WAIT=2")
	res, calls := r.run()
	if res.OK || res.Installed != "" || strings.Contains(calls, "opkg install") || !strings.Contains(res.Message, "flash space not freed") ||
		!strings.Contains(res.Message, "no process runs the removed segapd") {
		t.Fatalf("%+v\n%s\n%s", res, calls, r.logText())
	}
	data, _ := os.ReadFile(filepath.Join(r.etc, "segap/upgrade-failed.json"))
	if !strings.Contains(string(data), "flash space not freed") {
		t.Fatalf("%s", data)
	}
}

func TestRunnerStopsWhatStillRunsTheRemovedBinary(t *testing.T) {
	// The CLI of an older segapd following the upgrade still runs the removed binary: the space shows only once
	// it exits. Asked to exit (TERM); a stubborn one is killed.
	for _, stubborn := range []bool{false, true} {
		r := newRunnerRig(t, true, true)
		holder := filepath.Join(r.root, "proc/4242")
		_ = os.MkdirAll(holder, 0o755)
		if err := os.Symlink(r.bin+" (deleted)", filepath.Join(holder, "exe")); err != nil {
			t.Skip(err)
		}
		_ = os.WriteFile(filepath.Join(holder, "cmdline"), []byte("/usr/sbin/segapd\x00upgrade\x00/tmp/segap.ipk"), 0o644)
		// Another process that doesn't hold it, and one holding it through a mapping.
		_ = os.MkdirAll(filepath.Join(r.root, "proc/77"), 0o755)
		_ = os.Symlink("/bin/busybox", filepath.Join(r.root, "proc/77/exe"))
		_ = os.MkdirAll(filepath.Join(r.root, "proc/88"), 0o755)
		_ = os.WriteFile(filepath.Join(r.root, "proc/88/maps"), []byte("00400000-00600000 r-xp 00000000 1f:04 1234 "+r.bin+" (deleted)\n"), 0o644)
		if stubborn {
			_ = os.WriteFile(filepath.Join(r.root, "stubborn-4242"), nil, 0o644)
		}
		// proc/77's exe link would count as "held" for the fake df: it is not segapd, so the fake df ignores it.
		_ = os.Remove(filepath.Join(r.root, "proc/77/exe"))
		res, calls := r.run()
		if !res.OK || res.Installed != "0.5.0-1" || !strings.Contains(calls, "kill -TERM 4242") || !strings.Contains(calls, "kill -TERM 88") ||
			strings.Contains(calls, " 77") || strings.Contains(calls, "--force-space") {
			t.Fatalf("stubborn %v: %+v\n%s\n%s", stubborn, res, calls, r.logText())
		}
		log := r.logText()
		if !strings.Contains(log, "pid 4242 (/usr/sbin/segapd upgrade /tmp/segap.ipk) still runs the removed segapd: asking it to exit") ||
			stubborn != strings.Contains(log, "pid 4242 didn't exit: killed") {
			t.Fatalf("stubborn %v: log:\n%s", stubborn, log)
		}
	}
}

func TestRunnerClearsAFailedInstallsDebrisBeforeTheRollback(t *testing.T) {
	// The new package's extraction stops with the flash full: its partial files and opkg's info file go, the space
	// shows again, and the old package goes back.
	r := newRunnerRig(t, true, true)
	_ = os.WriteFile(filepath.Join(r.root, "partial-0.5.0-1"), nil, 0o644)
	res, calls := r.run()
	if res.OK || !res.RolledBack || res.Installed != "0.4.0-1" || strings.Contains(calls, "--force-space") {
		t.Fatalf("%+v\n%s\n%s", res, calls, r.logText())
	}
	log := r.logText()
	if !strings.Contains(log, "removed 1 file(s) the failed install left") ||
		strings.Index(log, "removed 1 file(s)") > strings.LastIndex(log, "Installing segap (0.4.0-1)") {
		t.Fatalf("log:\n%s", log)
	}
}

func TestRunnerRollsBackAVersionMismatchAfterTheSameWait(t *testing.T) {
	// The new package's segapd says another version than its control file (0.5.0-10 is not 0.5.0-1): a failed
	// install; the old one goes back, after waiting for the flash again.
	r := newRunnerRig(t, true, true)
	r.with("FAKE_LAG=2")
	_ = os.WriteFile(filepath.Join(r.root, "binver-0.5.0-1"), []byte("0.5.0-10"), 0o644)
	res, calls := r.run()
	if res.OK || !res.RolledBack || res.Installed != "0.4.0-1" || !res.Running {
		t.Fatalf("%+v\n%s\n%s", res, calls, r.logText())
	}
	if log := r.logText(); !strings.Contains(log, "the installed segapd says it is 0.5.0-10, not 0.5.0-1") ||
		strings.Count(log, "waiting for the flash") != 2 {
		t.Fatalf("log:\n%s", log)
	}
}

func TestRunnerWhenNeitherVersionInstalls(t *testing.T) {
	// Retried three times; the old package is kept on SegAP storage (it survives a reboot) and the outcome is in
	// /etc/segap/upgrade-failed.json too.
	r := newRunnerRig(t, true, true)
	_ = os.WriteFile(filepath.Join(r.root, "fail-0.5.0-1"), nil, 0o644)
	_ = os.WriteFile(filepath.Join(r.root, "fail-0.4.0-1"), nil, 0o644)
	res, calls := r.run()
	kept := filepath.Join(r.root, "mnt/usb/segap/pkg/segap_0.4.0-1_previous.ipk")
	if res.OK || res.RolledBack || res.Installed != "" || res.Kept != kept || !strings.Contains(res.Message, "install it by hand: opkg install "+kept) {
		t.Fatalf("%+v", res)
	}
	if n := strings.Count(calls, "opkg install "+res.Previous); n != 3 {
		t.Fatalf("%d attempts:\n%s", n, calls)
	}
	if _, err := os.Stat(kept); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(r.etc, "segap/upgrade-failed.json"))
	var failed struct {
		Message  string   `json:"message"`
		LogLines []string `json:"logLines"`
	}
	if err != nil || json.Unmarshal(data, &failed) != nil || failed.Message != res.Message || len(failed.LogLines) == 0 {
		t.Fatalf("%v %s", err, data)
	}
	// A later good upgrade removes the record.
	r.with()
	_ = os.Remove(filepath.Join(r.root, "fail-0.5.0-1"))
	_ = os.WriteFile(filepath.Join(r.info, "segap.control"), []byte(controlText("segap", "0.4.0-1", "mipsel_24kc", "2138112")), 0o644)
	_ = os.WriteFile(filepath.Join(r.info, "segap.list"), []byte(r.bin+"\n"), 0o644)
	_ = os.WriteFile(r.bin, []byte("#!/bin/sh\n[ \"$1\" = version ] && echo 0.4.0-1\n"), 0o755)
	if res, _ := r.run(); !res.OK {
		t.Fatalf("%+v", res)
	}
	if _, err := os.Stat(filepath.Join(r.etc, "segap/upgrade-failed.json")); err == nil {
		t.Fatal("the failure record is left")
	}
}

func TestRunnerInstallsTheExtrasAfterAGoodUpgrade(t *testing.T) {
	r := newRunnerRig(t, true, true)
	luci, gl := filepath.Join(r.work, "dl/luci-app-segap_0.5.0-1_all.ipk"), filepath.Join(r.work, "dl/segap-gl-ui_0.5.0-1_all.ipk")
	_ = os.MkdirAll(filepath.Dir(luci), 0o755)
	_ = os.WriteFile(luci, []byte("x"), 0o644)
	_ = os.WriteFile(gl, []byte("x"), 0o644)
	_ = os.WriteFile(filepath.Join(r.work, "extras"), []byte(luci+"\n"+gl+"\n"), 0o644)
	res, calls := r.run()
	if !res.OK || res.Installed != "0.5.0-1" {
		t.Fatalf("%+v\n%s", res, r.logText())
	}
	i, j, k := strings.Index(calls, "opkg install "+r.ipk), strings.Index(calls, "opkg install "+luci), strings.Index(calls, "opkg install "+gl)
	if i < 0 || j < i || k < j {
		t.Fatalf("calls:\n%s", calls)
	}
	if _, err := os.Stat(filepath.Join(r.work, "extras")); err == nil {
		t.Error("extras left")
	}
	// a page that doesn't install: logged, the upgrade stands
	r2 := newRunnerRig(t, true, true)
	_ = os.MkdirAll(filepath.Join(r2.work, "dl"), 0o755)
	l2 := filepath.Join(r2.work, "dl/luci-app-segap_0.5.0-1_all.ipk")
	_ = os.WriteFile(l2, []byte("x"), 0o644)
	_ = os.WriteFile(filepath.Join(r2.work, "extras"), []byte(l2+"\n"), 0o644)
	_ = os.WriteFile(filepath.Join(r2.root, "fail-extra"), nil, 0o644)
	res, _ = r2.run()
	if !res.OK || !strings.Contains(res.Message, "luci-app-segap_0.5.0-1_all.ipk not installed") {
		t.Fatalf("%+v\n%s", res, r2.logText())
	}
}

func TestRunnerIgnoresExtrasWhenTheUpgradeFails(t *testing.T) {
	r := newRunnerRig(t, true, true)
	_ = os.WriteFile(filepath.Join(r.root, "fail-0.5.0-1"), nil, 0o644)
	luci := filepath.Join(r.work, "luci-app-segap_0.5.0-1_all.ipk")
	_ = os.WriteFile(luci, []byte("x"), 0o644)
	_ = os.WriteFile(filepath.Join(r.work, "extras"), []byte(luci+"\n"), 0o644)
	res, calls := r.run()
	if res.OK || !res.RolledBack || strings.Contains(calls, "opkg install "+luci) {
		t.Fatalf("%+v\ncalls:\n%s", res, calls)
	}
}
