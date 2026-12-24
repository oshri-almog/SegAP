package render

import "testing"

// Per group, the rules apply in the order the design needs: the tailnet (router's Tailscale) before the exit node,
// the local routes before the exit node, the exit node before a pinned uplink (P1: 940+n main, 960+n table), and
// none of them in the USB links' 950-953 or after GL's own (1001+).
func TestTsRulePrefsOrder(t *testing.T) {
	for n := 1; n <= 8; n++ {
		access, exitMain, exit := TsAccessPref+n, TsExitMainPref+n, TsExitPref+n
		nodeMain, nodeUp := TsNodeMainPref+n, TsNodeUpPref+n
		if !(access < exit && exitMain < exit && exit < RulePref(1) && nodeMain < nodeUp && nodeUp < 1001) {
			t.Errorf("n=%d: %d %d %d %d %d", n, access, exitMain, exit, nodeMain, nodeUp)
		}
		for _, p := range []int{access, exitMain, exit, nodeMain, nodeUp} {
			if (p >= UsbPrefFirst && p <= UsbPrefLast) || (p >= MainPrefFirst && p <= MainPrefLast) || (p >= PrefFirst && p <= PrefLast) {
				t.Errorf("n=%d: pref %d collides with P1/P2", n, p)
			}
		}
		if !OwnTsRule(access, "br-sg-g1") || !OwnTsRule(nodeUp, "sg12") || OwnTsRule(nodeUp, "br-sg-g1") || OwnTsRule(exit, "sg3") {
			t.Errorf("n=%d: ownership", n)
		}
	}
	if !OwnTsTable(60001) || !OwnTsTable(60250) || OwnTsTable(60000) || OwnTsTable(61101) {
		t.Error("tables")
	}
}
