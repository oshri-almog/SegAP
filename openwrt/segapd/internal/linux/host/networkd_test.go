package host

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"strings"
	"syscall"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

const (
	boardDev  = "enx00005e005303"
	cableDev  = "enx00005e005301"
	boardFile = heldBoard + boardSerial + ".network"
	netplan   = "/run/systemd/network/10-netplan-all-eth-interfaces.network"
	handMade  = networkDir + "/05-segap-test-halow.network"
)

// netbox is a box whose network systemd-networkd runs: Armbian's files as recorded (facts/testdata/mq-*), a cable
// adapter, a HaLow board, a Wi-Fi adapter. It knows what networkd has read, which isn't always what the files say.
type netbox struct {
	*box
	nm, networkd string // systemctl is-active
	links        map[string]facts.NetDev
	read         map[string][]byte // the .network files as of its last reload or start
	conf         string            // NetworkdConf as of its last start
	starts       int
	reloads      int
	defaults     string            // ip -j route show ... default
	units        string            // systemctl list-units
	foreign      map[string]string // interface -> an address that another program gave it (JSON)
	modes        map[string]string // folder -> its mode; "": 755, or it is not there
}

func newNetbox(t *testing.T) *netbox {
	b := &netbox{box: newBox(t), nm: "inactive", networkd: "active", links: map[string]facts.NetDev{}, starts: 1,
		foreign: map[string]string{"tailscale0": "100,127,255,9"}, modes: map[string]string{networkDir: "755"},
		defaults: `[{"dst":"default","gateway":"192.168.50.1","dev":"` + cableDev + `","protocol":"dhcp","metric":100}]`}
	b.Files[netplan] = []byte("[Match]\nName=e*\n\n[Network]\nDHCP=yes\nLinkLocalAddressing=ipv6\nIPv6PrivacyExtensions=yes\n\n[DHCP]\nRouteMetric=100\nUseMTU=true\n")
	b.Files["/etc/systemd/networkd.conf"] = []byte("[Network]\n#ManageForeignRoutes=yes\n")
	b.Files["/etc/systemd/networkd.conf.d/mac-duid.conf"] = []byte("[DHCPv4]\nDUIDType=link-layer\n")
	b.link(cableDev, 4, facts.NetDev{MAC: "00:00:5e:00:53:01", Type: "ether", Props: map[string]string{"ID_VENDOR_ID": "0bda"}})
	b.link(boardDev, 3, facts.NetDev{MAC: "00:00:5e:00:53:03", Type: "ether", Props: map[string]string{"ID_VENDOR_ID": "303a", "ID_MODEL_ID": "4071", "ID_SERIAL_SHORT": boardSerial}})
	b.link("wlan1", 9, facts.NetDev{MAC: adapter, Type: "wlan", Props: map[string]string{}})
	b.link("tailscale0", 8, facts.NetDev{Type: "none", Props: map[string]string{}})
	b.Files[sysNet+"/wlan1/phy80211/macaddress"] = []byte(adapter + "\n")
	dev := "/sys/bus/usb/devices/2-1"
	b.Files[dev+"/idVendor"], b.Files[dev+"/idProduct"], b.Files[dev+"/serial"] = []byte("303a\n"), []byte("4071\n"), []byte(boardSerial+"\n")
	b.Files[dev+"/2-1:1.2/net/"+boardDev+"/ifindex"] = []byte("3\n")
	b.load()
	return b
}

func (b *netbox) link(name string, index int, d facts.NetDev) {
	d.Names = []string{name}
	b.links[name] = d
	b.iface(name, index, d.MAC)
}

func (b *netbox) load() {
	b.read = map[string][]byte{}
	for p, d := range b.Files {
		if strings.Contains(p, "/systemd/network/") && b.modes[path.Dir(p)] != "700" {
			b.read[p] = d
		}
	}
}

// file is the one networkd runs an interface with; "": none, or one that says it is unmanaged.
func (b *netbox) file(dev string) string {
	f := system.NewFake()
	f.Files = b.read
	files, err := facts.NetFiles(f)
	if err != nil {
		b.t.Fatal(err)
	}
	for _, n := range files {
		if n.Fits(b.links[dev]) {
			if n.Unmanaged {
				return ""
			}
			return n.Path
		}
	}
	return ""
}

