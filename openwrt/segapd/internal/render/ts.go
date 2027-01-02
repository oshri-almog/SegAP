package render

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// Tailscale per network (P3-SPEC.md). A group that uses an exit node or shares its subnet has its own node: a
// tailscaled in a network namespace of its own, joined to the router by a veth pair
//
//	router: sg<N> 198.18.N.1/30  <--->  198.18.N.2/30 sg<N>p  [namespace sgts-<id>: tailscaled, tun "tailscale0"]
//
// N is the group's slot (1..250, kept in /etc/segap/ts/<id>/slot). The package ts runs the nodes; what it knows
// right now comes in as SysInfo.Ts. From it the renderer makes the main namespace's part (a fw4 zone per node,
// the forwardings, the ip rules, the NAT for the tailnet access) and TsNodesFor describes each node's own setup
// (the namespace, the link, the rules and nft table inside, the private /etc and the daemon's command line), which
// the package ts runs step by step and `segapd render` writes as ts.sh.

// TsInfo is the Tailscale part's view of the nodes.
type TsInfo struct {
	// MainUp: the router's own Tailscale interface (tailscale0) is up.
	MainUp bool `json:"mainUp,omitempty"`
	// Storage is the SegAP storage that holds the nodes' state (<storage>/segap/ts/<id>); "" = the router's flash
	// (/etc/segap/ts/<id>).
	Storage string `json:"storage,omitempty"`
	// Daemon is the tailscaled the nodes run ("" = none found); NoLogs: it has --no-logs-no-support.
	Daemon string `json:"daemon,omitempty"`
	NoLogs bool   `json:"noLogs,omitempty"`
	// NftOnly: the router has nft and no iptables (plain OpenWrt 22.03+): tailscaled is told so
	// (TS_DEBUG_FIREWALL_MODE=nftables, as OpenWrt's own tailscale package does); before 1.106 it chose iptables.
	NftOnly bool `json:"nftOnly,omitempty"`
	// Nodes are the groups that have a node, with their slots.
	Nodes []TsNodeInfo `json:"nodes,omitempty"`
	// RunDir and FlashDir replace TsRunDir and TsFlashDir where segapd keeps its files elsewhere ("": those).
	RunDir   string `json:"runDir,omitempty"`
	FlashDir string `json:"flashDir,omitempty"`
	// Runner is a program that starts tailscaled in a view of its own instead of the private /etc's shell line, and prints its
	// process number: <runner> <run dir> <state dir> <tailscaled> [argument...] ("": none, as on a router).
	Runner string `json:"runner,omitempty"`
	// CantRun is why no node can run on this device (ts.Paths.CantRun). Here, so that the plan is made again when it changes.
	CantRun string `json:"cantRun,omitempty"`
}

// TsNodeInfo is one node.
type TsNodeInfo struct {
	ID   string `json:"id"`
	Slot int    `json:"slot"`
	// ExitActive: the node's exit node is usable now (running, online, selected, still offered), so the group's
	// internet goes through it.
	ExitActive bool `json:"exitActive,omitempty"`
}

