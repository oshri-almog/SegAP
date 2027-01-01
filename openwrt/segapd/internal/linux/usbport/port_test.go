package usbport

import (
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func TestOffIsTheDefault(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	b.role(Off, "10.55.0.1")
	if !slices.Equal(b.order, []string{"acm.usb0", "ncm.usb0"}) {
		t.Errorf("the console must be the first function: %v", b.order)
	}
	for f, want := range map[string]string{"/idVendor": "0x1d6b", "/idProduct": "0x0104", "/strings/0x409/manufacturer": "SegAP",
		"/strings/0x409/serialnumber": "020000000001", "/functions/acm.usb0/protocol": "0", "/functions/ncm.usb0/ifname": "usbotg%d",
		"/functions/ncm.usb0/os_desc/interface.ncm/compatible_id": "WINNCM", "/UDC": "musb-hdrc.4.auto"} {
		if got := readTrim(b, gadget+f); got != want {
			t.Errorf("%s = %q, want %q", f, got, want)
		}
	}
	for _, want := range []string{
		"ip -4 addr replace 10.55.0.1/28 dev usbotg0 noprefixroute",
		"ip -4 route replace 10.55.0.0/28 dev usbotg0 proto static scope link src 10.55.0.1 metric 2000",
		"systemctl restart segap-usbport-dhcp.service",
		"systemctl start --no-block segap-usbport-console.service",
	} {
		if !b.HasCall(want) {
			t.Errorf("missing: %s", want)
		}
	}
	conf := string(b.Files[dnsmasqConf])
	if !strings.Contains(conf, "port=0\n") || !strings.Contains(conf, "dhcp-option=3\n") || !strings.Contains(conf, "dhcp-option=6\n") ||
		!strings.Contains(conf, "dhcp-range=10.55.0.2,10.55.0.9,255.255.255.240,10m\n") {
		t.Errorf("off offers more than an address:\n%s", conf)
	}
	if _, ok := b.Files[File]; ok {
		t.Error("bringing the port up must not store settings")
	}
}

func TestAChangeWaitsForKeep(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	pd, err := b.p.Set(with(Lan), ByUser)
	b.must(err)
	if !b.watching || pd.Address != "192.168.198.1" {
		t.Fatalf("%v %+v", b.watching, pd)
	}
	if in := b.p.Get().Pending; in.From != Off || in.To != Lan || in.SecondsLeft != 182 {
		t.Errorf("%+v", in)
	}
	if err := b.p.Keep(); err == nil {
		t.Error("kept before it was made")
	}
	b.run(2)
	b.role(Off, "10.55.0.1") // the answer gets out first
	if _, err := b.p.Set(with(Wan), ByUser); err == nil {
		t.Error("two changes at once")
	}
	b.run(2)
	b.role(Lan, "192.168.198.1")
	b.stored(Off)
	if c := b.p.Get().Config; c.Role != Lan {
		t.Errorf("the page shows the settings of %s", c.Role)
	}
	b.run(100)
	b.role(Lan, "192.168.198.1")
	b.must(b.p.Keep())
	b.stored(Lan)
	b.run(300)
	b.role(Lan, "192.168.198.1")
	if b.plugs != 2 {
		t.Errorf("on the cable %d times", b.plugs)
	}
	if n := strings.Count(b.Changes(), "mkdir "+acmFunc); n != 1 {
		t.Errorf("the console was made %d times: it has to stay", n)
	}
	b.reboot()
	b.role(Lan, "192.168.198.1")
}

func TestNobodyKeepsIt(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	_, err := b.p.Set(with(Lan), ByUser)
	b.must(err)
	b.run(175)
	b.role(Lan, "192.168.198.1")
	b.run(15)
	b.role(Off, "10.55.0.1")
	g := b.p.Get()
	if g.Pending != nil || !strings.Contains(g.State.Notice, "nobody pressed Keep") {
		t.Errorf("%+v", g.State)
	}
	if err := b.p.Keep(); err == nil {
		t.Error("kept what is gone")
	}
	b.stored(Off)
}

func TestGoBackNow(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	_, err := b.p.Set(with(Lan), ByUser)
	b.must(err)
	b.must(b.p.Revert()) // before it is made: nothing happens
	b.run(10)
	b.role(Off, "10.55.0.1")
	if b.plugs != 1 {
		t.Error("the device left the cable")
	}
	_, err = b.p.Set(with(Lan), ByUser)
	b.must(err)
	b.run(10)
	b.must(b.p.Revert())
	b.run(5)
	b.role(Off, "10.55.0.1")
	if err := b.p.Revert(); err == nil {
		t.Error("nothing to go back from")
	}
}

func TestRestartBringsTheOldRoleBack(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	_, err := b.p.Set(with(Wan), ByUser)
	b.must(err)
	b.run(20)
	b.role(Wan, "")
	b.reboot()
	b.role(Off, "10.55.0.1")
	if b.p.Get().Pending != nil {
		t.Error("the change still waits")
	}
}

// The most important one: WAN on a computer that doesn't share its internet.
func TestHostWithoutDhcpGetsTheOldRoleBack(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	_, err := b.p.Set(with(Wan), ByHost)
	b.must(err)
	b.run(85)
	b.role(Wan, "")
	b.run(15)
	b.role(Off, "10.55.0.1")
	if !strings.Contains(b.p.Get().State.Notice, "didn't use the new link") {
		t.Error(b.p.Get().State.Notice)
	}
}

func TestTheLinkProvesItself(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	b.lease("pc", "10.55.0.3") // an old lease is no proof of the new link
	_, err := b.p.Set(with(Lan), ByHost)
	b.must(err)
	b.run(20)
	b.stored(Off)
	b.lease("pc", "192.168.198.150")
	b.answers["192.168.198.150"] = false
	b.run(20)
	b.stored(Off) // it took an address, but it is gone
	b.answers["192.168.198.150"] = true
	b.run(5)
	b.stored(Lan)
	if l := b.p.Get(); l.Pending != nil || l.State.HostName != "pc" || l.State.HostAddress != "192.168.198.150" {
		t.Errorf("%+v", l)
	}

	// A SegAP host with its fixed addresses.
	_, err = b.p.Set(with(Wan, func(c *Config) {
		c.Wan = WanConfig{IP: "10.48.1.2", Prefix: 24, Gateway: "10.48.1.1", DNS1: "10.48.1.1", Prefer: "last"}
	}), ByHost)
	b.must(err)
	b.run(10)
	b.role(Wan, "10.48.1.2")
	b.stored(Lan)
	if b.HasCall("ip -4 route replace default") {
		t.Error("a default route before the gateway has answered")
	}
	b.answers["10.48.1.1"] = true
	b.run(20)
	b.stored(Wan)
	if !b.HasCall("ip -4 route replace default via 10.48.1.1 dev usbotg0 proto static metric 2000 onlink") {
		t.Error("no default route")
	}

	// Off needs no proof: the host doesn't use the link after it.
	_, err = b.p.Set(with(Off), ByHost)
	b.must(err)
	b.run(4)
	b.stored(Off)
	b.role(Off, "10.55.0.1")
}

func TestAFailedChangeGoesBackAtOnce(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	_, err := b.p.Set(with(Lan), ByUser)
	b.must(err)
	exec := b.OnExec
	b.OnExec = func(argv []string) error {
		if strings.Contains(strings.Join(argv, " "), "192.168.198.1/24") {
			return errors.New("no")
		}
		return exec(argv)
	}
	b.run(8)
	b.role(Off, "10.55.0.1")
	if g := b.p.Get(); g.Pending != nil || !strings.Contains(g.State.Notice, "didn't work") {
		t.Errorf("%+v", g)
	}
}

func TestTheWatcherDiesInTheMiddle(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	_, err := b.p.Set(with(Lan), ByUser)
	b.must(err)
	exec := b.OnExec
	kill := func(argv []string) error {
		if strings.HasPrefix(strings.Join(argv, " "), "ip link set") {
			panic("killed")
		}
		return exec(argv)
	}
	die := func() {
		defer func() { recover(); b.w = &watcher{p: b.p} }()
		b.run(5)
	}
	b.OnExec = kill
	die()
	b.OnExec = exec
	b.run(5)
	b.role(Lan, "192.168.198.1") // a new one goes on
	b.run(200)
	b.role(Off, "10.55.0.1")

	// Always at the same place: then the change is what kills it.
	_, err = b.p.Set(with(Lan), ByUser)
	b.must(err)
	b.OnExec = kill
	die()
	die()
	b.OnExec = exec
	b.run(5)
	b.role(Off, "10.55.0.1")
	if g := b.p.Get(); g.Pending != nil || !strings.Contains(g.State.Notice, "didn't work") {
		t.Errorf("%+v", g)
	}
}

func TestNoChangeWithoutAWayBack(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	b.Fail["systemctl start "+unitWatch] = errors.New("no such unit")
	if _, err := b.p.Set(with(Lan), ByUser); err == nil || b.p.Get().Pending != nil {
		t.Error(err)
	}
}

func TestWaitsForTheOtherSettings(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	b.Files["/etc/segap/pending.json"] = []byte(`{"token":"x","bootId":"boot-1"}`)
	if _, err := b.p.Set(with(Lan), ByUser); err == nil {
		t.Error("two changes that can go back")
	}
	b.Files["/etc/segap/pending.json"] = []byte(`{"token":"x","bootId":"boot-0"}`) // of an earlier start
	_, err := b.p.Set(with(Lan), ByUser)
	b.must(err)
}

func TestSettingsWithoutARiskAreStoredAtOnce(t *testing.T) {
	b := newBoard(t)
	b.Files[File] = []byte(`{"role":"lan"}`)
	b.onward = true
	b.must(b.p.Up())
	pd, err := b.p.Set(with(Lan, func(c *Config) { c.Lan.HomeNetwork, c.HostMaySwitch = false, false }), ByUser)
	if err != nil || pd != nil {
		t.Fatal(pd, err)
	}
	if c, _ := Load(b); c.Lan.HomeNetwork || c.HostMaySwitch {
		t.Errorf("%+v", c)
	}
	if b.plugs != 1 || !strings.Contains(string(b.Files[dnsmasqConf]), "stop-dns-rebind") {
		t.Error("the running port doesn't have them")
	}
	if string(b.Files[PrevFile]) != `{"role":"lan"}` {
		t.Error("no copy of the settings before")
	}
	// Closing the management over USB can lock somebody out, but needs no re-plug.
	if pd, err = b.p.Set(with(Lan, func(c *Config) { c.Manage = false }), ByUser); err != nil || pd == nil {
		t.Fatal(pd, err)
	}
	b.run(5)
	if b.plugs != 1 || strings.Contains(b.guard, "tcp dport") {
		t.Errorf("%d plugs\n%s", b.plugs, b.guard)
	}
	b.run(200)
	if !strings.Contains(b.guard, "tcp dport") {
		t.Error("still closed")
	}
}

// The rows that server/pi-web/src/pages/usbport/usbPort.test.ts has too ("needsKeep").
func TestWhatWaitsForKeep(t *testing.T) {
	fixed := with(Wan, func(c *Config) { c.Wan = WanConfig{IP: "10.48.1.2", Prefix: 24, Gateway: "10.48.1.1", Prefer: "last"} })
	but := func(c Config, change func(*Config)) Config { change(&c); return c }
	for name, x := range map[string]struct {
		now, next Config
		keep      bool
	}{
		"another role":                {with(Lan), with(Wan), true},
		"the switches in LAN":         {with(Lan), with(Lan, func(c *Config) { c.Lan.HomeNetwork, c.Lan.CanReach, c.HostMaySwitch = false, []string{"g1"}, false }), false},
		"the way to the home network": {with(Lan, func(c *Config) { c.Lan.Internet = false }), with(Lan, func(c *Config) { c.Lan.Internet, c.Lan.HomeRoute = false, true }), true},
		"that way with internet":      {with(Lan), with(Lan, func(c *Config) { c.Lan.HomeRoute = true }), false},
		"a network without internet":  {with(Lan, func(c *Config) { c.Lan.Internet = false }), with(Lan, func(c *Config) { c.Lan.Internet, c.Lan.CanReach = false, []string{"g1"} }), true},
		"an address without a route":  {with(Lan, func(c *Config) { c.Lan.Internet = false }), with(Lan, func(c *Config) { c.Lan.Internet, c.Lan.HomeNetwork = false, false }), false},
		"internet in LAN":             {with(Lan), with(Lan, func(c *Config) { c.Lan.Internet = false }), true},
		"no gateway in either way":    {with(Lan, func(c *Config) { c.Lan.OfferGateway = false }), with(Lan, func(c *Config) { c.Lan.Internet, c.Lan.OfferGateway = false, false }), false},
		"the address in LAN":          {with(Lan), with(Lan, func(c *Config) { c.Lan.IP = "192.168.50.1" }), true},
		"the gateway in LAN":          {with(Lan), with(Lan, func(c *Config) { c.Lan.OfferGateway = false }), true},
		"management in LAN":           {with(Lan), with(Lan, func(c *Config) { c.Manage = false }), true},
		"management in Off":           {with(Off), with(Off, func(c *Config) { c.Manage = false }), false},
		"the priority in WAN":         {with(Wan), with(Wan, func(c *Config) { c.Wan.Prefer = "first" }), true},
		"DHCP in WAN":                 {fixed, with(Wan), true},
		"the address in WAN":          {fixed, but(fixed, func(c *Config) { c.Wan.IP = "10.48.1.3" }), true},
		"DNS in WAN":                  {fixed, but(fixed, func(c *Config) { c.Wan.DNS1 = "1.1.1.1" }), true},
		"what DHCP leaves unused": {with(Wan), with(Wan, func(c *Config) {
			c.Wan.IP, c.Wan.Prefix, c.Wan.Gateway, c.Wan.DNS1, c.Wan.DNS2 = "10.48.1.3", 28, "10.48.1.4", "1.1.1.1", "8.8.8.8"
		}), false},
		"the settings of LAN in WAN": {with(Wan), with(Wan, func(c *Config) { c.Lan.IP = "192.168.50.1" }), false},
	} {
		if x.now.needsConfirm(x.next) != x.keep {
			t.Errorf("%s: want %v", name, x.keep)
		}
	}
}

func TestStoredButNotInForceYet(t *testing.T) {
	b := newBoard(t)
	b.Files[File] = []byte(`{"role":"lan"}`)
	b.onward = true
	b.must(b.p.Up())
	works := b.OnExec
	b.OnExec = func(argv []string) error {
		if strings.Join(argv, " ") == "systemctl restart "+unitDHCP {
			return errors.New("no memory")
		}
		return works(argv)
	}
	closed := with(Lan, func(c *Config) { c.Lan.HomeNetwork = false })
	pd, err := b.p.Set(closed, ByUser)
	if pd != nil || err != nil || !strings.Contains(b.p.Warning, "stored") || !strings.Contains(b.p.Warning, "no memory") {
		t.Fatalf("%v %v %q", pd, err, b.p.Warning)
	}
	if c, _ := Load(b); c.Lan.HomeNetwork {
		t.Error("not stored")
	}
	if n := b.p.Get().State.Notice; !strings.Contains(n, lagging) {
		t.Errorf("%q", n)
	}
	if z := LanZone(b); z == nil || z.HomeNetwork {
		t.Error("SegAP's firewall has to close it all the same")
	}
	// The same once more is a new try, and the watcher tries, too.
	if _, err := b.p.Set(closed, ByUser); err != nil || b.p.Warning == "" {
		t.Error(err)
	}
	b.OnExec = works
	b.run(70)
	if l := b.p.Get().State; l.Notice != "" || l.Role != Lan || b.p.state().Config.Lan.HomeNetwork || b.plugs != 1 {
		t.Errorf("%+v %d plugs", l, b.plugs)
	}
	if _, err := b.p.Set(closed, ByUser); err != nil || b.p.Warning != "" {
		t.Error(err, b.p.Warning)
	}
	// A role that doesn't work now isn't tried by the way: that would take the port off the cable each time.
	b.must(b.p.store(with(Wan)))
	b.run(100)
	b.role(Lan, "192.168.198.1")
}

// Switching "Internet" changes what the host is offered: it asks anew only after a re-plug, which can cut somebody off.
func TestInternetOffTakesTheGatewayBack(t *testing.T) {
	b := newBoard(t)
	b.Files[File] = []byte(`{"role":"lan"}`)
	b.onward = true
	b.must(b.p.Up())
	conf := func() string { return string(b.Files[dnsmasqConf]) }
	if !strings.Contains(conf(), "dhcp-option=3,192.168.198.1\n") || strings.Contains(conf(), "=121") {
		t.Errorf("no gateway:\n%s", conf())
	}
	closed := with(Lan, func(c *Config) { c.Lan.Internet = false })
	pd, err := b.p.Set(closed, ByUser)
	if err != nil || pd == nil {
		t.Fatal(pd, err)
	}
	b.run(5)
	b.must(b.p.Keep())
	if b.plugs != 2 || !strings.Contains(conf(), "dhcp-option=3\n") || !strings.Contains(conf(), "dhcp-option=6\n") ||
		strings.Contains(conf(), "=121") || strings.Contains(conf(), "MSFT") || !strings.Contains(conf(), ",5m\n") {
		t.Errorf("%d plugs, the host would lose its own internet or its own home network:\n%s", b.plugs, conf())
	}
	closed.Lan.HomeRoute = true
	if pd, err := b.p.Set(closed, ByUser); err != nil || pd == nil {
		t.Error(pd, err)
	}
	b.run(5)
	b.must(b.p.Keep())
	if b.plugs != 2 || !strings.Contains(conf(), "dhcp-option=121,192.0.2.0/24,192.168.198.1\n") {
		t.Errorf("%d plugs, no way to the home network:\n%s", b.plugs, conf())
	}
	// The home network is another one now. Windows would keep the route to the old one.
	b.addrs = `[{"ifname":"eth0","addr_info":[{"local":"198.51.100.10","prefixlen":24}]}]`
	b.routes = `[{"dst":"default","gateway":"198.51.100.1","dev":"eth0"},{"dst":"198.51.100.0/24","dev":"eth0"}]`
	b.w.net = true
	b.run(20)
	if b.plugs != 3 || !strings.Contains(conf(), "dhcp-option=121,198.51.100.0/24,192.168.198.1\n") {
		t.Errorf("%d plugs\n%s", b.plugs, conf())
	}
	closed.Lan.HomeNetwork = false
	if pd, err := b.p.Set(closed, ByUser); err != nil || pd == nil {
		t.Error(pd, err)
	}
	b.run(5)
	if b.plugs != 4 || strings.Contains(conf(), "=121") {
		t.Errorf("a route to a closed network:\n%s", conf())
	}
}

func TestWhatTheCommandSays(t *testing.T) {
	for _, x := range []struct {
		in         PendingInfo
		now, first string
		address    bool
	}{
		{PendingInfo{From: Off, To: Lan, NewAddress: "192.168.198.1"}, "10.55.0.1", "The USB port changes from Off to LAN in 2 seconds.", true},
		{PendingInfo{From: Lan, To: Lan, NewAddress: "192.168.198.1"}, "192.168.198.1", "The USB port stays LAN and gets the new settings in 2 seconds.", false},
		{PendingInfo{From: Lan, To: Lan, NewAddress: "192.168.50.1"}, "192.168.198.1", "The USB port stays LAN and gets the new settings in 2 seconds.", true},
		{PendingInfo{From: Lan, To: Wan}, "192.168.198.1", "The USB port changes from LAN to WAN in 2 seconds.", false},
	} {
		if s := x.in.text(x.now); !strings.HasPrefix(s, x.first+"\n") || strings.Contains(s, "Its new address: "+x.in.NewAddress+"\n") != x.address {
			t.Errorf("%+v: %s", x.in, s)
		}
	}
}

func TestWhatWaitsInTheStatus(t *testing.T) {
	for in, want := range map[PendingInfo]string{
		{From: Off, To: Lan, SecondsLeft: 9}: "Off to LAN goes back in 9 seconds unless you run: segapd usbport keep\n",
		{From: Lan, To: Lan, SecondsLeft: 9}: "The new settings go back in 9 seconds unless you run: segapd usbport keep\n",
	} {
		if s := (&Status{Supported: true, Pending: &in}).text(); !strings.Contains(s, "Waiting:  "+want) {
			t.Error(s)
		}
	}
}

func TestChecks(t *testing.T) {
	for name, c := range map[string]Config{
		"role":         with("both"),
		"public":       with(Lan, func(c *Config) { c.Lan.IP = "8.8.8.8" }),
		"in the range": with(Lan, func(c *Config) { c.Lan.IP = "192.168.180.150" }),
		"network":      with(Lan, func(c *Config) { c.Lan.IP = "192.168.180.0" }),
		"id":           with(Lan, func(c *Config) { c.Lan.CanReach = []string{"a b"} }),
		"prefer":       with(Wan, func(c *Config) { c.Wan.Prefer = "" }),
		"no address":   with(Wan, func(c *Config) { c.Wan.DHCP = false }),
		"gateway":      with(Wan, func(c *Config) { c.Wan.DHCP, c.Wan.IP, c.Wan.Gateway = false, "10.48.1.2", "10.49.1.1" }),
		"public wan": with(Wan, func(c *Config) {
			c.Wan.DHCP, c.Wan.IP, c.Wan.Prefix, c.Wan.Gateway = false, "8.0.0.2", 24, "8.0.0.1"
		}),
		"wide wan": with(Wan, func(c *Config) {
			c.Wan.DHCP, c.Wan.IP, c.Wan.Prefix, c.Wan.Gateway = false, "10.48.1.2", 8, "10.48.1.1"
		}),
		"dns": with(Wan, func(c *Config) { c.Wan.DNS1 = "one.example" }),
	} {
		if c.Check() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	for _, c := range []Config{Default(), with(Lan, func(c *Config) { c.Lan.IP = "10.1.2.3" }), with(Wan)} {
		if err := c.Check(); err != nil {
			t.Error(err)
		}
	}
	if _, err := Merge(Default(), []byte(`{"role":"lan","password":"x"}`)); err == nil {
		t.Error("an unknown key")
	}
	c, err := Merge(with(Lan, func(c *Config) { c.Lan.IP = "192.168.180.1" }), []byte(`{"lan":{"internet":false,"canReach":["a","a"]}}`))
	if err != nil || c.Role != Lan || c.Lan.IP != "192.168.180.1" || c.Lan.Internet || !c.Lan.HomeNetwork || len(c.Lan.CanReach) != 1 {
		t.Errorf("%+v %v", c, err)
	}
}

func TestUnreadableSettingsAreOff(t *testing.T) {
	b := newBoard(t)
	b.Files[File] = []byte(`{"role":"la`)
	b.must(b.p.Up())
	b.role(Off, "10.55.0.1")
}

func TestARoleThatCantWorkIsOff(t *testing.T) {
	b := newBoard(t)
	delete(b.Files, "/usr/sbin/udhcpc")
	if _, err := b.p.Set(with(Wan), ByUser); err == nil || !strings.Contains(err.Error(), "udhcpc") {
		t.Error(err)
	}
	b.Files[File] = []byte(`{"role":"wan"}`)
	b.must(b.p.Up())
	b.role(Off, "10.55.0.1")
	if n := b.p.Get().State.Notice; !strings.Contains(n, "udhcpc") {
		t.Error(n)
	}
}

func TestOffAlwaysWorks(t *testing.T) {
	b := newBoard(t)
	delete(b.Files, "/usr/sbin/dnsmasq")
	if _, err := b.p.Set(with(Lan), ByUser); err == nil || !strings.Contains(err.Error(), "dnsmasq") {
		t.Error(err)
	}
	b.Files[File] = []byte(`{"role":"lan"}`)
	b.must(b.p.Up())
	b.role(Off, "10.55.0.1")
	if n := b.p.Get().State.Notice; !strings.Contains(n, "10.55.0.2") || !strings.Contains(n, "works as Off") {
		t.Error(n)
	}
	b.Files[File] = []byte(`{"role":"off"}`)
	b.must(b.p.bringStored())
	if _, err := b.p.Set(with(Off, func(c *Config) { c.HostMaySwitch = false }), ByUser); err != nil {
		t.Errorf("a setting that is stored is reported as failed: %v", err)
	}
	if st := b.p.state(); st.Config.HostMaySwitch || !strings.Contains(st.Trouble, "10.55.0.2") {
		t.Errorf("%+v", st)
	}
}

func TestDownFreesTheConsoleFirst(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	b.ttyOpen = true
	b.must(b.p.Down())
	if len(b.links) != 0 || b.dirs[gadget] {
		t.Errorf("left: %v %v", b.links, b.dirs)
	}
	plugs := b.plugs
	b.run(60)
	if b.plugs != plugs {
		t.Error("the watcher brought it back")
	}
	if b.watching {
		t.Error("the watcher runs without a port")
	}
	b.must(b.p.Up())
	b.role(Off, "10.55.0.1")
	if !b.watching {
		t.Error("up again, but nobody watches: systemd doesn't start the watcher in a restart of the unit")
	}

	b.p.FreeTTY = func(string) string { return "bash" }
	if err := b.p.Down(); err == nil || !b.dirs[acmFunc] {
		t.Error("removed under a program")
	}
}

func TestFiftyChanges(t *testing.T) {
	b := newBoard(t)
	b.must(b.p.Up())
	b.ttyOpen = true // it stays open all the time
	for i := 0; i < 50; i++ {
		_, err := b.p.Set(with([]string{Lan, Wan, Off}[i%3]), ByUser)
		b.must(err)
		b.run(6)
		b.must(b.p.Keep())
	}
	if len(b.order) != 2 || b.order[0] != "acm.usb0" || b.plugs != 51 {
		t.Errorf("%v, %d plugs", b.order, b.plugs)
	}
}

func TestAnotherGadgetHasThePort(t *testing.T) {
	b := newBoard(t)
	b.dirs[gadgetRoot+"/rescue"] = true
	b.Files[gadgetRoot+"/rescue/UDC"] = []byte("musb-hdrc.4.auto\n")
	if err := b.p.Up(); err == nil || !strings.Contains(err.Error(), "rescue") {
		t.Error(err)
	}
	// A driver of its own shows only at the controller.
	b = newBoard(t)
	b.Files[udcDir+"/musb-hdrc.4.auto/function"] = []byte("g_ether\n")
	if err := b.p.Up(); err == nil || !strings.Contains(err.Error(), "modprobe -r g_ether") || b.plugs != 0 {
		t.Error(err)
	}
	b.Files[udcDir+"/musb-hdrc.4.auto/function"] = []byte("\n")
	b.must(b.p.Up())
	b.must(b.p.bringStored())
}

func TestSupport(t *testing.T) {
	b := newBoard(t)
	b.Dirs[udcDir] = nil
	for model, want := range map[string]string{
		"Raspberry Pi Zero 2 W Rev 1.0": "dtoverlay=dwc2", "Raspberry Pi 4 Model B Rev 1.4": "dtoverlay=dwc2,dr_mode=peripheral",
		"Raspberry Pi 3 Model B Plus Rev 1.3": "", "Some Board": "",
	} {
		b.Files["/proc/device-tree/model"] = []byte(model + "\x00")
		g := b.p.Get()
		if g.Supported || g.Reason == "" || (want == "") != (g.Hint == "") || !strings.HasSuffix(g.Hint, want) {
			t.Errorf("%s: %+v", model, g)
		}
	}
	b.Files["/proc/device-tree/model"] = []byte("Raspberry Pi Zero 2 W")
	b.Files["/boot/firmware/config.txt"] = []byte("[all]\ndtoverlay=dwc2\n")
	if g := b.p.Get(); !strings.Contains(g.Hint, "Restart") {
		t.Error(g.Hint)
	}
	if _, err := b.p.Set(with(Lan), ByUser); err == nil {
		t.Error("a change without a port")
	}

	// The port works as a host: the board may be connected through it. Hubs of the board itself don't count.
	b.Dirs["/sys/bus/usb/devices"] = []string{"usb1", "1-0:1.0"}
	for _, x := range []struct {
		model, config string
		plugged       bool
		reason, hint  string
	}{
		{"Zero 2 W", "dtoverlay=dwc2,dr_mode=host", false, "a host now", "replace the line dtoverlay=dwc2,dr_mode=host in "},
		{"4 Model B", "[all]\n dtoverlay=dwc2,g-tx-fifo-size=8,dr_mode=host", false, "a host now", "by this one and restart the board: dtoverlay=dwc2,dr_mode=peripheral"},
		{"Zero 2 W", "", true, "a host now", "can't be reached any more. To change it all the same, add this line"},
		{"Zero 2 W", "dtoverlay=dwc2", true, "until the board restarts", "take this line out"},
		{"Zero 2 W", "#dtoverlay=dwc2,dr_mode=host", false, "not switched to device mode", "nothing can be plugged into this port any more"},
		{"4 Model B", "", true, "not switched to device mode", "Add this line at the end"}, // its USB-A ports are others
	} {
		b.Files["/proc/device-tree/model"], b.Files["/boot/firmware/config.txt"] = []byte("Raspberry Pi "+x.model), []byte(x.config+"\n")
		b.Dirs["/sys/bus/usb/devices"] = []string{"usb1", "1-0:1.0"}
		if x.plugged {
			b.Dirs["/sys/bus/usb/devices"] = append(b.Dirs["/sys/bus/usb/devices"], "1-1", "1-1:1.0")
		}
		if g := b.p.Get(); g.Supported || !strings.Contains(g.Reason, x.reason) || !strings.Contains(g.Hint, x.hint) {
			t.Errorf("%+v: %q %q", x, g.Reason, g.Hint)
		}
	}
}

var _ system.System = (*board)(nil)
