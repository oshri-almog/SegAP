package system

import (
	"bytes"
	"crypto/rand"
	"fmt"
	"strconv"
	"strings"
)

// lowFlashKB: with less than this free on /etc, room for a UCI commit is tried first.
const lowFlashKB = 512

// roomFile is written and deleted again to try whether the flash takes more: jffs2 refuses writes with tens of KB
// still "free", so df doesn't tell.
const roomFile = "/etc/segap/room"

// UCIBatch runs uci batch with SegAP's own save dir, and makes sure its commits were written. On a full flash uci
// says nothing and exits 0, and an older one (GL-AR300M) leaves the config cut short or empty: the router's network
// or Wi-Fi settings would be gone. So with little flash left the room is tried first, and every section the batch
// makes is looked for afterwards; when one is missing the config's file is put back as it was.
func UCIBatch(s System, saveDir, text string) error {
	made := map[string][]string{} // config -> its sections set by the batch
	var cfgs []string
	for _, line := range strings.Split(text, "\n") {
		if cfg, ok := strings.CutPrefix(line, "commit "); ok {
			cfgs = append(cfgs, strings.TrimSpace(cfg))
		} else if set, ok := strings.CutPrefix(line, "set "); ok {
			name, _, _ := strings.Cut(set, "=")
			if p := strings.Split(name, "."); len(p) == 2 {
				made[p[0]] = append(made[p[0]], p[1])
			}
		}
	}
	old := map[string][]byte{}
	need := 4096 + len(text)
	for _, cfg := range cfgs {
		if data, err := s.ReadFile("/etc/config/" + cfg); err == nil {
			old[cfg] = data
			need += len(data)
		}
	}
	if err := room(s, need); err != nil {
		return err
	}
	if err := s.ExecInput(text, "uci", "-t", saveDir, "batch"); err != nil {
		return err
	}
	for _, cfg := range cfgs {
		file := "/etc/config/" + cfg
		now, err := s.ReadFile(file)
		short := err == nil && len(old[cfg]) > 0 && len(bytes.TrimSpace(now)) == 0
		missing := ""
		if out, err := s.Query("uci", "-q", "show", cfg); err == nil && !short {
			have := map[string]bool{}
			for _, sec := range ParseUCIShow(out) {
				have[sec.Name] = true
			}
			for _, name := range made[cfg] {
				if !have[name] {
					missing = name
					break
				}
			}
		}
		if !short && missing == "" {
			continue
		}
		if data, ok := old[cfg]; ok && !bytes.Equal(data, now) {
			if err := s.WriteFile(file, data); err != nil {
				return fmt.Errorf("the router could not save %s, and its settings before could not be put back: %w", file, err)
			}
		}
		return fmt.Errorf("the router could not save %s (is its flash full?): it was left as it was", file)
	}
	return nil
}

// room tries, when little flash is left, whether need more bytes can be written.
func room(s System, need int) error {
	out, err := s.Query("df", "-k", "/etc")
	if err != nil {
		return nil
	}
	f := strings.Fields(out[strings.LastIndex(strings.TrimSpace(out), "\n")+1:])
	if len(f) < 4 {
		return nil
	}
	free, err := strconv.Atoi(f[len(f)-3])
	if err != nil || free >= lowFlashKB {
		return nil
	}
	data := make([]byte, need) // random: jffs2 compresses
	_, _ = rand.Read(data)
	err = s.WriteFile(roomFile, data)
	_ = s.Remove(roomFile)
	_ = s.Remove(roomFile + ".tmp")
	if err != nil {
		return fmt.Errorf("the router's flash is full (%d KB left): its settings were not changed; free some space on it: %w", free, err)
	}
	return nil
}
