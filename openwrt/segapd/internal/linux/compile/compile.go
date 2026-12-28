// Package compile turns the rendered plan into what a plain Linux runs (Plan.Os): hostapd's and dnsmasq's files and
// the nft tables. It is pure: no files, no commands.
package compile

import (
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// Options are the facts of the device a plan is made for.
type Options struct {
	Platform platform.Settings
	Radios   []platform.Radio
	GuiPort  int // the web GUI's port, closed to SegAP's networks
}

// Adapt changes the facts before the renderer gets them: the radios SegAP uses, the wan zone made of the uplinks, the
// networks that can't run (si.Suspended).
func Adapt(c *config.Config, si *render.SysInfo, o Options) {}

// Compile fills p.Os from the rendered sections and adds Problems and Warnings.
func Compile(c *config.Config, si *render.SysInfo, p *render.Plan, o Options) {
	p.Problems = append(p.Problems, config.Problem{Path: "", Message: "SegAP can't make a plan for this system yet"})
}
