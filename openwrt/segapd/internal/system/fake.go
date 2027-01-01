package system

import (
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"sort"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// Fake is a System for tests and for `segapd render`: it records every change as a shell line, keeps files in
// memory, runs `uci batch` against an in-memory UCI and tracks bridges and their ports.
type Fake struct {
	UCI     *UCIStore
	Files   map[string][]byte
	Dirs    map[string][]string                // directory listings besides Files (e.g. /sys/class/net)
	Links   map[string]string                  // symlink targets (Readlink)
	Queries map[string]string                  // "argv joined by spaces" -> stdout
	Fail    map[string]error                   // "argv prefix" -> error for Exec/ExecInput
	OnQuery func(argv []string) (string, bool) // optional dynamic answers
	OnExec  func(argv []string) error          // optional: runs after a recorded Exec (simulate effects, fail)
	OnSpawn func(argv []string) int            // optional: a spawned command's pid (default 1000, 1001...)
	TcDrops map[string]bool                    // interfaces with SegAP's tc filter
	TcErr   error                              // SetTcDrop's failure (ErrNoTc: no kernel modules)
	Calls   []string                           // changes, in shell form
	nextPID int
}

// NewFake returns an empty fake router.
func NewFake() *Fake {
	return &Fake{UCI: NewUCIStore(), Files: map[string][]byte{}, Dirs: map[string][]string{}, Links: map[string]string{},
		Queries: map[string]string{}, Fail: map[string]error{}, TcDrops: map[string]bool{}}
}

// Reset forgets the recorded calls.
func (f *Fake) Reset() { f.Calls = nil }

func (f *Fake) Query(argv ...string) (string, error) {
	if len(argv) == 4 && argv[0] == "uci" && argv[1] == "-q" && argv[2] == "show" {
		cfg, sec, one := strings.Cut(argv[3], ".")
		out := f.UCI.Show(cfg)
		if !one {
			return out, nil
		}
		// One section ("uci -q show network.tethering"): its lines; none is an error, as with uci.
		var b strings.Builder
		for _, line := range strings.SplitAfter(out, "\n") {
			if strings.HasPrefix(line, cfg+"."+sec+"=") || strings.HasPrefix(line, cfg+"."+sec+".") {
				b.WriteString(line)
			}
		}
		if b.Len() == 0 {
			return "", fmt.Errorf("uci: Entry not found")
		}
		return b.String(), nil
	}
	if f.OnQuery != nil {
		if out, ok := f.OnQuery(argv); ok {
			return out, nil
		}
	}
	if out, ok := f.Queries[strings.Join(argv, " ")]; ok {
		return out, nil
	}
	return "", fmt.Errorf("%s: not available", strings.Join(argv, " "))
}

func (f *Fake) failure(argv []string) error {
	line := strings.Join(argv, " ")
	for prefix, err := range f.Fail {
		if strings.HasPrefix(line, prefix) {
			return err
		}
	}
	return nil
}

func (f *Fake) Exec(argv ...string) error {
	f.Calls = append(f.Calls, ShellLine(argv))
	if err := f.failure(argv); err != nil {
		return err
	}
	f.simulate(argv)
	if f.OnExec != nil {
		return f.OnExec(argv)
	}
	return nil
}

// Spawn records "<command> &" and returns a pid (OnSpawn's, else 1000, 1001...).
func (f *Fake) Spawn(argv ...string) (int, error) {
	f.Calls = append(f.Calls, ShellLine(argv)+" &")
	if err := f.failure(argv); err != nil {
		return 0, err
	}
	if f.OnSpawn != nil {
		return f.OnSpawn(argv), nil
	}
	f.nextPID++
	return 999 + f.nextPID, nil
}

// SpawnLow is Spawn (the priority is not recorded).
func (f *Fake) SpawnLow(argv ...string) (int, error) { return f.Spawn(argv...) }

func (f *Fake) ExecInput(stdin string, argv ...string) error {
	f.Calls = append(f.Calls, ShellLine(argv)+" <<'EOF'\n"+ensureNL(stdin)+"EOF")
	if err := f.failure(argv); err != nil {
		return err
	}
	if len(argv) >= 2 && argv[0] == "uci" && argv[len(argv)-1] == "batch" {
		return f.UCI.Batch(stdin)
	}
	return nil
}

// simulate keeps /sys/class/net in step with ip link commands (and /var/run/netns with ip netns add/del).
func (f *Fake) simulate(argv []string) {
	if len(argv) >= 4 && argv[0] == "ip" && argv[1] == "netns" {
		switch argv[2] {
		case "add":
			f.addDir("/var/run/netns", argv[3])
		case "del":
			f.removeDir("/var/run/netns", argv[3])
		}
		return
	}
	if len(argv) < 3 || argv[0] != "ip" || argv[1] != "link" {
		return
	}
	switch {
	case argv[2] == "add" && len(argv) >= 6 && argv[4] == "type" && argv[5] == "veth":
		f.addDir("/sys/class/net", argv[3]) // the peer goes into its namespace
	case argv[2] == "add" && len(argv) >= 5 && argv[3] == "name":
		f.addDir("/sys/class/net", argv[4])
	case argv[2] == "del" && len(argv) >= 4:
		name := argv[len(argv)-1]
		f.removeDir("/sys/class/net", name)
		delete(f.Dirs, "/sys/class/net/"+name+"/brif")
	case argv[2] == "set" && len(argv) >= 6 && argv[3] == "dev" && argv[5] == "master":
		f.addDir("/sys/class/net/"+argv[6]+"/brif", argv[4])
	}
}

func (f *Fake) addDir(dir, name string) {
	for _, n := range f.Dirs[dir] {
		if n == name {
			return
		}
	}
	f.Dirs[dir] = append(f.Dirs[dir], name)
}

func (f *Fake) removeDir(dir, name string) {
	list := f.Dirs[dir]
	for i, n := range list {
		if n == name {
			f.Dirs[dir] = append(list[:i:i], list[i+1:]...)
			return
		}
	}
}

func (f *Fake) ReadFile(path string) ([]byte, error) {
	if d, ok := f.Files[path]; ok {
		return d, nil
	}
	return nil, &fs.PathError{Op: "open", Path: path, Err: fs.ErrNotExist}
}

func (f *Fake) WriteFile(path string, data []byte) error {
	if strings.HasPrefix(path, "/proc/") || strings.HasPrefix(path, "/sys/") {
		f.Calls = append(f.Calls, "echo "+shQuote(strings.TrimSpace(string(data)))+" > "+shQuote(path))
	} else {
		f.Calls = append(f.Calls, "cat > "+shQuote(path)+" <<'EOF'\n"+ensureNL(string(data))+"EOF")
	}
	if err := f.failure([]string{"write", path}); err != nil {
		return err
	}
	f.Files[path] = append([]byte(nil), data...)
	return nil
}

func (f *Fake) Remove(path string) error {
	if _, ok := f.Files[path]; ok {
		f.Calls = append(f.Calls, "rm -f "+shQuote(path))
		delete(f.Files, path)
	}
	return nil
}

func (f *Fake) ListDir(path string) ([]string, error) {
	seen := map[string]bool{}
	for _, n := range f.Dirs[path] {
		seen[n] = true
	}
	prefix := strings.TrimSuffix(path, "/") + "/"
	for p := range f.Files {
		if strings.HasPrefix(p, prefix) {
			rest := strings.TrimPrefix(p, prefix)
			seen[strings.SplitN(rest, "/", 2)[0]] = true
		}
	}
	var out []string
	for n := range seen {
		out = append(out, n)
	}
	sort.Strings(out)
	return out, nil
}

// SeedFromSysInfo fills the fake's UCI with what si describes (radios, the router's own wifi-ifaces, zones,
// the LAN): a router as `segapd sysinfo` saw it.
func (f *Fake) SeedFromSysInfo(si *render.SysInfo) {
	var b strings.Builder
	for _, r := range si.Radios {
		fmt.Fprintf(&b, "wireless.%s=wifi-device\nwireless.%s.type='mac80211'\nwireless.%s.band=%s\n", r.Name, r.Name, r.Name, render.Quote(r.Band))
		for _, kv := range [][2]string{{"channel", r.Channel}, {"htmode", r.Htmode}, {"txpower", r.Txpower}} {
			if kv[1] != "" {
				fmt.Fprintf(&b, "wireless.%s.%s=%s\n", r.Name, kv[0], render.Quote(kv[1]))
			}
		}
		if r.Disabled {
			fmt.Fprintf(&b, "wireless.%s.disabled='1'\n", r.Name)
		}
		for _, i := range r.Ifaces {
			fmt.Fprintf(&b, "wireless.%s=wifi-iface\nwireless.%s.device=%s\nwireless.%s.mode=%s\n", i.Section, i.Section, render.Quote(r.Name), i.Section, render.Quote(i.Mode))
			if i.Network != "" {
				fmt.Fprintf(&b, "wireless.%s.network=%s\n", i.Section, render.Quote(i.Network))
			}
		}
	}
	for k, z := range si.Zones {
		fmt.Fprintf(&b, "firewall.@zone[%d]=zone\nfirewall.@zone[%d].name=%s\n", k, k, render.Quote(z.Name))
		if len(z.Networks) > 0 {
			var q []string
			for _, n := range z.Networks {
				q = append(q, render.Quote(n))
			}
			fmt.Fprintf(&b, "firewall.@zone[%d].network=%s\n", k, strings.Join(q, " "))
		}
	}
	f.UCI = NewUCIStore(b.String())
}

// Readlink answers from Links.
func (f *Fake) Readlink(path string) (string, error) {
	if t, ok := f.Links[path]; ok {
		return t, nil
	}
	return "", &fs.PathError{Op: "readlink", Path: path, Err: fs.ErrNotExist}
}

// MkdirAll does nothing (fake directories exist when something is in them).
func (f *Fake) MkdirAll(string) error { return nil }

// TcDrop answers from TcDrops.
func (f *Fake) TcDrop(dev string) (bool, error) { return f.TcDrops[dev], nil }

// SetTcDrop is recorded as the tc command it stands for.
func (f *Fake) SetTcDrop(dev string, on bool) error {
	if on == f.TcDrops[dev] {
		return nil
	}
	if on && f.TcErr != nil {
		return f.TcErr
	}
	what := "del"
	if on {
		what = "add"
	}
	f.Calls = append(f.Calls, "tc filter "+what+" dev "+dev+" egress")
	f.TcDrops[dev] = on
	return nil
}

// Changes are the recorded calls joined as a script.
func (f *Fake) Changes() string {
	if len(f.Calls) == 0 {
		return ""
	}
	return strings.Join(f.Calls, "\n") + "\n"
}

// HasCall reports whether a recorded call starts with prefix.
func (f *Fake) HasCall(prefix string) bool {
	for _, c := range f.Calls {
		if strings.HasPrefix(c, prefix) {
			return true
		}
	}
	return false
}

// ShellLine is argv as a shell command line.
func ShellLine(argv []string) string {
	q := make([]string, len(argv))
	for i, a := range argv {
		q[i] = shQuote(a)
	}
	return strings.Join(q, " ")
}

func shQuote(s string) string {
	if s == "" {
		return "''"
	}
	for _, c := range s {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("_-./:=@%+,", c)) {
			return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
		}
	}
	return s
}

func ensureNL(s string) string {
	if s == "" || strings.HasSuffix(s, "\n") {
		return s
	}
	return s + "\n"
}

// ErrFake is a ready-made failure for Fake.Fail.
var ErrFake = errors.New("fake failure")

// DirOf is filepath.Dir with forward slashes (fake paths are POSIX even on Windows).
func DirOf(p string) string { return filepath.ToSlash(filepath.Dir(p)) }
