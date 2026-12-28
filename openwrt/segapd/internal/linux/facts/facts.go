// Package facts reads what the renderer and the management server need to know about a plain Linux: interfaces, uplinks,
// radios, the model and the device's MAC. It changes nothing, and it remembers nothing by name: ethN and wlanN swap
// between boots.
package facts

import (
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// Collect is the device as the renderer sees it. Interfaces are the uplinks (Default; the one in use first) and
// everything else that isn't SegAP's: a network must not overlap Docker's either. The zones are the backend's to add,
// from the uplinks. A device without a radio, or without iw, still has its other facts.
func Collect(s system.System) (*render.SysInfo, error) {
	links, err := Links(s)
	if err != nil {
		return nil, err
	}
	radios, _ := Radios(s)
	return &render.SysInfo{
		Radios: RenderRadios(radios), Interfaces: interfaces(links), Zones: []render.Zone{},
		// LanDevice stays empty: a Pi has no LAN side of its own; its uplink is the home network.
		Dnsmasq: render.Dnsmasq{ConfDir: platform.DnsmasqDir, LeaseFile: platform.LeaseFile},
	}, nil
}

// Interfaces are Collect's, read again.
func Interfaces(s system.System) ([]render.Iface, error) {
	links, err := Links(s)
	if err != nil {
		return nil, err
	}
	return interfaces(links), nil
}

// Uplinks are the interfaces with a default route that isn't SegAP's, the one in use first.
func Uplinks(s system.System) ([]render.Iface, error) {
	links, err := Links(s)
	if err != nil {
		return nil, err
	}
	out := []render.Iface{}
	for _, l := range uplinks(links) {
		out = append(out, l.Iface())
	}
	return out, nil
}

// IsUplink is mgmt.Platform.IsUplink.
func IsUplink(i render.Iface) bool { return i.Default }
