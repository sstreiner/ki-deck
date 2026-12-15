package main

import (
	"bytes"
	"strconv"
	"strings"
	"testing"
)

// A number of milliseconds, or (in a session without a desktop, as CI may run) an error on
// stderr and nothing on stdout: the plugin then sends pushes as if the user were away.
func TestIdlePrintsMilliseconds(t *testing.T) {
	var out, errOut bytes.Buffer
	s := &sys{args: []string{"_idle"}, getenv: func(string) string { return "" }, stdout: &out, stderr: &errOut}
	if code := run(s); code != 0 {
		if out.Len() != 0 || !strings.HasPrefix(errOut.String(), "kd-hook _idle:") {
			t.Fatalf("exit %d with stdout %q and stderr %q", code, out.String(), errOut.String())
		}
		t.Skipf("no input information in this session: %s", errOut.String())
	}
	if _, err := strconv.ParseUint(strings.TrimSpace(out.String()), 10, 32); err != nil {
		t.Fatalf("not a number of milliseconds: %q", out.String())
	}
}

// Opening itself shows a window, so only the arguments are tested here.
func TestOpenChecksItsArguments(t *testing.T) {
	for _, args := range [][]string{{"_open"}, {"_open", ""}, {"_open", "a", "b"}} {
		var out, errOut bytes.Buffer
		s := &sys{args: args, getenv: func(string) string { return "" }, stdout: &out, stderr: &errOut}
		if code := run(s); code != 1 || out.Len() != 0 || !strings.HasPrefix(errOut.String(), "usage:") {
			t.Errorf("%q: exit %d, stdout %q, stderr %q; want 1 and a usage line", args, code, out.String(), errOut.String())
		}
	}
}

func TestDialogChecksItsArguments(t *testing.T) {
	for _, args := range [][]string{{"_dialog"}, {"_dialog", "t", "m"}, {"_dialog", "t", "m", "0"}, {"_dialog", "t", "m", "soon"}} {
		var out, errOut bytes.Buffer
		s := &sys{args: args, getenv: func(string) string { return "" }, stdout: &out, stderr: &errOut}
		if code := run(s); code != 1 || out.Len() != 0 {
			t.Errorf("%q: exit %d, stdout %q; want 1 and nothing", args, code, out.String())
		}
	}
}