func (b *netbox) Query(argv ...string) (string, error) {
	line := strings.Join(argv, " ")
	answer := ""
	switch {
	case line == "systemctl is-active NetworkManager.service systemd-networkd.service":
		answer = b.nm + "\n" + b.networkd + "\n"
	case strings.HasPrefix(line, "systemctl is-active firewalld.service "):
		answer = "inactive\n" + b.networkd + "\ninactive\n" + b.nm + "\n"
	case line == "systemctl show --property=InvocationID --value systemd-networkd.service":
		answer = fmt.Sprintf("start%d\n", b.starts)
	case strings.HasPrefix(line, "systemctl list-units "):
		answer = b.units
	case strings.HasPrefix(line, "stat -c %a "):
		if answer = b.modes[argv[3]]; answer == "" {
			answer = "755"
		}
	case line == "networkctl --no-pager --json=short list":
		var list []string
		for n := range b.links {
			state, addr := "unmanaged", `{"Address":[254,128,0,0,0,0,0,0,0,0,0,0,0,0,0,1],"ConfigSource":"foreign","Scope":253}`
			if b.file(n) != "" {
				state = "configured"
			}
			if a := b.foreign[n]; a != "" {
				addr += `,{"Address":[` + a + `],"ConfigSource":"foreign","Scope":0}`
			}
			list = append(list, fmt.Sprintf(`{"Name":%q,"AdministrativeState":%q,"NetworkFile":%q,"Addresses":[%s]}`, n, state, b.file(n), addr))
		}
		answer = `{"Interfaces":[` + strings.Join(list, ",") + "]}"
	case line == "networkctl --no-pager --no-legend --full list":
		i := 0
		for n := range b.links {
			state := "unmanaged"
			if b.file(n) != "" {
				state = "configured"
			}
			i++
			answer += fmt.Sprintf(" %d %s ether routable %s\n", i, n, state)
		}
	case strings.HasPrefix(line, "udevadm info -q property -p "):
		for k, v := range b.links[strings.TrimPrefix(argv[5], sysNet+"/")].Props {
			answer += k + "=" + v + "\n"
		}
	case line == "ip -j -4 route show table main default":
		answer = b.defaults
	default:
		return b.box.Query(argv...)
	}
	if _, err := b.step("query " + line); err != nil {
		return "", err
	}
	if strings.Contains(line, "is-active") {
		return answer, errors.New("exit status 3")
	}
	return answer, nil
}

func (b *netbox) Exec(argv ...string) error {
	line := strings.Join(argv, " ")
	chmod := strings.HasPrefix(line, "chmod a+rx ")
	if line != "networkctl reload" && line != "systemctl restart systemd-networkd.service" && !chmod {
		return b.box.Exec(argv...)
	}
	skip, err := b.step("exec " + line)
	if skip {
		return err
	}
	if chmod {
		b.modes[argv[2]] = "755"
		return err
	}
	if b.networkd != "active" {
		return errors.New("networkctl: exit status 1: Failed to reload network settings")
	}
	b.reloads++
	b.load()
	if argv[0] == "systemctl" {
		b.reloads--
		b.start()
	}
	return err
}

// start is a start of networkd: it reads what its user may read, and puts aside what others gave the interfaces it runs.
func (b *netbox) start() {
	b.starts++
	b.networkd = "active"
	b.load()
	if b.conf = ""; b.modes[path.Dir(NetworkdConf)] != "700" {
		b.conf = string(b.Files[NetworkdConf])
	}
	for n := range b.foreign {
		if b.file(n) != "" {
			delete(b.foreign, n)
		}
	}
}

// WriteFile makes the folder as well, with segapd's umask.
func (b *netbox) WriteFile(p string, d []byte) error {
	_ = b.MkdirAll(path.Dir(p))
	return b.box.WriteFile(p, d)
}

func (b *netbox) MkdirAll(dir string) error {
	names, _ := b.Fake.ListDir(dir)
	if len(names) == 0 && b.modes[dir] == "" {
		b.modes[dir] = "700"
	}
	return nil
}

// world is what must be the same again: the files, and what networkd does with each interface.
func (b *netbox) world() map[string]string {
	out := map[string]string{}
	for p, d := range b.Files {
		if !strings.HasPrefix(p, "/run/segap-root/") {
			out[p] = string(d)
		}
	}
	for n := range b.links {
		out["networkd: "+n] = b.file(n)
	}
	return out
}

// everyNetFailure is everyFailure for a netbox.
func everyNetFailure(t *testing.T, make func() *netbox, f func(*netbox) error, done func(*netbox) string, back func(*netbox) error) {
	t.Helper()
	failed := 0
	for _, after := range []bool{false, true} {
		for n := 1; ; n++ {
			b := make()
			before := b.world()
			b.arm(n, after)
			err := f(b)
			reached := b.calls >= n
			b.arm(0, false)
			what := fmt.Sprintf("call %d fails (its effect: %v): %s", n, after, b.broke)
			if err != nil {
				failed++
				same(t, what, b.world(), before)
				if err := f(b); err != nil {
					t.Errorf("%s: the second try: %v", what, err)
				}
			}
			if s := done(b); s != "" {
				t.Errorf("%s: %s", what, s)
			}
			for i := 0; i < 2; i++ {
				if err := back(b); err != nil {
					t.Errorf("%s: put back: %v", what, err)
				}
				same(t, what+", put back", b.world(), before)
			}
			if t.Failed() {
				t.FailNow()
			}
			if !reached {
				break
			}
		}
	}
	if failed == 0 {
		t.Error("no failure was injected")
	}
}

