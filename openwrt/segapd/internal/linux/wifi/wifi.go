// Package wifi runs SegAP's access points on a plain Linux: hostapd in a systemd unit per band, its control socket, the
// ports it makes and the devices on it.
package wifi

import (
	"errors"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

var errNotYet = errors.New("running access points is not built yet")

// Manager runs the access points.
type Manager struct {
	Sys  system.System
	Logf func(format string, a ...any)
}

// New makes a Manager.
func New(s system.System, logf func(string, ...any)) *Manager {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	return &Manager{Sys: s, Logf: logf}
}

// Start starts r's access point, or starts it again; it returns once hostapd says that it is up.
func (m *Manager) Start(r render.OsRadio) error { return errNotYet }

// Stop takes the access point ifname down; one that isn't there is no error.
func (m *Manager) Stop(ifname string) error { return errNotYet }

// ReloadPasswords makes ifname's hostapd read its password file again; devices whose password is gone are put off.
func (m *Manager) ReloadPasswords(ifname string) error { return errNotYet }

// Stations are the devices on ifname.
func (m *Manager) Stations(ifname string) ([]status.HostapdClient, error) { return nil, errNotYet }
