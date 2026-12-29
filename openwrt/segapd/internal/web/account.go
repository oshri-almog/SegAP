package web

import (
	"errors"
	"sync"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/roothelper"
)

// account is what the root helper says of segapduser: whether it has a password, and the number of its last change. A
// session is of one number: a changed password, wherever it was changed, ends the sessions of before.
type account struct {
	helper Helper

	mu     sync.Mutex
	rep    roothelper.Report
	err    error
	begun  time.Time     // when the helper was asked for rep
	asking chan struct{} // closed when the present question is answered; nil: none
}

const (
	stateAge  = 2 * time.Second // a password changed elsewhere ends the sessions after this long
	stateWait = 5 * time.Second
)

var errHelper = &refusal{503, "helper", "SegAP can't check the password: its root helper doesn't answer (service segap-root).", 0, 0}

// state is the helper's report, asked for at after or later.
func (a *account) state(after time.Time) (roothelper.Report, error) {
	t := time.NewTimer(stateWait)
	defer t.Stop()
	for {
		a.mu.Lock()
		if !a.begun.IsZero() && !a.begun.Before(after) {
			rep, err := a.rep, a.err
			a.mu.Unlock()
			return rep, err
		}
		if a.asking == nil {
			a.asking = make(chan struct{})
			go a.ask(time.Now(), a.asking)
		}
		asking := a.asking
		a.mu.Unlock()
		select {
		case <-asking:
		case <-t.C:
			return roothelper.Report{}, errHelper
		}
	}
}

func (a *account) ask(begun time.Time, done chan struct{}) {
	rep, err := a.helper.State()
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.begun.Before(begun) { // else there is a newer one (put)
		a.rep, a.err, a.begun = rep, helperError(err), begun
	}
	a.asking = nil
	close(done)
}

// put takes the report that came with a change.
func (a *account) put(rep roothelper.Report) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.rep, a.err, a.begun = rep, nil, time.Now()
}

// recent is state for a request of a session.
func (a *account) recent() (roothelper.Report, error) { return a.state(time.Now().Add(-stateAge)) }

// helperError is the helper's refusal for the page. Anything but a refusal means that nothing was checked.
func helperError(err error) error {
	if err == nil {
		return nil
	}
	var e *roothelper.Error
	if !errors.As(err, &e) {
		return errHelper
	}
	r := &refusal{Status: 400, Code: e.Code, Message: e.Message, TriesLeft: e.TriesLeft, WaitS: e.WaitS}
	switch e.Code {
	case roothelper.CodeWrong, roothelper.CodeForbidden:
		r.Status = 403
	case roothelper.CodeWait:
		r.Status = 429
	case roothelper.CodeMissing:
		r.Status = 503
	case roothelper.CodeFailed, roothelper.CodeRequest, roothelper.CodeAction:
		r.Status = 500
	}
	return r
}
