package platform

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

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

// The folder can belong to segapduser, and root reads it as well: for the page and for the USB port's guard.
func TestWebPortFollowsNothing(t *testing.T) {
	dir := t.TempDir()
	file, elsewhere := filepath.Join(dir, "webui.json"), filepath.Join(dir, "elsewhere")
	port := func() int {
		t.Helper()
		got := make(chan int, 2)
		go func() { got <- WebPortIn(system.Beating{System: system.Logged{System: system.Real{}}}, dir) }()
		go func() { got <- WebPortIn(system.Real{}, dir) }()
		var p [2]int
		for i := range p { // with and without segapd's wrappers
			select {
			case p[i] = <-got:
			case <-time.After(5 * time.Second):
				t.Fatal("it waits")
			}
		}
		if p[0] != p[1] {
			t.Errorf("two answers: %v", p)
		}
		return p[0]
	}
	put := func(name, text string) {
		t.Helper()
		if err := os.WriteFile(name, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	put(elsewhere, `{"port":9443}`)
	if err := os.Symlink(elsewhere, file); err != nil {
		t.Fatal(err)
	}
	if p := port(); p != GuiPort {
		t.Errorf("a link: %d", p)
	}
	_ = os.Remove(file)
	put(file, `{"port":9443}`)
	if p := port(); p != 9443 {
		t.Errorf("a file: %d", p)
	}
	_ = os.Remove(file)
	if err := syscall.Mkfifo(file, 0o600); err != nil {
		t.Skip(err)
	}
	if p := port(); p != GuiPort {
		t.Errorf("a pipe: %d", p)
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
