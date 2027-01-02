// Package logins makes the Tailscale logins of SegAP's nodes safe for root. They were segapduser's, and a node's own Tailscale writes
// in its folder as well; a SegAP up to version 0.9.4, which an upgrade that fails or an older package brings back, starts Tailscale as root
// with them. And what Tailscale keeps there isn't only the login: one setting in it lets somebody of the tailnet log in as root over
// SSH, others hand out files. So of each folder only what a login is made of stays (PI-USERS-DESIGN.md 14.9).
//
// The package's folders.sh runs it (segapd root-logins <folder>) when the folders are root's again and nothing of segapduser's runs.
package logins

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

const stateFile = "tailscaled.state"

var (
	folder  = regexp.MustCompile(`^[a-z0-9]{1,16}$`) // a network's ID, or "router"
	profile = regexp.MustCompile(`^profile-[0-9a-zA-Z]{1,64}$`)
	machine = regexp.MustCompile(`^privkey:[0-9a-f]{64}$`)
)

// keptPrefs are Tailscale's settings (ipn.Prefs) that stay as they are: who the machine is, and what SegAP sets itself.
var keptPrefs = map[string]bool{"Config": true, "WantRunning": true, "LoggedOut": true, "Hostname": true, "ProfileName": true,
	"ExitNodeID": true, "ExitNodeIP": true, "AdvertiseRoutes": true, "AdvertiseTags": true}

// setPrefs are those SegAP gives each login (ts.loginArgs): left out, Tailscale would take its own defaults for them.
var setPrefs = map[string]string{"RouteAll": "false", "CorpDNS": "false", "NetfilterMode": "0"}

// Clean goes through dir, which has a folder for each node. What isn't part of a login is deleted, and so is a login that it doesn't
// understand, which note is told. An error means that something is still there that must not be.
func Clean(dir string, note func(string)) error {
	nodes, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var errs []error
	for _, n := range nodes {
		path := filepath.Join(dir, n.Name())
		if !n.IsDir() || !folder.MatchString(n.Name()) {
			errs = append(errs, os.RemoveAll(path))
			continue
		}
		files, err := os.ReadDir(path)
		errs = append(errs, err)
		for _, f := range files {
			file := filepath.Join(path, f.Name())
			switch name := f.Name(); {
			case f.Type().IsRegular() && (name == "slot" || name == "hostname"):
			case f.Type().IsRegular() && name == stateFile:
				if err := cleanFile(file); err != nil {
					note(fmt.Sprintf("the Tailscale login of %s is deleted, sign in again: %v", n.Name(), err))
					errs = append(errs, os.RemoveAll(file), os.RemoveAll(file+".tmp"))
				}
			default:
				errs = append(errs, os.RemoveAll(file))
			}
		}
	}
	return errors.Join(errs...)
}

func cleanFile(file string) error {
	old, err := platform.ReadPlain(file)
	if err != nil {
		return err
	}
	data, err := clean(old)
	if err != nil || bytes.Equal(data, old) {
		return err
	}
	tmp := file + ".tmp"
	if err := os.RemoveAll(tmp); err != nil { // one that was left there
		return err
	}
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err = errors.Join(err, f.Sync(), f.Close()); err == nil {
		err = os.Rename(tmp, file)
	}
	return err
}

// clean is the same login without anything else. The file is a table of Tailscale's (ipn/store.FileStore): the machine's key, the list
// of the accounts, which of them is in use, and for each its settings with its keys. An account is found by the name it has in
// the table, so each name must be one of an account's: settings that came from another entry would go unseen here.
func clean(data []byte) ([]byte, error) {
	var all map[string][]byte
	if err := json.Unmarshal(data, &all); err != nil {
		return nil, fmt.Errorf("it isn't a file of Tailscale's: %w", err)
	}
	out := map[string][]byte{}
	for name, v := range all {
		switch {
		case name == "_machinekey" && machine.Match(v), name == "_current-profile" && profile.Match(v):
			out[name] = v
		case name == "_profiles":
			list, err := accounts(v)
			if err != nil {
				return nil, err
			}
			out[name] = list
		case profile.MatchString(name):
			p, err := prefs(v)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", name, err)
			}
			out[name] = p
		}
	}
	return json.MarshalIndent(out, "", "  ")
}

func accounts(data []byte) ([]byte, error) {
	var list map[string]map[string]json.RawMessage
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, fmt.Errorf("the list of accounts: %w", err)
	}
	for id, a := range list {
		var key string
		if json.Unmarshal(a["Key"], &key) != nil || !profile.MatchString(key) {
			delete(list, id)
			continue
		}
		for name := range a {
			if !keptAccount[name] {
				delete(a, name)
			}
		}
	}
	return json.Marshal(list)
}

// keptAccount are the fields of an account in the list (ipn.LoginProfile). By their exact names: Go also takes "key" for Key.
var keptAccount = map[string]bool{"ID": true, "Name": true, "NetworkProfile": true, "Key": true, "UserProfile": true, "NodeID": true,
	"ControlURL": true}

func prefs(data []byte) ([]byte, error) {
	var p map[string]json.RawMessage
	if err := json.Unmarshal(data, &p); err != nil {
		return nil, err
	}
	for name := range p {
		if !keptPrefs[name] && !(name == "ControlURL" && tailscales(p[name])) {
			delete(p, name)
		}
	}
	for name, v := range setPrefs {
		p[name] = json.RawMessage(v)
	}
	return json.Marshal(p)
}

// tailscales: the server is Tailscale's own. SegAP has no setting for another one.
func tailscales(v json.RawMessage) bool {
	var url string
	return json.Unmarshal(v, &url) == nil && (url == "https://controlplane.tailscale.com" || url == "https://login.tailscale.com")
}

// Main is "segapd root-logins <folder>".
func Main(args []string) int {
	// It deletes what it doesn't know, so it goes nowhere else. (Below another root, for the package's tests.)
	if len(args) != 1 || !strings.HasSuffix(filepath.Clean(args[0]), platform.StateDir+"/ts") {
		fmt.Fprintln(os.Stderr, "usage: segapd root-logins "+platform.StateDir+"/ts   (the package's scripts run it)")
		return 2
	}
	say := func(text string) { fmt.Fprintln(os.Stderr, "SegAP:", text) }
	if err := Clean(args[0], say); err != nil {
		say(err.Error())
		return 1
	}
	return 0
}