// Paths, names and numbers of the nodes.
const (
	TsRunDir   = "/var/run/segap/ts" // <id>/: the private /etc, the in-namespace nft file, the log; <id>.sock
	TsFlashDir = "/etc/segap/ts"     // <id>/slot, and the node's state when there is no SegAP storage
	TsMaxSlot  = 250

	// TsMainIface and TsMainTable are the router's own Tailscale: its interface and its routing table (GL: rule
	// 1370 "lookup 52").
	TsMainIface = "tailscale0"
	TsMainTable = "52"
	TsTailnet   = "100.64.0.0/10"

	// The ip rules of a group at index n (1-based), in the order they apply. All come before GL's own (multi-WAN
	// 1001+, its Tailscale 1370):
	//   900+n  iif br-sg-<id> to 100.64.0.0/10 lookup 52             access to the tailnet (router's Tailscale)
	//   909    iif <board> to 100.64.0.0/10 lookup 52                 the same for a USB link (PHONE_ROUTER)
	//   910+n  iif br-sg-<id> lookup main suppress_prefixlength 0      exit node: SegAP's other networks and the
	//                                                                  router's own subnets stay local
	//   920+n  iif br-sg-<id> lookup 60000+N                           exit node in use (only while usable)
	//   930+n  iif sg<N> lookup main suppress_prefixlength 0           a pinned group's node: local routes, then
	//   970+n  iif sg<N> lookup 61100+n                                its own traffic follows the group's uplink
	// P1's pinned-uplink rules are 940+n and 960+n, the USB links' 950-953.
	TsAccessPref   = 900
	TsUsbPref      = 909
	TsExitMainPref = 910
	TsExitPref     = 920
	TsNodeMainPref = 930
	TsNodeUpPref   = 970
	TsTableBase    = 60000 // + slot: "default via 198.18.N.2 dev sg<N>"
)

// TsNetns is group id's network namespace.
func TsNetns(id string) string { return "sgts-" + id }

// TsVeth is the router's end of slot n's link; TsPeer the end inside the namespace.
func TsVeth(n int) string { return "sg" + strconv.Itoa(n) }

// TsPeer is the namespace's end of slot n's link.
func TsPeer(n int) string { return "sg" + strconv.Itoa(n) + "p" }

// TsZoneName is the fw4 zone of slot n's link.
func TsZoneName(n int) string { return "sgt" + strconv.Itoa(n) }

// TsLocal and TsRemote are the router's and the node's address on slot n's link.
func TsLocal(n int) string { return fmt.Sprintf("198.18.%d.1", n) }

// TsRemote is the node's address on slot n's link.
func TsRemote(n int) string { return fmt.Sprintf("198.18.%d.2", n) }

// TsTable is the routing table of slot n's exit node.
func TsTable(n int) int { return TsTableBase + n }

// TsSocket is group id's tailscaled socket.
func TsSocket(id string) string { return TsRunDir + "/" + id + ".sock" }

// OwnTsRule reports whether a rule at pref with iif belongs to the Tailscale part.
func OwnTsRule(pref int, iif string) bool {
	in := func(base int) bool { return pref > base && pref <= base+8 }
	switch {
	case in(TsAccessPref) || in(TsExitMainPref) || in(TsExitPref):
		return strings.HasPrefix(iif, "br-sg")
	case in(TsNodeMainPref) || in(TsNodeUpPref):
		return isVeth(iif)
	}
	return false
}

// OwnTsTable reports whether t is a node's exit table.
func OwnTsTable(t int) bool { return t > TsTableBase && t <= TsTableBase+TsMaxSlot }

func isVeth(name string) bool {
	if !strings.HasPrefix(name, "sg") || len(name) < 3 {
		return false
	}
	n, err := strconv.Atoi(name[2:])
	return err == nil && n >= 1 && n <= TsMaxSlot
}

// tsNode is group id's node, or nil (no node, or no slot yet).
func (r *renderer) tsNode(g *config.Group) *TsNodeInfo {
	if r.si.Ts == nil || !g.HasTsNode() {
		return nil
	}
	for i := range r.si.Ts.Nodes {
		if n := &r.si.Ts.Nodes[i]; n.ID == g.ID && n.Slot >= 1 && n.Slot <= TsMaxSlot {
			return n
		}
	}
	return nil
}