// settled: SystemdOn did its work.
func settled(b *netbox) string {
	switch {
	case b.conf != confText:
		return "networkd runs without SegAP's settings"
	case string(b.read[NetworkFile]) != ownText || string(b.Files[LinkFile]) != linkText:
		return "a file is missing"
	case b.file(boardDev) != facts.BoardsLastFile || b.file(cableDev) != netplan:
		return b.file(boardDev) + " " + b.file(cableDev)
	}
	if err := Conflicts(b); err != nil {
		return err.Error()
	}
	if b.foreign["tailscale0"] == "" {
		return "Tailscale's address is gone"
	}
	return ""
}

func TestSystemdOnFailsAnywhere(t *testing.T) {
	// The unused board isn't told at once that its file is gone.
	off := func(b *netbox) error { err := SystemdOff(b); b.load(); return err }
	everyNetFailure(t, func() *netbox { return newNetbox(t) }, func(b *netbox) error { return SystemdOn(b) }, settled, off)
	everyNetFailure(t, func() *netbox { return debian(t) }, func(b *netbox) error { return SystemdOn(b) }, settled, off)
	// segapd was killed after any of its steps, and starts again.
	for n := 1; ; n++ {
		b := newNetbox(t)
		before := b.world()
		b.arm(n, true)
		func() {
			defer func() { _ = recover() }()
			_ = SystemdOn(&killed{b})
		}()
		reached := b.calls >= n
		b.arm(0, false)
		if err := SystemdOn(b); err != nil {
			t.Fatal(b.broke, err)
		}
		if s := settled(b); s != "" {
			t.Fatal(b.broke, s)
		}
		if err := off(b); err != nil {
			t.Fatal(err)
		}
		same(t, b.broke, b.world(), before)
		if !reached {
			break
		}
	}
}

// killed ends the program at the call that is to fail.
type killed struct{ *netbox }

func (k *killed) check(err error) error {
	if errors.Is(err, errInjected) {
		panic("killed")
	}
	return err
}
func (k *killed) WriteFile(p string, d []byte) error { return k.check(k.netbox.WriteFile(p, d)) }
func (k *killed) Remove(p string) error              { return k.check(k.netbox.Remove(p)) }
func (k *killed) Exec(argv ...string) error          { return k.check(k.netbox.Exec(argv...)) }

// debian has no networkd.conf.d of its own; Armbian brings one.
func debian(t *testing.T) *netbox {
	b := newNetbox(t)
	delete(b.Files, "/etc/systemd/networkd.conf.d/mac-duid.conf")
	delete(b.modes, networkDir) // deleted by somebody
	return b
}

// networkd isn't root. With the umask of segap.service a folder that SegAP makes would hide the settings from it.
func TestNetworkdCanReadTheSettings(t *testing.T) {
	dir := path.Dir(NetworkdConf)
	b := debian(t)
	if err := SystemdOn(b); err != nil || b.starts != 2 || b.modes[dir] != "755" {
		t.Fatal(err, b.starts, b.modes)
	}
	if s := settled(b); s != "" {
		t.Fatal(s)
	}
	// A folder that somebody closed, with the settings in it: networkd started without them.
	b.modes[dir] = "700"
	delete(b.Files, confState)
	b.start()
	if err := SystemdOn(b); err != nil || b.starts != 4 {
		t.Fatal(err, b.starts)
	}
	if s := settled(b); s != "" {
		t.Fatal(s)
	}
	for mode, shut := range map[string]bool{"755": false, "775": false, "2755": false, "700": true, "750": true, "711": true, "744": true} {
		b.modes[dir] = mode
		if is, err := closed(b, dir); err != nil || is != shut {
			t.Error(mode, is, err)
		}
	}
}

// onDisk has networkd's folders on a real disk, in dir.
type onDisk struct {
	*netbox
	real system.Real
	dir  string
}

func (d *onDisk) in(p string) (string, bool) { return d.dir + p, strings.HasPrefix(p, "/etc/systemd/") }
func (d *onDisk) ReadFile(p string) ([]byte, error) {
	if q, ok := d.in(p); ok {
		return d.real.ReadFile(q)
	}
	return d.netbox.ReadFile(p)
}
func (d *onDisk) ListDir(p string) ([]string, error) {
	if q, ok := d.in(p); ok {
		return d.real.ListDir(q)
	}
	return d.netbox.ListDir(p)
}
func (d *onDisk) WriteFile(p string, data []byte) error {
	if q, ok := d.in(p); ok {
		return d.real.WriteFile(q, data)
	}
	return d.netbox.WriteFile(p, data)
}
func (d *onDisk) MkdirAll(p string) error { q, _ := d.in(p); return d.real.MkdirAll(q) }
func (d *onDisk) Query(argv ...string) (string, error) {
	if argv[0] == "stat" {
		q, _ := d.in(argv[3])
		return d.real.Query("stat", "-c", "%a", q)
	}
	return d.netbox.Query(argv...)
}
func (d *onDisk) Exec(argv ...string) error {
	if argv[0] == "chmod" {
		q, _ := d.in(argv[2])
		return d.real.Exec("chmod", argv[1], q)
	}
	return d.netbox.Exec(argv...)
}

