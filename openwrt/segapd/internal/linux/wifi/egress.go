package wifi

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// ap_isolate=1 doesn't keep the devices of one VLAN apart: mac80211 has the flag on the access point, not on its
// AP/VLAN interfaces, and there it passes frames from one device to the other itself, below the bridge. Only these frames
// carry the protocol number 0x0001 when they go out, so a rule on the port's way out stops them. A network whose devices
// may not see each other gets one chain, named like its port. In single mode the flag works, and there is none.
//
// Newer kernels (6.18) take a chain for a port that isn't there yet, and it goes on working when hostapd makes the port
// anew: then it is loaded before hostapd starts. Others refuse it, and lose it together with the port: then it is loaded
// as soon as the port is there. Without it the access point doesn't stay up.
const egressTable = "sgap"

// isolatedPorts are the names of the ports that need the chain.
func isolatedPorts(ifname string, ports []render.Port) []string {
	var out []string
	for _, p := range ports {
		if p.Isolated && strings.HasPrefix(p.Name, ifname+"-v") {
			out = append(out, p.Name)
		}
	}
	slices.Sort(out)
	return out
}

// wantsEgress are the ports of the plan hostapd runs with, with the settings of now: a network that stays can have
// changed whether its devices see each other.
func (m *Manager) wantsEgress(a *ap) []string {
	ports := slices.Clone(a.ports)
	for _, p := range m.wantedPorts(a.ifname) {
		for i, old := range ports {
			if p.Name == old.Name && p.Bridge == old.Bridge {
				ports[i] = p
			}
		}
	}
	return isolatedPorts(a.ifname, ports)
}

// keepEgress makes the access point's chains as they have to be, and proves it by reading them back.
func (m *Manager) keepEgress(a *ap) error {
	want := m.wantsEgress(a)
	if len(want) == 0 && a.noChains {
		return nil // nothing to look at every few seconds
	}
	m.nft.Lock()
	defer m.nft.Unlock()
	have, _, err := m.egressChains() // without an answer they count as gone
	bad, extra := egressDiff(a.ifname, want, have)
	a.noChains = err == nil && len(want)+len(extra) == 0
	if len(bad)+len(extra) == 0 {
		return nil
	}
	if a.phase == phUp {
		m.Logf("%s: the rules that keep devices apart are gone or changed: setting them again", a.ifname)
	}
	var b strings.Builder
	b.WriteString("add table netdev " + egressTable + "\n")
	for _, n := range extra {
		fmt.Fprintf(&b, "destroy chain netdev %s %s\n", egressTable, n)
	}
	for _, n := range bad {
		fmt.Fprintf(&b, "destroy chain netdev %[1]s %[2]s\nadd chain netdev %[1]s %[2]s { type filter hook egress device \"%[2]s\" priority 0; policy accept; }\n"+
			"add rule netdev %[1]s %[2]s meta protocol 0x0001 drop\n", egressTable, n)
	}
	if err := m.Sys.ExecInput(b.String(), "nft", "-f", "-"); err != nil {
		return fmt.Errorf("the rules that keep the devices of a network apart can't be set: %w", err)
	}
	if have, _, err = m.egressChains(); err != nil {
		return err
	}
	if bad, _ = egressDiff(a.ifname, want, have); len(bad) > 0 {
		return fmt.Errorf("the rules that keep the devices of a network apart aren't there after they were set (%s)", strings.Join(bad, ", "))
	}
	return nil
}

// egressDiff compares the chains of the access point ifname: bad are missing or not as they should be.
func egressDiff(ifname string, want []string, have map[string]bool) (bad, extra []string) {
	for _, n := range want {
		if !have[n] {
			bad = append(bad, n)
		}
	}
	for n := range have {
		if strings.HasPrefix(n, ifname+"-v") && !slices.Contains(want, n) {
			extra = append(extra, n)
		}
	}
	slices.Sort(extra)
	return bad, extra
}

