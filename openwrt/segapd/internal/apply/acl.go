package apply

import (
	"fmt"
	"path"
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

func aclFileText(ips []string) string {
	if len(ips) == 0 {
		return ""
	}
	return strings.Join(ips, "\n") + "\n"
}

// writeAclFiles writes the sets' files whose addresses changed.
func (e *Engine) writeAclFiles(p *render.Plan, addrs map[string][]string) error {
	if p == nil || p.Acl == nil {
		return nil
	}
	if e.aclFiles == nil {
		e.aclFiles = map[string]string{}
	}
	for _, s := range p.Acl.Sets {
		text := aclFileText(addrs[s.Name])
		if old, ok := e.aclFiles[s.File]; ok && old == text {
			continue
		}
		if err := e.Sys.WriteFile(s.File, []byte(text)); err != nil {
			return err
		}
		e.aclFiles[s.File] = text
	}
	return nil
}

// removeStaleAclFiles removes the files of sets the plan no longer has.
func (e *Engine) removeStaleAclFiles(p *render.Plan) {
	want := map[string]bool{}
	if p != nil && p.Acl != nil {
		for _, s := range p.Acl.Sets {
			want[s.File] = true
		}
	}
	names, err := e.Sys.ListDir(render.AclDir)
	if err != nil {
		return
	}
	for _, name := range names {
		f := path.Join(render.AclDir, name)
		if !want[f] {
			_ = e.Sys.Remove(f)
			delete(e.aclFiles, f)
		}
	}
}

// aclNft is the nft transaction that gives the sets their addresses.
func aclNft(sets []render.AclSet, addrs map[string][]string) string {
	var b strings.Builder
	for _, s := range sets {
		b.WriteString("flush set inet fw4 " + s.Name + "\n")
		if ips := addrs[s.Name]; len(ips) > 0 {
			fmt.Fprintf(&b, "add element inet fw4 %s { %s }\n", s.Name, strings.Join(ips, ", "))
		}
	}
	return b.String()
}

// aclLive puts the addresses in fw4's sets in one transaction. A set fw4 doesn't have (it wasn't reloaded yet, or
// its reload failed) is left out: its file is read at fw4's next reload.
func (e *Engine) aclLive(p *render.Plan, addrs map[string][]string) error {
	if p == nil || p.Acl == nil || len(p.Acl.Sets) == 0 {
		return nil
	}
	err := e.Sys.ExecInput(aclNft(p.Acl.Sets, addrs), "nft", "-f", "-")
	if err == nil || !strings.Contains(err.Error(), "No such file") {
		return err
	}
	for _, s := range p.Acl.Sets {
		err := e.Sys.ExecInput(aclNft([]render.AclSet{s}, addrs), "nft", "-f", "-")
		if err != nil && !strings.Contains(err.Error(), "No such file") {
			return err
		}
		if err != nil {
			e.Logf("access policy: fw4 has no set %s yet (it is filled at fw4's next reload)", s.Name)
		}
	}
	return nil
}

// syncAcl follows the leases: the files, then the sets in place.
func (e *Engine) syncAcl(p *render.Plan, force bool) error {
	if p.Acl == nil || len(p.Acl.Sets) == 0 {
		return nil
	}
	addrs := e.aclAddresses(p)
	sig := aclSig(addrs)
	if sig == e.aclSig && !force {
		return nil
	}
	if err := e.writeAclFiles(p, addrs); err != nil {
		return err
	}
	if err := e.aclLive(p, addrs); err != nil {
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
		st.Error = "no rule of the share applies on this router"
	}
	return st
}
