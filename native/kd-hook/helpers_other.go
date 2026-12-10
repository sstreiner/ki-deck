//go:build !windows

package main

import "fmt"

// helper: the desktop helpers exist for Windows only (helpers_windows.go). macOS has ioreg and
// osascript for the same jobs.
func helper(s *sys, mode string) int {
	fmt.Fprintf(s.stderr, "kd-hook %s: only on Windows\n", mode)
	return 1
}
