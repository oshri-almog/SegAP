package config

import (
	"encoding/json"
	"fmt"
)

// The address plan (server/ADDRESS-PLAN.md): the management server gives each SegAP device a block of its pool (a
// /21: eight /24 networks) so every SegAP network in the fleet has a subnet of its own, and renumbers the existing
// ones itself (config.put). A device that announces the cap "addressing" gets the block in the config key
//
//	"addressing": { "managed": true, "block": "10.192.8.0/21", "prefix": 24 }
//
// which the router keeps as it came (Marshal never rewrites it, as with acl) and reads leniently: a key that isn't
// what the plan writes is ignored, never a config problem. A network created on the router (LuCI's "Add network",
// common.js suggestNewGroup; the same rule here and in the lite edition) takes the lowest /24 of the block that
// overlaps none of the config's networks: gateway .1, DHCP .100-.200. Without the key, or with a full block, it keeps
// today's defaults.

// AddressBlock is the address plan's block for this device.
type AddressBlock struct {
	Net    uint32 // the block's network address
	Prefix int    // its prefix (/21 in the plan; anything from /8 to /24 is taken)
}

// String is the block as "a.b.c.d/p".
func (b *AddressBlock) String() string { return fmt.Sprintf("%s/%d", FormatIPv4(b.Net), b.Prefix) }

// AddressBlock is the config's managed block, or nil: no `addressing` key, not managed, or not what the plan writes
// (a private IPv4 block from /8 to /24, networks of prefix 24).
func (c *Config) AddressBlock() *AddressBlock {
	raw := c.raw["addressing"]
	if kind(raw) != 'o' {
		return nil
	}
	var a obj
	if json.Unmarshal(raw, &a) != nil || kind(a["managed"]) != 'b' || !a.boolean("managed", false) || kind(a["block"]) != 's' {
		return nil
	}
	if a.has("prefix") {
		var p float64
		if kind(a["prefix"]) != 'n' || json.Unmarshal(a["prefix"], &p) != nil || p != 24 {
			return nil
		}
	}
	ip, pfx, ok := ParseCIDR(a.str("block", ""))
	if !ok || pfx < 8 || pfx > 24 || !IsPrivate(Network(ip, pfx)) {
		return nil
	}
	return &AddressBlock{Net: Network(ip, pfx), Prefix: pfx}
}

// NewSubnet is a new network's addressing.
type NewSubnet struct {
	Gateway   string
	Prefix    int
	DhcpStart string
	DhcpEnd   string
}

// NewNetworkSubnet is where a new network goes in the address plan's block: the lowest /24 that overlaps none of the
// config's networks (switched-off ones too), the USB links' own subnets and the networks behind their boards, or extra
// (more subnets in use: the router's own). ok is false without a managed block, or when it is full: the caller then
// keeps its own defaults.
func (c *Config) NewNetworkSubnet(extra []string) (NewSubnet, bool) {
	b := c.AddressBlock()
	if b == nil {
		return NewSubnet{}, false
	}
	taken := c.usedSubnets()
	for _, s := range extra {
		if ip, p, ok := ParseCIDR(s); ok {
			taken = append(taken, cidrOf{ip, p})
		}
	}
	for i := uint32(0); i < 1<<(24-b.Prefix); i++ {
		net := b.Net + i<<8
		free := true
		for _, t := range taken {
			if Overlaps(net, 24, t.ip, t.prefix) {
				free = false
				break
			}
		}
		if free {
			return NewSubnet{Gateway: FormatIPv4(net + 1), Prefix: 24, DhcpStart: FormatIPv4(net + 100), DhcpEnd: FormatIPv4(net + 200)}, true
		}
	}
	return NewSubnet{}, false
}
