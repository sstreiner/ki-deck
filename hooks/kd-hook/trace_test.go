package main

import (
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

func traceOf(t *testing.T, base string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(base, "logs", "kd-hook.log"))
	if err != nil {
		t.Fatalf("no trace: %v", err)
	}
	return string(data)
}

func TestTraceRecordsWhatTheBridgeAnswered(t *testing.T) {
	base := home(t, "")
	runHook(t, base, &bridgeStub{status: 200}, "observe")
	line := traceOf(t, base)
	for _, want := range []string{" kiro cli observe PreToolUse session=s1 tool=- harness=kiro-cli(4242) -> bridge 200\n"} {
		if !strings.Contains(line, want) {
			t.Errorf("trace %q lacks %q", line, want)
		}
	}
}

func TestTraceSaysWhyTheBridgeWasNotReached(t *testing.T) {
	base := home(t, "")
	runHook(t, base, &bridgeStub{status: 0}, "observe")
	if line := traceOf(t, base); !strings.Contains(line, "-> not reachable: connection refused") {
		t.Errorf("trace %q", line)
	}
}

// timedHook runs kd-hook as main does, with its start and its process's creation time set.
func timedHook(t *testing.T, base string, stub *bridgeStub, launch time.Duration, args ...string) {
	t.Helper()
	start := time.Now()
	s := &sys{
		args:    args,
		getenv:  env(map[string]string{"KI_DECK_HOME": base}),
		home:    t.TempDir(),
		goos:    "darwin",
		stdin:   strings.NewReader(`{"hook_event_name":"UserPromptSubmit","session_id":"s1"}`),
		stdout:  io.Discard,
		stderr:  io.Discard,
		ppid:    4242,
		procs:   table{4242: {ppid: 1, tty: "ttys003", exe: "/usr/local/bin/kiro-cli"}},
		dial:    stub.dial,
		start:   start,
		created: start.Add(-launch),
	}
	run(s)
}

func TestTraceSaysWhereTheTimeWent(t *testing.T) {
	base := home(t, "")
	timedHook(t, base, &bridgeStub{status: 204, delay: 30 * time.Millisecond}, 40*time.Millisecond, "observe")
	line := traceOf(t, base)
	m := regexp.MustCompile(`-> bridge 204 (\d+)ms launch=40ms stdin=\d+ms procs=\d+ms seen=\d+ms connect=\d+ms answer=(\d+)ms\n$`).FindStringSubmatch(line)
	if m == nil {
		t.Fatalf("trace %q", line)
	}
	total, _ := strconv.Atoi(m[1])
	answer, _ := strconv.Atoi(m[2])
	if answer < 30 || total < answer {
		t.Errorf("total %d ms, answer %d ms: the bridge's 30 ms belong to the answer", total, answer)
	}
}

func TestTraceTimesAConnectionThatFailed(t *testing.T) {
	base := home(t, "")
	timedHook(t, base, &bridgeStub{status: 0}, 0, "observe")
	if line := traceOf(t, base); !regexp.MustCompile(`-> not reachable: connection refused \d+ms launch=0ms stdin=\d+ms procs=\d+ms seen=\d+ms connect=\d+ms\n$`).MatchString(line) {
		t.Errorf("trace %q", line)
	}
}

func TestTraceTimesTheCombinedHook(t *testing.T) {
	base := home(t, "")
	timedHook(t, base, &bridgeStub{status: 204}, 5*time.Millisecond, "pretool", "--agent", "copilot")
	if line := traceOf(t, base); !regexp.MustCompile(` pretool UserPromptSubmit .* -> bridge 204 \d+ms launch=5ms stdin=\d+ms procs=\d+ms seen=\d+ms connect=\d+ms answer=\d+ms\n$`).MatchString(line) {
		t.Errorf("trace %q", line)
	}
}

func TestTraceReadsOnlyTheEventsHead(t *testing.T) {
	event := `{"session_id":"abc","hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"echo \"tool_name\": \"secret\""}}`
	name, session, tool := eventFacts([]byte(event))
	if name != "PostToolUse" || session != "abc" || tool != "Bash" {
		t.Errorf("got %q %q %q", name, session, tool)
	}
	if name, session, tool := eventFacts([]byte("not json")); name != "" || session != "" || tool != "" {
		t.Errorf("got %q %q %q from no JSON", name, session, tool)
	}
}

func TestTraceKeepsOneOlderFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "logs", "kd-hook.log")
	appendTrace(path, "first\n") // makes the folder
	os.WriteFile(path, []byte(strings.Repeat("x", traceMax+1)), 0o600)
	appendTrace(path, "next\n")
	if data, _ := os.ReadFile(path); string(data) != "next\n" {
		t.Errorf("current file %d bytes, want only the new line", len(data))
	}
	if info, err := os.Stat(path + ".1"); err != nil || info.Size() != traceMax+1 {
		t.Errorf("older file: %v", err)
	}
}
