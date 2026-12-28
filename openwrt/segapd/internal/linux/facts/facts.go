// Package facts reads what the renderer and the management server need to know about a plain Linux: interfaces, uplinks,
// radios, the model and the device's MAC. It changes nothing.
package facts

import (
	"errors"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/mgmt"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

var errNotYet = errors.New("reading this system's facts is not built yet")

// Collect is the device as the renderer sees it.
func Collect(s system.System) (*render.SysInfo, error) { return nil, errNotYet }

// Radios are the device's Wi-Fi radios, also those SegAP doesn't use.
func Radios(s system.System) ([]platform.Radio, error) { return nil, errNotYet }

// Uplinks are the interfaces with a default route that isn't SegAP's.
func Uplinks(s system.System) ([]render.Iface, error) { return nil, errNotYet }

// Device is the device as the management server shows it.
func Device(s system.System) mgmt.Device { return mgmt.Device{} }

// DeviceMAC is the MAC that names the device ("" if none is known yet).
func DeviceMAC(s system.System) string { return "" }

// ForeignBoard reports whether the HaLow board with network interface netdev is the device's own internet connection.
func ForeignBoard(s system.System, netdev string) bool { return false }
