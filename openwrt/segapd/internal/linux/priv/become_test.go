//go:build linux

package priv

import (
	"slices"
	"testing"
)

func TestRootsSecretsStayRoots(t *testing.T) {
	got := environ([]string{"PATH=/usr/bin", "TOKEN=secret", "LC_ALL=C.UTF-8", "SERVICE_RESULT=success", "SSH_AUTH_SOCK=/tmp/x", "LD_PRELOAD=/tmp/x.so"})
	if want := []string{"PATH=/usr/bin", "LC_ALL=C.UTF-8", "SERVICE_RESULT=success"}; !slices.Equal(got, want) {
		t.Errorf("%q", got)
	}
}