// noPortYet: the kernel refused a chain because its port isn't there.
func noPortYet(err error) bool {
	return strings.Contains(err.Error(), "No such file or directory") || strings.Contains(err.Error(), "No such device")
}

// dropEgress removes the chains of the access point ifname, by what the kernel has, and the table with the last one.
func (m *Manager) dropEgress(ifname string) error {
	m.nft.Lock()
	defer m.nft.Unlock()
	have, table, err := m.egressChains()
	if err != nil || !table {
		return err
	}
	_, own := egressDiff(ifname, nil, have)
	text := "delete table netdev " + egressTable + "\n"
	if len(own) < len(have) { // the other access point's
		text = ""
		for _, n := range own {
			text += "destroy chain netdev " + egressTable + " " + n + "\n"
		}
	}
	if text == "" {
		return nil
	}
	err = m.Sys.ExecInput(text, "nft", "-f", "-")
	if err != nil && strings.Contains(err.Error(), "No such file or directory") {
		return nil // somebody else was faster
	}
	return err
}

// egressChains reads the table: its chains, and whether each does what it should. (The number of the hook's device isn't
// told; the kernel ties a chain to its device by the name.)
func (m *Manager) egressChains() (chains map[string]bool, table bool, err error) {
	out, err := m.Sys.Query("nft", "-j", "list", "table", "netdev", egressTable)
	if err != nil {
		if strings.Contains(err.Error(), "No such file or directory") || strings.Contains(err.Error(), "executable file not found") {
			return nil, false, nil
		}
		return nil, false, err
	}
	chains, err = parseEgress(out)
	return chains, true, err
}

func parseEgress(out string) (map[string]bool, error) {
	var doc struct {
		Nftables []struct {
			Chain *struct {
				Name, Type, Hook, Policy string
				Dev                      any // a list for several
			}
			Rule *struct {
				Chain string
				Expr  []json.RawMessage
			}
		}
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		return nil, errors.New("nft's answer can't be read: " + err.Error())
	}
	chains, rules := map[string]bool{}, map[string]int{}
	for _, x := range doc.Nftables {
		if c := x.Chain; c != nil {
			chains[c.Name] = c.Type == "filter" && c.Hook == "egress" && c.Policy == "accept" && c.Dev == any(c.Name)
		}
	}
	for _, x := range doc.Nftables {
		if r := x.Rule; r != nil {
			rules[r.Chain]++
			if rules[r.Chain] > 1 || !dropsForwarded(r.Expr) {
				chains[r.Chain] = false // not the one rule alone
			}
		}
	}
	for n := range chains {
		chains[n] = chains[n] && rules[n] == 1
	}
	return chains, nil
}

// dropsForwarded: the rule is "meta protocol 0x0001 drop".
func dropsForwarded(expr []json.RawMessage) bool {
	if len(expr) != 2 || strings.Join(strings.Fields(string(expr[1])), "") != `{"drop":null}` {
		return false
	}
	var m struct {
		Match struct {
			Op   string
			Left struct {
				Meta struct{ Key string }
			}
			Right any
		}
	}
	if json.Unmarshal(expr[0], &m) != nil {
		return false
	}
	right := fmt.Sprint(m.Match.Right) // nft 1.1.3 writes the number 1
	return m.Match.Op == "==" && m.Match.Left.Meta.Key == "protocol" && (right == "1" || right == "0x0001")
}

// SyncRules looks at the chains of every running access point now, and sets what is missing. Call it when nft's rules
// changed (a flush of the whole ruleset takes them away), and in an apply that starts no access point: whether devices see
// each other is a setting of the port, not of hostapd. An access point without its rules is taken down (and tried again
// later), which is the error. It waits for a Start that is going on.
func (m *Manager) SyncRules() error {
	var errs []error
	for _, a := range m.list() {
		a.op.Lock()
		if a.phase == phUp {
			if err := m.keepEgress(a); err != nil {
				errs = append(errs, fmt.Errorf("%s: %w", a.ifname, err))
				m.failed(a, err)
			}
		}
		a.op.Unlock()
	}
	return errors.Join(errs...)
}
