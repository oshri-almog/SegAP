// Package host is what SegAP changes on the device itself, outside its own networks, and how it is put back:
// NetworkManager's hold on a radio, other firewalls, sysctls, the country; and the guard over the device's own
// connections.
package host

import (
	"errors"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

var errNotYet = errors.New("changing this system's settings is not built yet")

// Saved are the device's own settings from before SegAP's first change (platform.HostFile).
type Saved struct{}

// Snapshot reads them once: later calls return the first ones.
func Snapshot(s system.System) (*Saved, error) { return nil, errNotYet }

// Restore puts them back.
func (h *Saved) Restore(s system.System) error { return errNotYet }

// Coexist lets SegAP's packets on devs through other firewalls (ufw, Docker); an error names a program SegAP can't run
// beside.
func Coexist(s system.System, devs []string) (warnings []string, err error) { return nil, errNotYet }

// HoldRadio takes the radio with permMAC from NetworkManager, or gives it back.
func HoldRadio(s system.System, permMAC string, hold bool) error { return errNotYet }

// SetCountry sets the Wi-Fi country of the whole device.
func SetCountry(s system.System, cc string) error { return errNotYet }

// Routes are the device's own ways out and the connections people use it over, as they are at one moment.
type Routes struct{}

// ReadRoutes reads them now: before a change.
func ReadRoutes(s system.System) (Routes, error) { return Routes{}, errNotYet }

// Guard watches after a change that they still work.
type Guard struct {
	Sys system.System
	Now func() time.Time
}

// Open starts to watch for d.
func (g *Guard) Open(before Routes, d time.Duration) {}

// Left is how long it still watches (0: it doesn't).
func (g *Guard) Left() time.Duration { return 0 }

// Check looks now; ok is false when something that worked is gone, and why.
func (g *Guard) Check() (ok bool, reason string) { return true, "" }