// tsFirewall: per node a zone on its link (nothing to the router itself), its own traffic (control, DERP,
// WireGuard) out through the group's uplink, the group into it when it uses an exit node, and the node into the
// group (only from its own address: the tailnet's connections are NATed to it) when the subnet is shared. Access
// to the tailnet through the router's own Tailscale: a rule out to tailscale0 (no zone on tailscale0: the
// router's own tailnet traffic stays under the router's firewall defaults).
func (r *renderer) tsFirewall() {
	for _, a := range r.act {
		g, id := a.g, a.g.ID
		if g.Tailscale {
			r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_r_" + id + "_tailnet", Type: "rule", Opts: []Opt{
				opt("name", "SegAP "+id+" tailnet"), opt("src", ZoneName(id)), opt("dest", "*"), opt("device", TsMainIface),
				opt("direction", "out"), opt("family", "ipv4"), opt("proto", "all"), opt("target", "ACCEPT"),
			}})
		}
		n := r.tsNode(g)
		if n == nil {
			continue
		}
		zone := TsZoneName(n.Slot)
		r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_t_" + id, Type: "zone", Opts: []Opt{
			opt("name", zone), list("device", TsVeth(n.Slot)),
			opt("input", "REJECT"), opt("output", "ACCEPT"), opt("forward", "REJECT"),
		}})
		for i, dest := range r.tsUplinkZones(g) {
			r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: fmt.Sprintf("segap_ft_%s_up%d", id, i+1), Type: "forwarding",
				Opts: []Opt{opt("src", zone), opt("dest", dest)}})
		}
		if g.UsesExitNode() {
			r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_f_" + id + "_exit", Type: "forwarding",
				Opts: []Opt{opt("src", ZoneName(id)), opt("dest", zone)}})
		}
		if g.ShareSubnet {
			r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_r_t_" + id + "_share", Type: "rule", Opts: []Opt{
				opt("name", "SegAP "+id+" shared with the tailnet"), opt("src", zone), opt("dest", ZoneName(id)),
				opt("family", "ipv4"), opt("proto", "all"), opt("src_ip", TsRemote(n.Slot)), opt("target", "ACCEPT"),
			}})
		}
	}
	for _, l := range r.tailnetLinks() {
		r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_r_u_" + l.ID + "_tailnet", Type: "rule", Opts: []Opt{
			opt("name", "SegAP USB "+l.ID+" tailnet"), opt("src", UsbZoneName(l.ID)), opt("dest", "*"), opt("device", TsMainIface),
			opt("direction", "out"), opt("family", "ipv4"), opt("proto", "all"), opt("target", "ACCEPT"),
		}})
	}
	// Nodes signing out (their network was deleted): their link keeps its zone and its way out until they are gone.
	if r.si.Ts == nil {
		return
	}
	for _, n := range r.si.Ts.Nodes {
		if r.c.Group(n.ID) != nil || n.Slot < 1 || n.Slot > TsMaxSlot {
			continue
		}
		zone := TsZoneName(n.Slot)
		r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_t_" + n.ID, Type: "zone", Opts: []Opt{
			opt("name", zone), list("device", TsVeth(n.Slot)),
			opt("input", "REJECT"), opt("output", "ACCEPT"), opt("forward", "REJECT"),
		}})
		if dest := r.autoZone(); dest != "" {
			r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_ft_" + n.ID + "_up1", Type: "forwarding",
				Opts: []Opt{opt("src", zone), opt("dest", dest)}})
		}
	}
}

// tsUplinkZones are the zones a group's node reaches the internet through: those of the group's own uplink,
// whatever the group's internet setting (the node needs its control server either way).
func (r *renderer) tsUplinkZones(g *config.Group) []string {
	var out []string
	u := g.UplinkName()
	usbUp := strings.HasPrefix(u, "usb:")
	if usbUp && r.usbZoned(strings.TrimPrefix(u, "usb:")) {
		out = append(out, UsbZoneName(strings.TrimPrefix(u, "usb:")))
	}
	if !(usbUp && g.Strict()) {
		if dest := r.tsQuietUplinkZone(g); dest != "" {
			out = append(out, dest)
		}
	}
	return out
}