func TestFoldersOnDisk(t *testing.T) {
	if _, err := exec.LookPath("stat"); err != nil {
		t.Skip(err)
	}
	defer syscall.Umask(syscall.Umask(0o077))
	d := &onDisk{netbox: newNetbox(t), dir: t.TempDir()}
	for i := 0; i < 2; i++ {
		if err := SystemdOn(d); err != nil {
			t.Fatal(err)
		}
		for p, want := range map[string]string{path.Dir(NetworkdConf): "755", networkDir: "755", NetworkdConf: "644", NetworkFile: "644"} {
			if mode, err := d.real.Query("stat", "-c", "%a", d.dir+p); err != nil || strings.TrimSpace(mode) != want {
				t.Error(p, mode, err)
			}
		}
		if err := os.Chmod(d.dir+path.Dir(NetworkdConf), 0o700); err != nil { // the second time: repaired
			t.Fatal(err)
		}
	}
}

// Another program's address must outlive the restart of networkd.
func TestSystemdOnKeepsOtherPrograms(t *testing.T) {
	all := networkDir + "/50-all.network"
	for name, c := range map[string]struct {
		set  func(*netbox)
		want []string // in the error; none: SystemdOn works
	}{
		"Tailscale": {func(b *netbox) {},
			[]string{"the address of tailscale0 (100.127.255.9) away: the file " + all + " fits", "reload && sudo systemctl restart tailscaled, and start SegAP again"}},
		"an older networkctl": {func(b *netbox) { b.foreign = map[string]string{"cable": "1"} }, []string{"the address of tailscale0 away"}},
		"WireGuard": {func(b *netbox) {
			b.link("wg0", 30, facts.NetDev{Type: "wireguard", Props: map[string]string{}})
			b.foreign["wg0"] = "10,231,7,1"
			b.Files[all] = []byte("[Match]\nName=wg*\n[Network]\nDHCP=yes\n")
		}, []string{"the address of wg0 (10.231.7.1) away", "Start the program again that wg0 belongs to"}},
		"SegAP's own bridge, when its files were deleted": {func(b *netbox) {
			b.link("br-sg-g7", 30, facts.NetDev{Type: "bridge", Props: map[string]string{}})
			b.foreign["br-sg-g7"] = "10,231,7,3"
			b.Files[all] = []byte("[Match]\nName=br*\n[Network]\nDHCP=yes\n")
		}, nil},
		"only an address by hand on a card": {func(b *netbox) {
			b.Files[all] = []byte("[Match]\nName=en*\n[Network]\nDHCP=yes\n")
			b.Files[sysNet+"/"+cableDev+"/device/uevent"] = nil
			b.foreign[cableDev] = "10,231,7,2"
		}, nil},
	} {
		b := newNetbox(t)
		b.Files[all] = []byte("[Match]\nName=*\n[Network]\nDHCP=yes\n")
		c.set(b)
		b.load()
		before := b.world()
		err := SystemdOn(b)
		if c.want == nil {
			if err != nil || b.starts != 2 || b.links["br-sg-g7"].Type != "" && b.foreign["br-sg-g7"] == "" {
				t.Errorf("%s: %v", name, err)
			}
			continue
		}
		var e *ConflictError
		if !errors.As(err, &e) || b.starts != 1 || b.reloads != 0 {
			t.Fatalf("%s: %v, %d starts, %d reloads", name, err, b.starts, b.reloads)
		}
		for _, w := range c.want {
			if !strings.Contains(err.Error(), w) {
				t.Errorf("%s: %v", name, err)
			}
		}
		same(t, name, b.world(), before)
		// The user does as told.
		b.Files[all] = []byte("[Match]\nName=en*\n[Network]\nDHCP=yes\n")
		b.load()
		b.foreign["tailscale0"] = "100,127,255,9"
		if err := SystemdOn(b); err != nil || b.starts != 2 || b.foreign["tailscale0"] == "" {
			t.Errorf("%s, repaired: %v", name, err)
		}
	}
}

func TestSystemdOnAgain(t *testing.T) {
	b := newNetbox(t)
	step := func(what string, f func(system.System) error, starts, reloads int) {
		t.Helper()
		if err := f(b); err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		if b.starts != starts || b.reloads != reloads {
			t.Fatalf("%s: %d starts, %d reloads", what, b.starts, b.reloads)
		}
	}
	step("first", SystemdOn, 2, 1)
	step("again", SystemdOn, 2, 1)
	step("stop", SystemdOff, 2, 2)
	if b.file(boardDev) != facts.BoardsLastFile {
		t.Fatal("at a stop the unused board took over the internet connection")
	}
	step("start: networkd still runs with the settings", SystemdOn, 2, 3)
	// A restart of the device: /run is empty, the files are there.
	delete(b.Files, confState)
	b.starts++
	step("after a reboot", SystemdOn, 3, 3)
	step("stop", SystemdOff, 3, 4)
	b.starts++ // started again meanwhile, so without the settings
	b.conf = ""
	step("start", SystemdOn, 5, 5)
	if s := settled(b); s != "" {
		t.Fatal(s)
	}
	// Files that were cut short, and one being written when the power went.
	b.Files[NetworkFile], b.Files[NetworkFile+".tmp"], b.Files[NetworkdConf] = []byte("# Writ"), []byte("# W"), nil
	step("repaired", SystemdOn, 6, 6)
	b.Files[NetworkFile] = nil
	b.state = "stopping"
	step("shutdown", SystemdOff, 6, 6)
	if b.Files[NetworkdConf] == nil {
		t.Fatal("the next boot begins without the settings")
	}
	b.state = "running"
	if err := SystemdOff(b); err != nil {
		t.Fatal(err)
	}
	for p := range b.Files {
		if strings.Contains(p, "segap") && !strings.HasPrefix(p, "/run/segap-root/") {
			t.Error(p, "is left")
		}
	}
}

