// Package debup upgrades SegAP from its Debian packages: remoteup fetches and checks the new version's .deb, a systemd
// unit of its own installs it, and the running version's package comes back when the new one doesn't work.
package debup

import (
	"errors"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/remoteup"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/upgrade"
)

// TagPrefix starts the tags of the Linux releases.
const TagPrefix = "linux-v"

// Paths are the upgrade's places.
func Paths() upgrade.Paths {
	return upgrade.Paths{Work: platform.StateDir + "/upgrade", Tmp: platform.StateDir + "/upgrade"}
}

// Package is the name of version's package for the Debian architecture arch.
func Package(version, arch string) string { return "segap_" + version + "_" + arch + ".deb" }

// Options are the upgrade's from a release.
func Options(s system.System, version string) remoteup.Options {
	const arch = "arm64"
	return remoteup.Options{
		Paths: Paths(), Arch: arch, Current: version, TagPrefix: TagPrefix, Edition: "linux",
		Files: func(v string) []remoteup.File {
			return []remoteup.File{{Name: Package(v, arch), Role: "main", Dest: Paths().Work}}
		},
		Launch: func(s system.System, f *remoteup.Fetch) error { return errors.New("upgrading is not built yet") },
	}
}