// tsQuietUplinkZone is uplinkZone without its warning (the group's own forwarding warns already).
func (r *renderer) tsQuietUplinkZone(g *config.Group) string {
	u := g.UplinkName()
	if u == "auto" || strings.HasPrefix(u, "usb:") {
		return r.autoZone()
	}
	if z := r.zoneOfNetwork(u); z != "" {
		return z
	}
	return r.autoZone()
}

// tailnetLinks are the plugged-in links with access to the tailnet: boards whose router this router is.
func (r *renderer) tailnetLinks() []*config.UsbLink {
	var out []*config.UsbLink
	for _, l := range r.usbLinks() {
		if l.Tailscale && l.IsPhoneRouter() && r.usbInfo(l.ID).Mode == config.ModePhoneRouter {
			out = append(out, l)
		}
	}
	return out
}

// tsRules are the rules of the table at the top of this file.
func (r *renderer) tsRules() {
	for _, l := range r.tailnetLinks() {
		r.p.Rules = append(r.p.Rules, Rule{Pref: TsUsbPref, To: TsTailnet, Iif: r.usbInfo(l.ID).Iface, Table: TsMainTable})
	}
	for _, a := range r.act {
		g, br := a.g, BridgeName(a.g.ID)
		// An allow of the access policy into the tailnet is routed like tailnet access (fw4 passes only what it allows).
		if g.Tailscale || r.aclTailnet(g.ID) {
			r.p.Rules = append(r.p.Rules, Rule{Pref: TsAccessPref + a.n, To: TsTailnet, Iif: br, Table: TsMainTable})
		}
		n := r.tsNode(g)
		if n == nil {
			continue
		}
		if g.UsesExitNode() {
			r.p.Rules = append(r.p.Rules, Rule{Pref: TsExitMainPref + a.n, Iif: br, Table: "main", Suppress: true})
			if n.ExitActive {
				r.p.Rules = append(r.p.Rules, Rule{Pref: TsExitPref + a.n, Iif: br, Table: strconv.Itoa(TsTable(n.Slot))})
			}
		}
		if g.UplinkName() != "auto" {
			veth := TsVeth(n.Slot)
			r.p.Rules = append(r.p.Rules,
				Rule{Pref: TsNodeMainPref + a.n, Iif: veth, Table: "main", Suppress: true},
				Rule{Pref: TsNodeUpPref + a.n, Iif: veth, Table: strconv.Itoa(Table(a.n))},
			)
		}
	}
}

// tsNftNat is the NAT of the tailnet access: the tailnet's devices have no route back to SegAP's networks.
func (r *renderer) tsNftNat(b *strings.Builder) {
	var nets []string
	for _, a := range r.act {
		if a.g.Tailscale || r.aclTailnet(a.g.ID) {
			nets = append(nets, a.g.CIDR())
		}
	}
	for _, l := range r.tailnetLinks() {
		nets = append(nets, usbOwnNets(r.usbInfo(l.ID))...)
	}
	if len(nets) == 0 {
		return
	}
	b.WriteString("\n\t# access to the tailnet through the router's own Tailscale\n")
	b.WriteString("\tchain srcnat {\n\t\ttype nat hook postrouting priority srcnat; policy accept;\n")
	fmt.Fprintf(b, "\t\toifname %q ip saddr %s masquerade\n", TsMainIface, usbNftSet(nets, false))
	b.WriteString("\t}\n")
}

func (r *renderer) tsWarnings() {
	mainUp := r.si.Ts != nil && r.si.Ts.MainUp
	for _, a := range r.act {
		if a.g.Tailscale && !mainUp {
			r.warn("%s: the "+config.DeviceWord+"'s own Tailscale isn't running, so the network has no access to the tailnet until it is", a.g.Name)
		}
		if a.g.HasTsNode() && r.si.Ts != nil && r.tsNode(a.g) == nil {
			r.warn("%s: its Tailscale node gets a slot when SegAP runs", a.g.Name)
		}
	}
	for _, l := range r.c.UsbLinks {
		if l.Enabled && l.IsPhoneRouter() && l.Tailscale && !mainUp {
			r.warn("USB link %s: the "+config.DeviceWord+"'s own Tailscale isn't running, so the link has no access to the tailnet until it is", l.Label())
		}
	}
}