func TestSystemdOnWithNetworkManager(t *testing.T) {
	for _, x := range [][2]string{{"active", "inactive"}, {"active", "active"}} {
		b := newNetbox(t)
		before := b.world()
		b.nm, b.networkd = x[0], x[1]
		if err := SystemdOn(b); err != nil || b.starts != 1 || b.reloads != 0 {
			t.Fatal(x, err)
		}
		if string(b.Files[LinkFile]) != linkText {
			t.Error("udev would rename an access point")
		}
		if err := SystemdOff(b); err != nil {
			t.Fatal(x, err)
		}
		same(t, x[1], b.world(), before)
	}
}

// segapd can come before networkd at the start of the device, or while that one is started again.
func TestNetworkdStartsLater(t *testing.T) {
	b := newNetbox(t)
	before := b.world()
	b.networkd = "inactive"
	on := func() {
		t.Helper()
		starts := b.starts
		if err := SystemdOn(b); err != nil {
			t.Fatal(err)
		}
		if err := networkdBoards(b, []string{boardSerial}, nothing); err != nil {
			t.Fatal(err)
		}
		if err := networkdRadio(b, []string{adapter}, nothing); err != nil {
			t.Fatal(err)
		}
		if b.starts != starts {
			t.Fatal("SegAP started it")
		}
	}
	on()
	b.start()
	good := func(what string) {
		t.Helper()
		if b.conf != confText || b.file(boardDev) != "" || b.file(cableDev) != netplan || b.Files[heldRadios] == nil {
			t.Fatal(what, b.file(boardDev), b.file(cableDev))
		}
		if err := Conflicts(b); err != nil {
			t.Fatal(what, err)
		}
	}
	good("it started for the first time")
	on()
	good("SegAP looked again")
	b.networkd = "inactive"
	on()
	b.start()
	good("it was started again")
	b.networkd = "inactive"
	b.units = "wpa_supplicant@wlan9.service loaded active running WPA supplicant\n"
	b.link("wlan9", 31, facts.NetDev{MAC: "02:00:00:00:00:99", Type: "wlan"})
	b.Files[sysNet+"/wlan9/phy80211/macaddress"] = []byte("02:00:00:00:00:99\n")
	if err := networkdRadio(b, []string{adapter, "02:00:00:00:00:99"}, nothing); err == nil {
		t.Error("a radio in use was taken")
	}
	b.gone("wlan9")
	delete(b.links, "wlan9")
	if err := SystemdOff(b); err != nil {
		t.Fatal(err)
	}
	b.start()
	same(t, "put back", b.world(), before)
}

func TestBoardsLast(t *testing.T) {
	b := newNetbox(t)
	text := func() string {
		t.Helper()
		if err := SystemdOn(b); err != nil {
			t.Fatal(err)
		}
		return string(b.Files[facts.BoardsLastFile])
	}
	if s := text(); !strings.Contains(s, "RouteMetric=3000\nUseDNS=no\n") || !strings.Contains(s, "LinkLocalAddressing=no\n") || strings.Contains(s, "!") {
		t.Fatal(s)
	}
	board := `{"dst":"default","gateway":"192.168.60.1","dev":"` + boardDev + `","protocol":"dhcp","metric":3000}`
	cable := b.defaults
	for _, c := range []struct{ defaults, dns string }{
		{"[" + board + "]", "UseDNS=yes"}, // the cable is out: without names there is no internet
		{strings.Replace(cable, "]", ","+board+"]", 1), "UseDNS=no"},
		{"[" + strings.Replace(board, `"dhcp"`, `"83"`, 1) + "]", "UseDNS=no"}, // SegAP's own route
		{"", "UseDNS=no"},
	} {
		b.defaults = c.defaults
		if s := text(); !strings.Contains(s, c.dns) {
			t.Errorf("%s: %s", c.defaults, s)
		}
	}
	// The owner made a file for the board, as on the test board.
	b.Files[handMade] = []byte("[Match]\nProperty=ID_VENDOR_ID=303a\nName=e*\n\n[Network]\nDHCP=ipv4\n")
	b.defaults = "[" + board + "]" // then it is an uplink like any other
	if s := text(); !strings.Contains(s, userNote+boardSerial+"\n") || !strings.Contains(s, "\nProperty=!ID_SERIAL_SHORT=02000000000[Aa]\n") ||
		!strings.Contains(s, "UseDNS=no") || b.file(boardDev) != handMade {
		t.Fatal(s, b.file(boardDev))
	}
	reloads := b.reloads
	usbFiles := map[string][]byte{}
	for p, d := range b.Files {
		if strings.HasPrefix(p, "/sys/bus/usb/") {
			usbFiles[p] = d
			delete(b.Files, p)
		}
	}
	if text(); b.reloads != reloads {
		t.Error("forgotten when it is unplugged")
	}
	for p, d := range usbFiles {
		b.Files[p] = d
	}
	delete(b.Files, handMade)
	if s := text(); strings.Contains(s, boardSerial) || b.file(boardDev) != facts.BoardsLastFile {
		t.Error(s)
	}
}

