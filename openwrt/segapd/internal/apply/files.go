package apply

import (
	"fmt"
	"path"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// RenderFiles is what `segapd render` writes for a config on a router (without touching any router):
//
//   - uci.batch: the segap_* sections and radio options, with the commits;
//   - dnsmasq.conf: the dnsmasq drop-in;
//   - segap.nft: SegAP's nft table;
//   - commands.sh: every command segapd runs to apply it where SegAP isn't set up yet;
//   - usb.sh: the USB links' addresses, routes and rules (only with links up in the sysinfo's "usb");
//   - ts.sh: the Tailscale nodes' namespaces, links, in-namespace rules and nft tables, private /etc and daemons
//     (only with nodes in the sysinfo's "ts");
//   - warnings.txt.
//
// For another backend uci.batch and dnsmasq.conf give way to the plan's own files (Plan.Os: by their base names) and
// its firewall, sgfw.nft.
//
// A config with problems gives only problems.txt ("path: message" per line).
func RenderFiles(c *config.Config, si *render.SysInfo) map[string]string {
	return RenderFilesWith(nil, c, si)
}

// RenderFilesWith is RenderFiles for a device run by os (nil: OpenWrt). commands.sh comes from a fake system, which
// si seeds; os's steps must get by with that.
func RenderFilesWith(os Backend, c *config.Config, si *render.SysInfo) map[string]string {
	if os == nil {
		os = &OpenWrt{}
	}
	os.AdaptSysInfo(c, si)
	plan := render.Render(c, si)
	os.Compile(c, si, plan)
	probs := append(config.Validate(c), plan.Problems...)
	if len(probs) > 0 {
		var b strings.Builder
		for _, p := range probs {
			fmt.Fprintf(&b, "%s: %s\n", p.Path, p.Message)
		}
		return map[string]string{"problems.txt": b.String()}
	}
	files := map[string]string{
		"uci.batch":    plan.UCIBatch(),
		"dnsmasq.conf": plan.Dnsmasq,
		"segap.nft":    plan.Nft,
		"warnings.txt": lines(plan.Warnings),
	}
	if plan.Os != nil {
		delete(files, "uci.batch")
		delete(files, "dnsmasq.conf")
		files["sgfw.nft"] = plan.Os.Fw
		for _, o := range plan.Os.Files {
			files[path.Base(o.Path)] = o.Text
		}
	}
	f := system.NewFake()
	f.SeedFromSysInfo(si)
	paths := DefaultPaths()
	e := NewEngine(f, paths, nil)
	e.OS, e.Cause = os, CauseApply
	e.SetApplied(&render.Plan{})
	e.SetLeaseFile(si.Dnsmasq.LeaseFile)
	rep, err := e.Apply(plan)
	var b strings.Builder
	b.WriteString("#!/bin/sh\n# What segapd runs to apply this config on a router where SegAP is not set up yet.\n\n")
	for _, call := range f.Calls {
		// segapd's own bookkeeping files are left out.
		if strings.HasPrefix(call, "cat > "+paths.StateFile) || strings.HasPrefix(call, "cat > "+paths.PortsFile) {
			continue
		}
		b.WriteString(call + "\n")
	}
	if err != nil {
		fmt.Fprintf(&b, "# apply failed: %v\n", err)
	}
	if rep != nil && len(rep.Warnings) > 0 {
		files["warnings.txt"] += lines(rep.Warnings)
	}
	files["commands.sh"] = b.String()
	if usb := render.UsbNetFor(c, si.Usb).Script(); usb != "" {
		files["usb.sh"] = usb
	}
	if tss := render.TsScript(render.TsNodesFor(c, si)); tss != "" {
		files["ts.sh"] = tss
	}
	return files
}

func lines(list []string) string {
	if len(list) == 0 {
		return ""
	}
	return strings.Join(list, "\n") + "\n"
}
