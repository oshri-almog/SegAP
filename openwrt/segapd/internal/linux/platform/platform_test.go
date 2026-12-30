package platform

import (
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func TestWebPort(t *testing.T) {
	f := system.NewFake()
	if p := WebPort(f); p != 8443 {
		t.Errorf("without a file: %d", p)
	}
	for text, want := range map[string]int{`{"port":9443}`: 9443, `{"port":65535,"x":1}`: 65535, `{}`: 8443, `{"port":0}`: 8443, `{"port":-1}`: 8443,
		`{"port":65536}`: 8443, `{"port":"9443"}`: 8443, `{"port":9443`: 8443, `null`: 8443, ``: 8443, `x`: 8443} {
		f.Files[WebFile] = []byte(text)
		if p := WebPort(f); p != want {
			t.Errorf("%q: %d, want %d", text, p, want)
		}
	}
}

func TestWord(t *testing.T) {
	for model, want := range map[string]string{"": "device", "Raspberry Pi Zero 2 W Rev 1.0\x00": "Raspberry Pi", "MangoPi MQ-Quad\x00": "device"} {
		f := system.NewFake()
		if model != "" {
			f.Files["/proc/device-tree/model"] = []byte(model)
		}
		if w := Word(f); w != want {
			t.Errorf("%q: %s", model, w)
		}
	}
}