func nothing() error { return nil }

func TestNetworkdBoards(t *testing.T) {
	on := func() *netbox {
		b := newNetbox(t)
		if err := SystemdOn(b); err != nil {
			t.Fatal(err)
		}
		return b
	}
	hold := func(b *netbox) error { return networkdBoards(b, []string{strings.ToLower(boardSerial)}, nothing) }
	give := func(b *netbox) error { return networkdBoards(b, nil, nothing) }
	held := func(b *netbox) string {
		if b.file(boardDev) != "" || b.file(cableDev) != netplan {
			return "networkd runs the board with " + b.file(boardDev)
		}
		return ""
	}
	everyNetFailure(t, on, hold, held, give)
	everyNetFailure(t, on, hold, held, func(b *netbox) error { // SystemdOff does it as well
		if err := SystemdOff(b); err != nil {
			return err
		}
		return SystemdOn(b)
	})
	b := on()
	if err := hold(b); err != nil || !strings.Contains(string(b.Files[boardFile]), "\nProperty=ID_VENDOR_ID=303a ID_SERIAL_SHORT=02000000000[Aa]\n") {
		t.Fatalf("%v %s", err, b.Files[boardFile])
	}
	before, reloads := b.world(), b.reloads
	if err := hold(b); err != nil || b.reloads != reloads {
		t.Error("a second time", err)
	}
	// The rest of the change fails: the board stays as it was.
	if err := networkdBoards(b, nil, func() error { return errors.New("no") }); err == nil {
		t.Error("no error")
	}
	same(t, "the rest failed", b.world(), before)
	if err := networkdBoards(b, []string{"nonsense"}, nothing); err == nil {
		t.Error("not a serial")
	}
	// Another board: this one goes back, to the last place.
	if err := networkdBoards(b, []string{"020000000000"}, nothing); err != nil || b.file(boardDev) != facts.BoardsLastFile {
		t.Error(err, b.file(boardDev))
	}
	// A file of the user's in front of SegAP's.
	b = on()
	b.Files[networkDir+"/00-mine.network"] = []byte("[Match]\nName=en*\n[Network]\nDHCP=yes\n")
	before = b.world()
	b.load()
	before["networkd: "+boardDev], before["networkd: "+cableDev] = networkDir+"/00-mine.network", networkDir+"/00-mine.network"
	if err := hold(b); err == nil || !strings.Contains(err.Error(), "doesn't let go of "+boardDev) {
		t.Error(err)
	}
	same(t, "refused", b.world(), before)
	// Files from when networkd ran the network.
	b = on()
	_ = hold(b)
	b.nm, b.networkd = "active", "inactive"
	if err := hold(b); err != nil || b.Files[boardFile] != nil {
		t.Error("with NetworkManager", err)
	}
	// systemctl fails: nobody knows who runs the network.
	b = on()
	b.nm = ""
	if err := hold(b); err == nil {
		t.Error("no error")
	}
}

func TestNetworkdRadio(t *testing.T) {
	mk := func() *netbox {
		b := newNetbox(t)
		b.Files[networkDir+"/50-wifi.network"] = []byte("[Match]\nType=wlan\n[Network]\nDHCP=yes\n")
		b.load()
		return b
	}
	hold := func(b *netbox) error { return networkdRadio(b, []string{adapter}, nothing) }
	give := func(b *netbox) error { return networkdRadio(b, nil, nothing) }
	everyNetFailure(t, mk, hold, func(b *netbox) string {
		if b.file("wlan1") != "" {
			return "networkd still runs wlan1"
		}
		return ""
	}, give)
	for unit, fix := range map[string]string{
		"wpa_supplicant@wlan1.service": "sudo systemctl disable --now wpa_supplicant@wlan1.service",
		"netplan-wpa-wlan1.service":    "sudo netplan apply",
	} {
		b := mk()
		before := b.world()
		b.units = unit + " loaded active running WPA supplicant\n"
		if err := hold(b); err == nil || !strings.Contains(err.Error(), fix) {
			t.Error(err)
		}
		same(t, unit, b.world(), before)
		b.units = ""
		if err := hold(b); err != nil {
			t.Fatal(err)
		}
		b.units = unit + " loaded active running WPA supplicant\n" // started by hand later: giving back must work
		if err := hold(b); err != nil {
			t.Error("held already:", err)
		}
		if err := give(b); err != nil {
			t.Error(err)
		}
	}
}

