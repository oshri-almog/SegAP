package daemon

import (
	"encoding/json"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func TestExtraComesBeforeTheUpgradesAndAfterTheRest(t *testing.T) {
	f := system.NewFake()
	d := &Daemon{Log: NewLogBuf(10), Ctl: apply.NewController(f, apply.DefaultPaths(), nil)}
	var asked []string
	d.Extra = func(method string, p json.RawMessage) (any, bool, error) {
		asked = append(asked, method)
		return "extra", method == "net_info" || method == "upgrade_status", nil
	}
	for method, want := range map[string]bool{"net-info": true, "upgrade_status": true, "ping": false, "ts_info": false, "nothing": false} {
		res, _ := d.Handle(Request{Method: method})
		if (res == "extra") != want {
			t.Errorf("%s: %v", method, res)
		}
	}
	for _, m := range asked {
		if m == "ping" || m == "ts_info" {
			t.Errorf("asked for %s", m)
		}
	}
}