// ---------------------------------------------------------------- a node's own setup

// TsNode is everything about one group's node: names, addresses, paths, and what runs inside its namespace.
type TsNode struct {
	ID       string
	Name     string // the group's name
	Hostname string // segap-<name>
	Slot     int
	Netns    string
	Veth     string
	Peer     string
	Table    int
	Subnet   string // the group's subnet
	Exit     string // the exit node's IP ("" = none)
	Share    bool
	DNS      []string // the node's own resolvers: the group's public DNS, else 1.1.1.1
	RunDir   string   // /var/run/segap/ts/<id>
	Socket   string
	// OwnSocket is where tailscaled makes its socket when TsInfo.Runner starts it: in a folder of its own, the only one of the run
	// files that it sees. What it puts there can also be a link to another node's. So segapd makes Socket from it, a second name for
	// the same socket outside of its reach, and goes by that alone ("": tailscaled makes Socket itself, as on a router).
	OwnSocket string
	EtcDir    string // the private /etc
	StateDir  string // where the login is kept (on the storage, or on flash)
	// StateView is the state directory as tailscaled sees it: a flash state dir is under /etc, which the private
	// /etc hides, so it is bound to RunDir/state first.
	StateView string
	Daemon    string
	NoLogs    bool
	NftOnly   bool // TS_DEBUG_FIREWALL_MODE=nftables (TsInfo.NftOnly)
	Log       string
	Runner    string // TsInfo.Runner
}

// TsNodesFor describes the node of every enabled group that has one and a slot, in config order.
func TsNodesFor(c *config.Config, si *SysInfo) []TsNode {
	if si == nil || si.Ts == nil {
		return nil
	}
	r := &renderer{c: c, si: si}
	var out []TsNode
	for _, g := range c.Groups {
		if !g.Enabled || si.Suspended[g.ID] != "" {
			continue
		}
		n := r.tsNode(g)
		if n == nil {
			continue
		}
		out = append(out, NewTsNode(g, n.Slot, si.Ts))
	}
	return out
}

// NewTsNode is group g's node in slot n.
func NewTsNode(g *config.Group, n int, ti *TsInfo) TsNode {
	base := TsRunDir
	if ti != nil && ti.RunDir != "" {
		base = ti.RunDir
	}
	run := base + "/" + g.ID
	t := TsNode{
		ID: g.ID, Name: g.Name, Hostname: g.TailscaleHostname(), Slot: n, Netns: TsNetns(g.ID), Veth: TsVeth(n), Peer: TsPeer(n),
		Table: TsTable(n), Subnet: g.CIDR(), Exit: g.ExitIP(), Share: g.ShareSubnet,
		RunDir: run, Socket: run + ".sock", EtcDir: run + "/etc", Log: run + "/tailscaled.log",
	}
	for _, d := range []string{g.DNS1, g.DNS2} {
		if v, ok := config.ParseIPv4(d); ok && config.IsPublic(v) {
			t.DNS = append(t.DNS, config.FormatIPv4(v))
		}
	}
	if len(t.DNS) == 0 {
		t.DNS = []string{"1.1.1.1"}
	}
	if ti != nil {
		t.Daemon, t.NoLogs, t.NftOnly, t.Runner = ti.Daemon, ti.NoLogs, ti.NftOnly, ti.Runner
	}
	t.StateDir, t.StateView = TsStateDir(ti, g.ID), TsStateDir(ti, g.ID)
	if t.Runner != "" {
		t.OwnSocket = TsOwnSocket(base, g.ID)
	} else if strings.HasPrefix(t.StateDir, "/etc/") {
		t.StateView = run + "/state"
	}
	return t
}