func TestNetworkdConflicts(t *testing.T) {
	for name, c := range map[string]struct {
		set  func(*netbox)
		want string // in the error; "": none
	}{
		"all is set": {func(b *netbox) {}, ""},
		"both programs": {func(b *netbox) { b.nm = "active" },
			"NetworkManager and systemd-networkd at the same time: only one of them"},
		"NetworkManager is starting": {func(b *netbox) { b.nm = "activating" }, "at the same time"},
		"networkd is reading":        {func(b *netbox) { b.networkd = "reloading"; delete(b.Files, NetworkdConf) }, "settings for it are missing"},
		"no settings": {func(b *netbox) { delete(b.Files, NetworkdConf) },
			"settings for it are missing (" + NetworkdConf + "). So start SegAP again, which writes them: sudo systemctl restart segap"},
		"a later file says otherwise": {func(b *netbox) {
			b.Files["/etc/systemd/networkd.conf.d/99-x.conf"] = []byte("[Network]\nManageForeignRoutingPolicyRules = yes\n")
		}, "remove the line ManageForeignRoutingPolicyRules from the file /etc/systemd/networkd.conf.d/99-x.conf"},
		"an earlier file says otherwise": {func(b *netbox) {
			b.Files["/etc/systemd/networkd.conf.d/10-x.conf"] = []byte("[Network]\nManageForeignRoutingPolicyRules=yes\nManageForeignRoutes=yes\n")
		}, ""},
		"not read yet": {func(b *netbox) { b.Files[confState] = []byte("without start2\n") }, "hasn't read SegAP's settings yet: run: sudo systemctl restart"},
		"read since":   {func(b *netbox) { b.Files[confState] = []byte("without start1\n") }, ""},
		"a file in front": {func(b *netbox) {
			b.Files[networkDir+"/01-all.network"] = []byte("[Match]\nType=ether\n[Network]\nDHCP=yes\n")
		}, "(sg1): the file " + networkDir + "/01-all.network fits them and comes before SegAP's 03-segap.network"},
		"a file in front, for bridges": {func(b *netbox) {
			b.Files["/usr/lib/systemd/network/02-br.network"] = []byte("[Match]\nKind=bridge\n[Network]\nDHCP=yes\n")
		}, "(br-sg-g1)"},
		"a file in front, for other interfaces": {func(b *netbox) {
			b.Files[networkDir+"/01-mine.network"] = []byte("[Match]\nName=e* docker*\n[Network]\nDHCP=yes\n")
		}, ""},
		"a file behind": {func(b *netbox) {
			b.Files[networkDir+"/50-all.network"] = []byte("[Match]\nName=*\n[Network]\nDHCP=yes\n")
		}, ""},
		"no file, and nobody else wants them": {func(b *netbox) { delete(b.Files, NetworkFile); b.load() }, ""},
		"no file, and a general one": {func(b *netbox) {
			delete(b.Files, NetworkFile)
			b.Files[networkDir+"/50-all.network"] = []byte("[Match]\nName=*\n[Network]\nDHCP=yes\n")
		}, "settings for it are missing (" + NetworkFile + ")"},
		"it runs one, against its files": {func(b *netbox) {
			b.link("br-sg-g7", 20, facts.NetDev{Type: "bridge", Props: map[string]string{}})
			b.read = map[string][]byte{networkDir + "/50-all.network": []byte("[Match]\nName=br*\n[Network]\nDHCP=yes\n")}
		}, "(br-sg-g7): make it read its files again: sudo networkctl reload"},
	} {
		b := newNetbox(t)
		if err := SystemdOn(b); err != nil {
			t.Fatal(err)
		}
		c.set(b)
		before := b.world()
		err := Conflicts(b)
		var e *ConflictError
		if c.want == "" && err != nil || c.want != "" && (!errors.As(err, &e) || !strings.Contains(err.Error(), c.want)) {
			t.Errorf("%s: %v", name, err)
		}
		same(t, name, b.world(), before)
	}
	// A user's file for everything takes Tailscale's address away.
	b := newNetbox(t)
	if err := SystemdOn(b); err != nil {
		t.Fatal(err)
	}
	b.Files[networkDir+"/50-all.network"] = []byte("[Match]\nName=*\n[Network]\nDHCP=yes\n")
	b.load()
	if err := SystemdOn(b); err != nil { // the settings are in force: no restart
		t.Fatal(err)
	}
	if w, err := Coexist(b, bridges); err != nil || len(w) != 1 || !strings.Contains(w[0], "tailscale0") {
		t.Errorf("%q %v", w, err)
	}
}

func TestNetworkdLinks(t *testing.T) {
	text, err := os.ReadFile("../facts/testdata/mq-links.txt") // recorded on the board
	if err != nil {
		t.Fatal(err)
	}
	f := system.NewFake()
	f.Queries["networkctl --no-pager --no-legend --full list"] = string(text)
	links, err := networkdLinks(f)
	if err != nil || len(links) != 8 || links["end0"] != "configuring" || links[boardDev] != "configured" || links["usbotg0"] != "unmanaged" {
		t.Fatal(links, err)
	}
	for state, want := range map[string]bool{"configured": true, "configuring": true, "failed": true, "pending": true, "unmanaged": false, "": false} {
		if networkdRuns(state) != want {
			t.Error(state)
		}
	}
}

