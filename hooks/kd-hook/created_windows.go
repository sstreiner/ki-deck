package main

import (
	"time"

	"golang.org/x/sys/windows"
)

// processCreated is when Windows created this process. The trace's `launch` runs from here to
// kd-hook's first line: loading the program, and whatever checks a new process before it runs.
// Both clocks advance in ticks (1 to 16 ms), so it is only that exact.
func processCreated() time.Time {
	var created, exited, kernel, user windows.Filetime
	if windows.GetProcessTimes(windows.CurrentProcess(), &created, &exited, &kernel, &user) != nil {
		return time.Time{}
	}
	return time.Unix(0, created.Nanoseconds())
}