// TsOwnSocket is TsNode.OwnSocket.
func TsOwnSocket(runDir, id string) string { return runDir + "/" + id + "/own/tailscaled.sock" }

// TsStateDir is where group id's node keeps its login.
func TsStateDir(ti *TsInfo, id string) string {
	if ti != nil && ti.Storage != "" {
		return strings.TrimRight(ti.Storage, "/") + "/segap/ts/" + id
	}
	if ti != nil && ti.FlashDir != "" {
		return ti.FlashDir + "/" + id
	}
	return TsFlashDir + "/" + id
}

// TsStep is one thing done to set up or take down a node: a command, or a file written.
type TsStep struct {
	Argv []string
	File string
	Data string
	// IfExists: only when this path exists (the private /etc copies what the router has).
	IfExists string
	// OK are error texts that mean "already so" (a command that is not an error then).
	OK []string
}

func cmd(argv ...string) TsStep { return TsStep{Argv: argv} }

// NetSteps set the node's namespace and link up from nothing: the namespace, the veth pair, the addresses, the
// node's default route back through the router, two rules inside (replies to the link never go into the tunnel;
// what comes out of the tunnel goes to the link), forwarding inside, its nft table, and the exit table.
func (t *TsNode) NetSteps() []TsStep {
	local, remote := TsLocal(t.Slot), TsRemote(t.Slot)
	link := fmt.Sprintf("198.18.%d.0/30", t.Slot)
	ns := []string{"ip", "-n", t.Netns}
	in := func(a ...string) TsStep { return cmd(append(append([]string{}, ns...), a...)...) }
	return []TsStep{
		cmd("mkdir", "-p", t.RunDir),
		cmd("ip", "netns", "add", t.Netns),
		cmd("ip", "link", "add", t.Veth, "type", "veth", "peer", "name", t.Peer, "netns", t.Netns),
		{File: "/proc/sys/net/ipv6/conf/" + t.Veth + "/disable_ipv6", Data: "1"},
		{File: "/proc/sys/net/ipv4/conf/" + t.Veth + "/rp_filter", Data: "2"},
		cmd("ip", "addr", "add", local+"/30", "dev", t.Veth),
		cmd("ip", "link", "set", "dev", t.Veth, "up"),
		in("link", "set", "dev", "lo", "up"),
		in("addr", "add", remote+"/30", "dev", t.Peer),
		in("link", "set", "dev", t.Peer, "up"),
		in("route", "add", "default", "via", local),
		in("rule", "add", "pref", "100", "to", link, "lookup", "main"),
		in("rule", "add", "pref", "120", "iif", TsMainIface, "lookup", "main"),
		cmd("ip", "netns", "exec", t.Netns, "sysctl", "-w", "net.ipv4.ip_forward=1"),
		{File: t.RunDir + "/netns.nft", Data: t.NetnsNft()},
		cmd("ip", "netns", "exec", t.Netns, "nft", "-f", t.RunDir+"/netns.nft"),
		cmd("ip", "route", "replace", "default", "via", remote, "dev", t.Veth, "table", strconv.Itoa(t.Table)),
		{File: t.RunDir + "/netready", Data: strconv.Itoa(t.Slot) + "\n"},
	}
}

