// Package api answers the local API's methods that only a plain Linux has, net_info, platform_get and secret_get
// (read only) and the USB port's usb_port_* (daemon.Daemon.Extra).
package api

import (
	"encoding/json"
	"errors"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// NetInfo is net_info: the device's own network.
type NetInfo struct {
	Hostname string         `json:"hostname"`
	Uplinks  []render.Iface `json:"uplinks"`
	Subnets  []string       `json:"subnets"` // its own subnets, for the checks of a new network's address
}

// PlatformInfo is platform_get.
type PlatformInfo struct {
	Platform  platform.Settings `json:"platform"`
	Radios    []platform.Radio  `json:"radios"`
	Countries []string          `json:"countries"` // two-letter codes
	Warnings  []string          `json:"warnings"`
}

// SecretParams are secret_get's input: one network's Wi-Fi password, for Show and the QR code.
type SecretParams struct {
	Kind string `json:"kind"` // "network"
	ID   string `json:"id"`
}

// Secret is secret_get's answer.
type Secret struct {
	Secret string `json:"secret"`
}

// New makes the methods' handler; ok is false for any other method.
func New(s system.System, c *apply.Controller) func(method string, p json.RawMessage) (res any, ok bool, err error) {
	return func(method string, p json.RawMessage) (any, bool, error) {
		switch method {
		case "net_info", "platform_get", "secret_get":
			return nil, true, errors.New(method + " is not built yet")
		}
		return usbPort(s, method, p)
	}
}
