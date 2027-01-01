// Package api answers the local API's methods that only a plain Linux has, net_info, platform_get and secret_get
// (read only) and the USB port's usb_port_* (daemon.Daemon.Extra).
package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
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

	SystemCountry string             `json:"systemCountry"` // the Wi-Fi country already set on the device ("": none), to preselect
	Usb           []facts.UsbTrouble `json:"usb"`           // USB devices with a problem; their texts are in Warnings too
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
		var res any
		var err error
		switch method {
		case "net_info":
			res, err = netInfo(s)
		case "platform_get":
			res = platformGet(s)
		case "secret_get":
			res, err = secretGet(c, p)
		default:
			return usbPort(s, method, p)
		}
		if err != nil {
			return nil, true, err
		}
		return res, true, nil
	}
}

func netInfo(s system.System) (*NetInfo, error) {
	up, err := facts.Uplinks(s)
	if err != nil {
		return nil, fmt.Errorf("can't read the network interfaces: %w", err)
	}
	subnets, err := facts.Subnets(s)
	if err != nil {
		return nil, fmt.Errorf("can't read the network interfaces: %w", err)
	}
	return &NetInfo{Hostname: facts.Hostname(s), Uplinks: up, Subnets: subnets}, nil
}

// platformGet always answers: the page needs the countries also when a radio or the settings can't be read, and then
// says so.
func platformGet(s system.System) *PlatformInfo {
	out := &PlatformInfo{Radios: []platform.Radio{}, Countries: facts.Countries(s), Usb: facts.UsbTroubles(s), Warnings: []string{}}
	st, err := platform.Load(s)
	if err != nil {
		st = platform.Settings{}
		out.Warnings = append(out.Warnings, "The country and radio settings can't be read ("+err.Error()+"): choose them again")
	}
	if st.Radios == nil {
		st.Radios = map[string]string{}
	}
	out.Platform, out.SystemCountry = st, facts.SystemCountry(s)
	radios, err := facts.Radios(s)
	if err != nil {
		out.Warnings = append(out.Warnings, "The Wi-Fi radios can't be read: "+err.Error())
	} else {
		out.Radios = append(out.Radios, radios...)
	}
	out.Warnings = append(out.Warnings, facts.Warnings(s, st, out.Usb, radios, err == nil)...)
	return out
}

// secretGet is the one way a password leaves the device: the Wi-Fi password of one stored network, nothing else.
func secretGet(c *apply.Controller, p json.RawMessage) (*Secret, error) {
	var in SecretParams
	dec := json.NewDecoder(bytes.NewReader(p))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		return nil, errors.New("secret_get needs {kind, id}")
	}
	if in.Kind != "network" || in.ID == "" {
		return nil, errors.New("secret_get gives only a network's Wi-Fi password: {kind: \"network\", id}")
	}
	stored, err := c.ConfigGet()
	if err != nil {
		return nil, err
	}
	cfg, err := config.Parse(stored.Config)
	if err != nil {
		return nil, err
	}
	g := cfg.Group(in.ID)
	if g == nil {
		return nil, errors.New("there is no such network")
	}
	if g.Password == "" {
		return nil, errors.New("this network has no password")
	}
	return &Secret{Secret: g.Password}, nil
}