// EtcSteps make the node's private /etc: copies of the CA certificates, hosts, passwd and group, and its own
// resolv.conf. Bound over /etc inside its namespace, so tailscaled can never touch the router's DNS settings or
// the router Tailscale's /etc/resolv.pre-tailscale-backup.conf.
func (t *TsNode) EtcSteps() []TsStep {
	steps := []TsStep{cmd("rm", "-rf", t.EtcDir), cmd("mkdir", "-p", t.EtcDir)}
	if t.Runner != "" {
		steps = []TsStep{cmd("mkdir", "-p", t.EtcDir, t.StateDir)} // the runner takes the rest from /etc itself
	} else {
		if t.StateView != t.StateDir {
			steps = append(steps, cmd("mkdir", "-p", t.StateView))
		}
		for _, f := range []string{"ssl", "hosts", "passwd", "group"} {
			steps = append(steps, TsStep{Argv: []string{"cp", "-a", "/etc/" + f, t.EtcDir + "/" + f}, IfExists: "/etc/" + f})
		}
	}
	var rc strings.Builder
	rc.WriteString("# SegAP: the Tailscale node of " + oneLine(t.Name) + "\n")
	for _, d := range t.DNS {
		rc.WriteString("nameserver " + d + "\n")
	}
	return append(steps, TsStep{File: t.EtcDir + "/resolv.conf", Data: rc.String()})
}

// DaemonArgv starts tailscaled in the node's namespace, with the private /etc bound over /etc in the mount
// namespace `ip netns exec` makes (and a flash state dir bound where tailscaled sees it first).
func (t *TsNode) DaemonArgv() []string {
	if t.Runner != "" {
		argv := []string{"ip", "netns", "exec", t.Netns, t.Runner, t.RunDir, t.StateDir, t.Daemon,
			"--tun=" + TsMainIface, "--statedir=" + t.StateDir, "--socket=" + t.OwnSocket, "--port=0"}
		if t.NoLogs {
			argv = append(argv, "--no-logs-no-support")
		}
		return argv
	}
	var s strings.Builder
	if t.StateView != t.StateDir {
		fmt.Fprintf(&s, "mount -o bind %s %s && ", shq(t.StateDir), shq(t.StateView))
	}
	fw := ""
	if t.NftOnly {
		fw = " TS_DEBUG_FIREWALL_MODE=nftables"
	}
	fmt.Fprintf(&s, "mount -o bind %s /etc && export HOME=%s TS_LOGS_DIR=%s%s && exec %s --tun=%s --statedir=%s --socket=%s --port=0",
		shq(t.EtcDir), shq(t.RunDir), shq(t.RunDir), fw, shq(t.Daemon), TsMainIface, shq(t.StateView), shq(t.Socket))
	if t.NoLogs {
		s.WriteString(" --no-logs-no-support")
	}
	fmt.Fprintf(&s, " >>%s 2>&1", shq(t.Log))
	return []string{"ip", "netns", "exec", t.Netns, "sh", "-c", s.String()}
}

// DownSteps take the node's namespace and link down (after its tailscaled is stopped) and remove its run files.
// Its login (the state dir) stays.
func (t *TsNode) DownSteps() []TsStep {
	gone := []string{"Cannot find device", "No such file", "not found", "No such"}
	return []TsStep{
		{Argv: []string{"ip", "netns", "del", t.Netns}, OK: gone},
		{Argv: []string{"ip", "link", "del", t.Veth}, OK: gone},
		{Argv: []string{"ip", "route", "flush", "table", strconv.Itoa(t.Table)}, OK: gone},
		cmd("rm", "-rf", t.RunDir, t.Socket),
	}
}

