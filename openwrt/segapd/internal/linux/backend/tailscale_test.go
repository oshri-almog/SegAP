package backend

import (
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
)

// The package has the checksums of the programs of the Tailscale that segapd downloads, for both kinds of processor: without them an
// upgrade takes it for something that segapduser made, and deletes it. test/linux/package/tailscale.sh compares them with the real ones.
func TestThePackageKnowsTheTailscaleItDownloads(t *testing.T) {
	data, err := os.ReadFile("../../../../package/linux/files/usr/lib/segap/tailscale/SHA256SUMS")
	if err != nil {
		t.Fatal(err)
	}
	for _, arch := range []string{"arm64", "amd64"} {
		for _, program := range []string{"tailscale", "tailscaled"} {
			line := regexp.MustCompile(`(?m)^[0-9a-f]{64}  tailscale_` + regexp.QuoteMeta(ts.PinnedVersion) + "_" + arch + "/" + program + `$`)
			if len(line.FindAllString(strings.ReplaceAll(string(data), "\r", ""), -1)) != 1 {
				t.Errorf("no checksum of %s %s for %s", program, ts.PinnedVersion, arch)
			}
		}
	}
}