// The names in SegAP's file are those the program gives.
func TestOwnNames(t *testing.T) {
	f := system.NewFake()
	f.Files[NetworkFile] = []byte(ownText)
	files, err := facts.NetFiles(f)
	if err != nil || len(files) != 1 || !files[0].Unmanaged {
		t.Fatal(files, err)
	}
	for name, want := range map[string]bool{"br-sg-g1": true, "br-sgh0123456789ab": true, "segap-2g": true, "segap-5g-v12": true, "sg1": true,
		"sg12": true, "sg250": true, "sg250p": true, "sg": false, "sgx": false, "eth0": false, "end0": false, boardDev: false, "wlan0": false,
		"tailscale0": false, "usbotg0": false, "br-0123456789ab": false} {
		if files[0].Fits(facts.NetDev{Names: []string{name}}) != want {
			t.Errorf("%s: %v", name, !want)
		}
	}
	// None is caught by netplan's e*, lan* and wan*.
	for _, d := range ownSamples {
		for _, n := range []string{"e", "lan", "wan"} {
			if strings.HasPrefix(d.Names[0], n) {
				t.Error(d.Names)
			}
		}
		if !files[0].Fits(d) {
			t.Error(d.Names)
		}
	}
}

// alone is a netbox without NetworkManager whose adapter is switched off (rfkill).
func alone(t *testing.T) *netbox {
	b := newNetbox(t)
	b.noNM = true
	b.Files[networkDir+"/50-wifi.network"] = []byte("[Match]\nType=wlan\n[Network]\nDHCP=yes\n")
	b.Files[sysPhys+"/phy1/macaddress"] = []byte(adapter + "\n")
	b.Files[sysRfkill+"/rfkill1/type"], b.Files[sysRfkill+"/rfkill1/name"] = []byte("wlan\n"), []byte("phy1\n")
	b.Files[sysRfkill+"/rfkill1/soft"] = []byte("1") // as SegAP writes it
	b.load()
	return b
}

// HoldRadio, HoldBoards and ReleaseHeld as the backend calls them.
func TestHoldWithNetworkd(t *testing.T) {
	hold := func(b *netbox) error {
		if err := HoldRadio(b, adapter, true); err != nil {
			return err
		}
		if err := HoldBoards(b, []string{boardSerial}); err != nil {
			return errors.Join(err, HoldRadio(b, adapter, false)) // for everyNetFailure
		}
		return nil
	}
	held := func(b *netbox) string {
		switch {
		case b.file("wlan1") != "" || b.file(boardDev) != "":
			return "networkd still runs one of them"
		case b.file(cableDev) != netplan:
			return "networkd lost the cable"
		case b.val(sysRfkill+"/rfkill1/soft") != "0":
			return "the radio stays off"
		}
		if macs, err := HeldRadios(b); err != nil || strings.Join(macs, " ") != adapter {
			return fmt.Sprint(macs, err)
		}
		return ""
	}
	give := func(b *netbox) error { return errors.Join(HoldRadio(b, adapter, false), HoldBoards(b, nil)) }
	everyNetFailure(t, func() *netbox { return alone(t) }, hold, held, give)
	everyNetFailure(t, func() *netbox { return alone(t) }, hold, held, func(b *netbox) error { return ReleaseHeld(b) })

	b := alone(t)
	if err := hold(b); err != nil {
		t.Fatal(err)
	}
	// The radio goes on when networkd has let go of it, and off before networkd has it back.
	at := func(call string) int {
		for i, c := range b.Calls {
			if strings.HasPrefix(c, call) {
				return i
			}
		}
		t.Fatalf("%s: %q", call, b.Calls)
		return -1
	}
	if at("cat > "+heldRadios) > at("echo 0 > "+sysRfkill) {
		t.Errorf("%q", b.Calls)
	}
	calls, reloads := len(b.Calls), b.reloads
	if err := hold(b); err != nil || len(b.Calls) != calls || b.reloads != reloads {
		t.Error("a second time", err)
	}
	// The system shuts down: the next boot begins with the radio and the board in SegAP's hands.
	b.state = "stopping"
	if err := ReleaseHeld(b); err != nil || held(b) != "" || b.Files[heldRadios] == nil || b.Files[boardFile] == nil {
		t.Error("at a shutdown", err)
	}

	// The device's own Wi-Fi connection uses it: nothing changes, and the message says what to do.
	b = alone(t)
	b.units = "wpa_supplicant@wlan1.service loaded active running WPA supplicant\n"
	before := b.world()
	if err := HoldRadio(b, adapter, true); err == nil || !strings.Contains(err.Error(), "sudo systemctl disable --now wpa_supplicant@wlan1.service") {
		t.Error(err)
	}
	same(t, "in use", b.world(), before)
}
