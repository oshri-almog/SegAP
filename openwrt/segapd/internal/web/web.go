// Package web is the web GUI's server on a plain Linux: HTTPS with a self-signed certificate, the password and its
// sessions, and the list of the local API's methods a page may call. The router doesn't have it (LuCI does this there,
// and net/http would not fit on its flash).
package web

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

var errNotYet = errors.New("the web server is not built yet")

// Options are what the server works with.
type Options struct {
	Version string
	Port    int    // 0: webui.json's, else platform.GuiPort
	EtcDir  string // webui.json, webui-auth.json, tls/; "": platform.EtcDir
	RunDir  string // the sessions; "": platform.RunDir
	Logf    func(format string, a ...any)
	// Handle runs a method of the local API (daemon.Daemon.Handle). An *apply.RemoteError carries a code ("conflict",
	// "busy", "invalid") and details for the page; they may hold passwords, to be masked as in any answer.
	Handle func(method string, params json.RawMessage) (any, error)
	// Keep confirms the change with id (apply.Controller.ConfirmID; the status' pending names it).
	Keep func(id string) error
	// Hostname is the device's name now, one of the right Host headers.
	Hostname func() string
}

// Server is a running server.
type Server struct{ Options Options }

// Start listens and serves until ctx ends.
func Start(ctx context.Context, o Options) (*Server, error) {
	if o.Port == 0 {
		o.Port = platform.GuiPort
	}
	return nil, errNotYet
}

// SetupCode makes a new one-time code for the first password (segapd webui setup-code).
func SetupCode(etcDir string) (string, error) { return "", errNotYet }

// SetPassword replaces the password and ends every session (segapd webui passwd).
func SetPassword(etcDir, password string) error { return errNotYet }
