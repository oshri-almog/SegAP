package roothelper

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"time"
)

// Client asks the helper: segapd for its web page and the management server, and the USB console.
type Client struct {
	Path string // "": Socket
	// Timeout is how long an answer may take (0: 2 minutes). After it a change may still be carried out.
	Timeout time.Duration
}

// ErrNotRunning: nothing answers on the helper's socket, or it doesn't take this user.
var ErrNotRunning = errors.New("SegAP's root helper doesn't answer (service segap-root)")

// ErrNoSocket is an ErrNotRunning before anything was asked: the helper may be starting, and nothing was done.
var ErrNoSocket = fmt.Errorf("%w", ErrNotRunning)

// Do asks for an action of platform.Act*. A refusal is an *Error.
func (c Client) Do(action string, params json.RawMessage) (json.RawMessage, error) {
	var p any
	if len(params) > 0 {
		p = params
	}
	var out json.RawMessage
	return out, c.call(action, p, &out)
}

// State reports both accounts. It also notices a password that was changed with another program.
func (c Client) State() (Report, error) {
	var rep Report
	return rep, c.call("password_state", nil, &rep)
}

// Check is one try to log in. from is FromCable or the address of the web page's visitor. The account it returns has
// the change number a session belongs to. A refusal is an *Error.
func (c Client) Check(user, password, from string) (Account, error) {
	var acc Account
	return acc, c.call("password_check", checkParams{user, password, from}, &acc)
}

// Set changes a password and returns the new state. A refusal is an *Error.
func (c Client) Set(s Set) (Report, error) {
	var rep Report
	return rep, c.call("password_set", s, &rep)
}

func (c Client) call(action string, params, result any) error {
	path := c.Path
	if path == "" {
		path = Socket
	}
	req := request{Action: action}
	if params != nil {
		var err error
		if req.Params, err = json.Marshal(params); err != nil {
			return err
		}
	}
	line, err := json.Marshal(req)
	if err != nil {
		return err
	}
	timeout := c.Timeout
	if timeout <= 0 {
		// A change checks the present password and sets the new one, maybe after somebody else's.
		timeout = 2 * time.Minute
	}
	end := time.Now().Add(timeout)
	conn, err := net.DialTimeout("unix", path, min(timeout, 5*time.Second))
	if errors.Is(err, fs.ErrPermission) { // not one of its users: waiting doesn't help
		return ErrNotRunning
	}
	if err != nil {
		return ErrNoSocket
	}
	defer conn.Close()
	_ = conn.SetDeadline(end)
	if _, err := conn.Write(append(line, '\n')); err != nil {
		return ErrNotRunning
	}
	data, err := bufio.NewReader(conn).ReadBytes('\n')
	if err != nil {
		return ErrNotRunning
	}
	var ans struct {
		Result json.RawMessage `json:"result"`
		Error  *Error          `json:"error"`
	}
	if err := json.Unmarshal(data, &ans); err != nil {
		return errors.New("the root helper's answer can't be read")
	}
	if ans.Error != nil {
		return ans.Error
	}
	return json.Unmarshal(ans.Result, result)
}
