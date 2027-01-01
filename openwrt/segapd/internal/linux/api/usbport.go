package api

import (
	"encoding/json"
	"errors"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// UsbPortSetParams are usb_port_set's input. The config may be a part: what isn't in it stays as it is.
type UsbPortSetParams struct {
	Config json.RawMessage `json:"config"`
}

// UsbPortSet is its answer: the change that now waits for usb_port_keep, or null for one that needed no confirm.
type UsbPortSet struct {
	Pending *usbport.PendingInfo `json:"pending"`
	Warning string               `json:"warning,omitempty"` // of settings that are stored but not in force yet
}

// usbPort answers usb_port_get, usb_port_set, usb_port_keep and usb_port_revert; ok is false for any other method.
func usbPort(s system.System, method string, params json.RawMessage) (res any, ok bool, err error) {
	if platform.Unprivileged(s) {
		return usbPortByRoot(s, method, params)
	}
	return usbPortOn(usbport.New(s, nil), method, params)
}

// usbPortByRoot: the port is root's. Its state can be read by all.
func usbPortByRoot(s system.System, method string, params json.RawMessage) (any, bool, error) {
	switch method {
	case "usb_port_get":
		return usbport.New(s, nil).Get(), true, nil
	case "usb_port_set":
		var in UsbPortSetParams
		if json.Unmarshal(params, &in) != nil || len(in.Config) == 0 || string(in.Config) == "null" {
			return nil, true, errPortSet
		}
		var out UsbPortSet
		err := platform.AskRootFor(s, platform.ActPortSet, platform.RootPort{Config: in.Config}, &out)
		if err != nil {
			return nil, true, err
		}
		return out, true, nil
	case "usb_port_keep":
		return struct{}{}, true, platform.AskRoot(s, platform.ActPortKeep, nil)
	case "usb_port_revert":
		return struct{}{}, true, platform.AskRoot(s, platform.ActPortRevert, nil)
	}
	return nil, false, nil
}

var errPortSet = errors.New("usb_port_set needs {config}")

func usbPortOn(p *usbport.Port, method string, params json.RawMessage) (any, bool, error) {
	done := func(err error) (any, bool, error) {
		if err != nil {
			return nil, true, err
		}
		return struct{}{}, true, nil
	}
	switch method {
	case "usb_port_get":
		return p.Get(), true, nil
	case "usb_port_set":
		var in UsbPortSetParams
		if json.Unmarshal(params, &in) != nil || len(in.Config) == 0 || string(in.Config) == "null" {
			return nil, true, errPortSet
		}
		c, err := usbport.Merge(usbport.Current(p.Sys), in.Config)
		if err != nil {
			return nil, true, err
		}
		pd, err := p.Set(c, usbport.ByUser)
		if err != nil {
			return nil, true, err
		}
		return UsbPortSet{Pending: p.Info(pd), Warning: p.Warning}, true, nil
	case "usb_port_keep":
		return done(p.Keep())
	case "usb_port_revert":
		return done(p.Revert())
	}
	return nil, false, nil
}
