package main

// The trace: one line per hook call in logs/kd-hook.log, for `ki-deck debug-report`. It answers
// what the deck alone cannot when a session does not show up: did the agent run the hook, what
// did kd-hook take the session for (agent, surface, the harness process), and did the bridge
// answer. Event names, session IDs and tool names only: never a prompt, a command or a file.
//
// And where a slow hook's time goes, so the report can line it up with the agent's own record
// (Copilot's hook.start and hook.end): kd-hook's time from its first line, then
//
//	launch=   from the process's creation to kd-hook's first line (Windows and macOS)
//	stdin=    reading the event the agent writes
//	procs=    finding the harness in the process list
//	seen=     the marker for `ki-deck doctor`
//	connect=  connecting to the bridge (on Windows with the check of whose pipe it is)
//	answer=   the bridge's answer (for a held call: the decision on the deck)
//
// The line's time is when kd-hook was done, so it started at that minus its time.
//
// Bounded: past traceMax the file moves to kd-hook.log.1 (one generation), so the two never
// hold much more than a megabyte. One append per call; a failed write is ignored, as the hook
// must never fail for its trace.

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	traceMax = 512 << 10
	// The fields the trace reads come first in every agent's payload; tool input comes after.
	traceHead = 8 << 10
)

var traceFields = regexp.MustCompile(`"(hook_event_name|session_id|tool_name)"\s*:\s*"([^"\\]{1,200})"`)

// outcome says what the bridge made of a report: its HTTP status, or why there was none.
func outcome(status int, why string) string {
	if status == 0 {
		if why == "" {
			why = "no answer"
		}
		return why
	}
	return "bridge " + strconv.Itoa(status)
}

// eventFacts reads the event's name, session and tool from the start of its JSON.
func eventFacts(event []byte) (name, session, tool string) {
	if len(event) > traceHead {
		event = event[:traceHead]
	}
	for _, m := range traceFields.FindAllSubmatch(event, -1) {
		v := string(m[2])
		switch string(m[1]) {
		case "hook_event_name":
			if name == "" {
				name = v
			}
		case "session_id":
			if session == "" {
				session = v
			}
		case "tool_name":
			if tool == "" {
				tool = v
			}
		}
	}
	return name, session, tool
}

// trace appends one line: when, the agent and surface, the mode, the event, the session, the
// tool, the harness kd-hook found (its program and PID), the outcome, and kd-hook's own time.
func (s *sys) trace(base, agent string, o origin, mode string, event []byte, result string) {
	name, session, tool := eventFacts(event)
	harness := "?"
	if p, ok := s.procs.lookup(o.harness); ok {
		harness = exeName(p.exe)
	}
	fields := []string{
		time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		agent, o.surface, mode, orDash(name),
		"session=" + orDash(session),
		"tool=" + orDash(tool),
		fmt.Sprintf("harness=%s(%d)", harness, o.harness),
		"->", result,
	}
	if !s.start.IsZero() {
		fields = append(fields, fmt.Sprintf("%dms", time.Since(s.start).Milliseconds()))
		if !s.created.IsZero() {
			fields = append(fields, fmt.Sprintf("launch=%dms", max(0, s.start.Sub(s.created).Milliseconds())))
		}
		for _, st := range s.steps {
			fields = append(fields, fmt.Sprintf("%s=%dms", st.name, st.took.Milliseconds()))
		}
	}
	appendTrace(filepath.Join(base, "logs", "kd-hook.log"), strings.Join(fields, " ")+"\n")
}

// step is one part of a run and how long it took, for the trace.
type step struct {
	name string
	took time.Duration
}

// took notes the time since `since` as one step of this run.
func (s *sys) took(name string, since time.Time) {
	s.note(name, time.Since(since))
}

// note keeps a step's time; only a real run keeps times (tests leave start zero).
func (s *sys) note(name string, d time.Duration) {
	if !s.start.IsZero() {
		s.steps = append(s.steps, step{name, d})
	}
}

func appendTrace(path, line string) {
	if info, err := os.Stat(path); err == nil && info.Size() > traceMax {
		os.Rename(path, path+".1") // may fail while another hook has it open (Windows): next time
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if os.IsNotExist(err) {
		os.MkdirAll(filepath.Dir(path), 0o700) // the installer makes it; a removed one comes back
		f, err = os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	}
	if err != nil {
		return
	}
	defer f.Close()
	f.WriteString(line)
}

func orDash(v string) string {
	if v == "" {
		return "-"
	}
	return v
}
