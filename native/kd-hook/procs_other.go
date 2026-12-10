//go:build !darwin && !linux && !windows

package main

// Other systems: no process lookups; the harness is the hook's parent.
type noProcs struct{}

func realProcs() procTable { return noProcs{} }

func (noProcs) lookup(int) (proc, bool) { return proc{}, false }