// NetnsNft is the node's own nft table (inside its namespace). With an exit node: the group's traffic may only go
// to public addresses through the tunnel (not the tailnet, the exit node's LAN or its subnet routes), NATed to the
// node's tailnet address, with its TCP MSS clamped (1240 inbound); only replies come back. With the subnet shared:
// the tailnet may reach the subnet (NATed to the node's end of the link, so the devices' replies come back here),
// with replies. Nothing else is forwarded.
func (t *TsNode) NetnsNft() string {
	var b strings.Builder
	b.WriteString("#!/usr/sbin/nft -f\n# SegAP: the Tailscale node of " + oneLine(t.Name) + " (" + t.Netns + "), written by segapd.\n")
	b.WriteString("table inet segap_ts\ndelete table inet segap_ts\n\ntable inet segap_ts {\n")
	b.WriteString("\tchain forward {\n\t\ttype filter hook forward priority filter; policy drop;\n")
	if t.Share {
		fmt.Fprintf(&b, "\t\tiifname %q oifname %q ip daddr %s accept\n", TsMainIface, t.Peer, t.Subnet)
		fmt.Fprintf(&b, "\t\tiifname %q oifname %q ip saddr %s ct state established,related accept\n", t.Peer, TsMainIface, t.Subnet)
	}
	if t.Exit != "" {
		fmt.Fprintf(&b, "\t\tiifname %q oifname %q ip daddr %s drop\n", t.Peer, TsMainIface, usbNftSet(tsNotPublic, false))
		fmt.Fprintf(&b, "\t\tiifname %q oifname %q meta nfproto ipv4 accept\n", t.Peer, TsMainIface)
		fmt.Fprintf(&b, "\t\tiifname %q oifname %q ct state established,related accept\n", TsMainIface, t.Peer)
	}
	b.WriteString("\t}\n\n\tchain srcnat {\n\t\ttype nat hook postrouting priority srcnat; policy accept;\n")
	if t.Exit != "" {
		fmt.Fprintf(&b, "\t\toifname %q masquerade\n", TsMainIface)
	}
	if t.Share {
		fmt.Fprintf(&b, "\t\toifname %q ip daddr %s masquerade\n", t.Peer, t.Subnet)
	}
	b.WriteString("\t}\n\n\tchain mangle_forward {\n\t\ttype filter hook forward priority mangle; policy accept;\n")
	fmt.Fprintf(&b, "\t\toifname %q tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu\n", TsMainIface)
	fmt.Fprintf(&b, "\t\tiifname %q tcp flags & (syn | rst) == syn tcp option maxseg size set 1240\n", TsMainIface)
	b.WriteString("\t}\n}\n")
	return b.String()
}

// tsNotPublic are the destinations never sent to an exit node (the app's list).
var tsNotPublic = []string{"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
	"192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/3"}

// TsScript is every node's setup as shell lines (`segapd render` writes it as ts.sh).
func TsScript(nodes []TsNode) string {
	if len(nodes) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("#!/bin/sh\n# The Tailscale nodes: what segapd runs to set each one up from nothing (P3-SPEC.md).\n")
	for _, t := range nodes {
		fmt.Fprintf(&b, "\n# %s: %s (slot %d) in %s, %s %s/30 <-> %s %s/30, state in %s\n", oneLine(t.Name), t.Hostname, t.Slot,
			t.Netns, t.Veth, TsLocal(t.Slot), t.Peer, TsRemote(t.Slot), t.StateDir)
		for _, s := range append(t.NetSteps(), t.EtcSteps()...) {
			b.WriteString(s.Shell() + "\n")
		}
		b.WriteString(shLine(t.DaemonArgv()) + " &\n")
	}
	return b.String()
}

// Shell is the step as a shell line.
func (s TsStep) Shell() string {
	var line string
	switch {
	case s.File != "" && (strings.HasPrefix(s.File, "/proc/") || strings.HasPrefix(s.File, "/sys/")):
		line = "echo " + shq(strings.TrimSpace(s.Data)) + " > " + shq(s.File)
	case s.File != "":
		data := s.Data
		if data != "" && !strings.HasSuffix(data, "\n") {
			data += "\n"
		}
		line = "cat > " + shq(s.File) + " <<'EOF'\n" + data + "EOF"
	default:
		line = shLine(s.Argv)
	}
	if s.IfExists != "" {
		line = "[ -e " + shq(s.IfExists) + " ] && " + line
	}
	return line
}

func shLine(argv []string) string {
	q := make([]string, len(argv))
	for i, a := range argv {
		q[i] = shq(a)
	}
	return strings.Join(q, " ")
}

// shq quotes a word for sh (only when needed), as system.ShellLine does.
func shq(s string) string {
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
