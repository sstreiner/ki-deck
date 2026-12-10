//go:build !windows

package main

import "os"

// readShared reads a small state file; POSIX renames replace it even while it is open.
func readShared(path string) ([]byte, error) { return os.ReadFile(path) }
