package apply

import (
	"sort"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The access policy's client sets (render/acl.go): a client as a destination is an fw4 ipset of its addresses in its
// network, its fixed IP and its current DHCP leases (the anti-spoof sets allow it no others). Each set has a file in
// render.AclDir that fw4 reads at every reload (its loadfile, so a reload by anyone keeps it filled); between
// reloads the engine puts the addresses in place with nft, in table inet fw4, when the leases change.

// aclAddresses are each client set's addresses now: its fixed IP and its leases in its network, in address order.
func (e *Engine) aclAddresses(p *render.Plan) map[string][]string {
	out := map[string][]string{}
	if p == nil || p.Acl == nil || len(p.Acl.Sets) == 0 {
		return out
	}
	var leases []system.Lease
	if data, err := e.Sys.ReadFile(e.leaseFile); err == nil {
		leases = system.ParseLeases(string(data))
	}
	for _, s := range p.Acl.Sets {
		net, pfx, ok := config.ParseCIDR(s.Subnet)
		seen := map[uint32]bool{}
		var ips []uint32
		add := func(ip string) {
			v, good := config.ParseIPv4(ip)
			if good && ok && config.InSubnet(v, net, pfx) && !seen[v] {
				seen[v] = true
				ips = append(ips, v)
			}
		}
		for _, ip := range s.Fixed {
			add(ip)
		}
		for _, l := range leases {
			if l.MAC == s.MAC {
				add(l.IP)
			}
		}
		sort.Slice(ips, func(i, j int) bool { return ips[i] < ips[j] })
		list := make([]string, len(ips))
		for i, v := range ips {
			list[i] = config.FormatIPv4(v)
		}
		out[s.Name] = list
	}
	return out
}

// aclSig is a signature of the sets' addresses.
func aclSig(m map[string][]string) string {
	var keys []string
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		b.WriteString(k + ":" + strings.Join(m[k], ",") + ";")
	}
	return b.String()
}

// syncAcl follows the leases.
func (e *Engine) syncAcl(p *render.Plan, force bool) error {
	if p.Acl == nil || len(p.Acl.Sets) == 0 {
		return nil
	}
	addrs := e.aclAddresses(p)
	sig := aclSig(addrs)
	if sig == e.aclSig && !force {
		return nil
	}
	if err := e.backend().SetAcl(e, p.Acl.Sets, addrs); err != nil {
		return err
	}
	e.aclSig, e.aclAddrs = sig, addrs
	return nil
}

// AclAddrs are the client sets' addresses as last put in place (set name -> addresses).
func (e *Engine) AclAddrs() map[string][]string {
	out := map[string][]string{}
	for k, v := range e.aclAddrs {
		out[k] = append([]string(nil), v...)
	}
	return out
}

// aclStatus is the access policy's report: what the plan in effect applied of the config's share, with the client
// sets that have no address yet (their rules match nothing until the client has a fixed IP or a lease). nil without a
// share.
func (c *Controller) aclStatus(cfg *config.Config, p *render.Plan) *status.Acl {
	if cfg == nil || cfg.ACL() == nil {
		return nil
	}
	acl := cfg.ACL()
	st := &status.Acl{Rev: acl.Rev, Rules: len(acl.Rules), Skipped: []string{}}
	switch {
	case !c.running:
		st.Error = "SegAP isn't running"
		return st
	case p == nil || p.Acl == nil:
		st.Error = "not applied yet"
		return st
	}
	st.Rev, st.Rules = p.Acl.Rev, p.Acl.Rules
	st.Skipped = append(st.Skipped, p.Acl.Skipped...)
	addrs := c.Engine.AclAddrs()
	seen := map[string]bool{}
	for _, s := range p.Acl.Sets {
		if len(addrs[s.Name]) > 0 {
			continue
		}
		for _, id := range s.Rules {
			if line := id + ": no fixed IP or lease for " + s.MAC + " yet"; !seen[line] {
				seen[line] = true
				st.Skipped = append(st.Skipped, line)
			}
		}
	}
	st.Applied = p.Acl.Sections > 0 || p.Acl.Rules == 0
	if !st.Applied {
		st.Error = "no rule of the share applies on this " + config.DeviceWord
	}
	return st
}
