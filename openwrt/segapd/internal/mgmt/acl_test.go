package mgmt

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
)

// The hello announces that the access policy's share is enforced (server/ACCESS-POLICY.md, "What devices report")
// and that new networks take the address plan's block (server/ADDRESS-PLAN.md).
func TestHelloAnnouncesAclAndAddressing(t *testing.T) {
	var h map[string]any
	if err := json.Unmarshal(Hello(1, Device{Name: "r"}, "v", ""), &h); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"acl", "addressing"} {
		found := false
		for _, c := range h["caps"].([]any) {
			found = found || c == want
		}
		if !found {
			t.Fatalf("no %s in caps %v", want, h["caps"])
		}
	}
}

func TestTelemetryCarriesTheAclReport(t *testing.T) {
	// No share: no acl.
	data, _ := json.Marshal(BuildTel(TelInputs{Status: status.Status{State: "running"}, Rates: &RateTracker{}}))
	if strings.Contains(string(data), `"acl"`) {
		t.Fatalf("acl without a share: %s", data)
	}
	var skipped []string
	for i := 0; i < 70; i++ {
		skipped = append(skipped, fmt.Sprintf("r%d: network g9 isn't on this router", i))
	}
	skipped[0] = "r0: " + strings.Repeat("x", 500)
	st := status.Status{State: "running", Acl: &status.Acl{Rev: "7.3f2a", Rules: 4, Applied: true, Skipped: skipped}}
	data, _ = json.Marshal(BuildTel(TelInputs{Status: st, Rates: &RateTracker{}}))
	var m struct {
		Acl map[string]any `json:"acl"`
	}
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatal(err)
	}
	a := m.Acl
	if a["rev"] != "7.3f2a" || a["rules"] != 4.0 || a["applied"] != true || a["error"] != "" {
		t.Fatalf("acl %v", a)
	}
	list := a["skipped"].([]any)
	if len(list) != 64 || len(list[0].(string)) > 300 || list[63] != "7 more" || list[62] != skipped[62] {
		t.Fatalf("skipped: %d, first %d bytes, last %v", len(list), len(list[0].(string)), list[63])
	}
	// The report as the contract has it: skipped is a list even when empty.
	st.Acl = &status.Acl{Rev: "1", Skipped: []string{}, Error: "SegAP isn't running"}
	data, _ = json.Marshal(BuildTel(TelInputs{Status: st, Rates: &RateTracker{}}))
	if !strings.Contains(string(data), `"acl":{"rev":"1","rules":0,"applied":false,"skipped":[],"error":"SegAP isn't running"}`) {
		t.Fatalf("%s", data)
	}
}
