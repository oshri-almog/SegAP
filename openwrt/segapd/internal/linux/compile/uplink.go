package compile

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// On a router the firewall zone "wan" is part of its settings. Here it is made of what the device has now: every
// interface with a default route. An interface that a network is pinned to and that has none (a VPN) gets a zone of its
// own, so that only that network goes out there.

const (
	wanZone  = "wan"
	upPrefix = "up_" // + the interface: the zone of a pinned one without a default route
)

// adaptInterfaces makes the wan zone, resolves the names "wan" and "wwan" and suspends the networks whose subnet the
// device already has.
func adaptInterfaces(c *config.Config, si *render.SysInfo, o Options) {
	links := map[string]bool{} // boards that SegAP's own links use
	boards := map[string]bool{}
	if si.Usb != nil {
		for _, l := range si.Usb.Links {
			links[l.Iface] = true
		}
		for _, n := range si.Usb.Netdevs {
			boards[n] = true
		}
	}
	var ifs []render.Iface
	for _, i := range si.Interfaces {
		if dev := i.Device; !segapDevice(dev) && !segapDevice(i.Name) && !links[dev] {
			ifs = append(ifs, i)
		}
	}
	suspend(c, si, ifs)
	var pinned []string
	for _, g := range c.Groups {
		if u := g.UplinkName(); g.Enabled && u != "auto" && !strings.HasPrefix(u, "usb:") && !has(pinned, u) {
			pinned = append(pinned, u)
		}
	}
	for _, u := range pinned {
		if a, ok := alias(u, ifs, boards, o); ok {
			a.Name = u
			ifs = append(ifs, a)
		}
	}
	si.Interfaces = ifs
	wan := render.Zone{Name: wanZone, Masq: true}
	for _, i := range ifs {
		// A board that no link uses stays cut off, also when it handed out a default route.
		if i.Default && i.Up && i.Device != "" && !boards[i.Device] && !has(wan.Devices, i.Device) {
			wan.Devices = append(wan.Devices, i.Device)
		}
	}
	zones := []render.Zone{}
	for _, i := range ifs {
		// The USB port without a default route isn't a way out: there is a computer on it, or nothing yet.
		if i.Default || !i.Up || i.Device == "" || !has(pinned, i.Name) || has(wan.Devices, i.Device) || boards[i.Device] || i.Device == usbport.Dev {
			wan.Networks = append(wan.Networks, i.Name)
			continue
		}
		zones = append(zones, render.Zone{Name: upPrefix + i.Device, Networks: []string{i.Name}, Devices: []string{i.Device}, Masq: true})
	}
	si.Zones = append([]render.Zone{wan}, zones...)
}

// segapDevice: one of SegAP's own interfaces, which are not the device's networks.
func segapDevice(name string) bool {
	if strings.HasPrefix(name, "br-sg") || strings.HasPrefix(name, "segap-") {
		return true
	}
	n, err := strconv.Atoi(strings.TrimPrefix(name, "sg"))
	return err == nil && strings.HasPrefix(name, "sg") && n >= 1 && n <= render.TsMaxSlot
}

// alias finds the interface a config made for routers means: "wan" is the cable, "wwan" the Wi-Fi. The one with the
// default route and the lowest metric counts. Never a board that no link uses: it may have handed out the best default
// route, but SegAP cuts it off.
func alias(name string, ifs []render.Iface, boards map[string]bool, o Options) (render.Iface, bool) {
	if name != "wan" && name != "wwan" {
		return render.Iface{}, false
	}
	best := -1
	for n, i := range ifs {
		if i.Name == name {
			return render.Iface{}, false // the device has one of that name
		}
		if i.Device == "" || !i.Default || boards[i.Device] || isWifi(i.Device, o) != (name == "wwan") || !(isWifi(i.Device, o) || isWired(i.Device)) {
			continue
		}
		if best < 0 || i.Up && !ifs[best].Up || i.Up == ifs[best].Up && i.Metric < ifs[best].Metric {
			best = n
		}
	}
	if best < 0 {
		return render.Iface{}, false
	}
	return ifs[best], true
}

func isWifi(dev string, o Options) bool {
	for _, r := range o.Radios {
		if r.Netdev == dev {
			return true
		}
	}
	return strings.HasPrefix(dev, "wl")
}

func isWired(dev string) bool {
	return strings.HasPrefix(dev, "e") || strings.HasPrefix(dev, "usb")
}

// suspend: a network whose subnet the device already has on another interface can't run now. (On a router that is a
// problem of the config. Here the device moves between networks, and the others go on.)
func suspend(c *config.Config, si *render.SysInfo, ifs []render.Iface) {
	for _, g := range c.Groups {
		gw, ok := config.ParseIPv4(g.Gateway)
		if !g.Enabled || !ok || si.Suspended[g.ID] != "" {
			continue
		}
		for _, i := range ifs {
			for _, a := range i.Addrs {
				ip, pfx, ok := config.ParseCIDR(a)
				if !ok || !config.Overlaps(gw, g.Prefix, ip, pfx) || si.Suspended[g.ID] != "" {
					continue
				}
				if si.Suspended == nil {
					si.Suspended = map[string]string{}
				}
				si.Suspended[g.ID] = fmt.Sprintf("its subnet %s overlaps the network on %s (%s)", g.CIDR(), i.Name, a)
			}
		}
	}
}
