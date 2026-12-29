package usbport

import (
	"encoding/json"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// Zone is what SegAP's firewall has to know of the port in the role lan (compile.Options.UsbLan). There is none in the
// other roles: off passes nothing on, which the guard sees to alone, and wan is an uplink like any other.
type Zone struct {
	Net         string   `json:"net"`     // the subnet it serves
	Address     string   `json:"address"` // the board's address in it
	Ports       []int    `json:"ports"`   // the board's ports the device on the cable may open: SSH and the web page, or none
	Internet    bool     `json:"internet"`
	HomeNetwork bool     `json:"homeNetwork"`
	CanReach    []string `json:"canReach"` // ids of SegAP networks
}

// LanZone reads it from the port's files, nil when the port doesn't work as lan. It asks no program, so it can be read
// every few seconds.
func LanZone(s system.System) *Zone {
	p := &Port{Sys: s}
	st := p.state()
	net, ok := st.lanNet()
	c := Current(s)
	if !ok || c.Role != Lan { // or it is about to be another role: closed until that is settled
		return nil
	}
	z := &Zone{Net: net, Address: st.Address, Ports: []int{}, Internet: c.Lan.Internet, HomeNetwork: c.Lan.HomeNetwork,
		CanReach: c.Lan.CanReach}
	if c.Manage {
		z.Ports = append(p.sshPorts(), platform.WebPort(s))
	}
	return z
}

// LanNet is the subnet the port serves now; ok is false in the other roles.
func LanNet(s system.System) (cidr string, ok bool) { return (&Port{Sys: s}).state().lanNet() }

func (st *State) lanNet() (cidr string, ok bool) {
	if st == nil || st.Role != Lan {
		return "", false
	}
	return config.CIDR(st.Address, st.Prefix), true
}

// String tells one zone from another; "" for none.
func (z *Zone) String() string {
	if z == nil {
		return ""
	}
	data, _ := json.Marshal(z)
	return string(data)
}
