//go:build !windows && !darwin

package main

import "time"

// processCreated: not read on this system, so the trace has no `launch`.
func processCreated() time.Time { return time.Time{} }
