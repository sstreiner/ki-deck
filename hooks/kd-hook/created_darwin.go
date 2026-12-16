package main

import (
	"os"
	"time"

	"golang.org/x/sys/unix"
)

// processCreated is when this process was forked (kern.proc.pid's p_starttime), so the trace's
// `launch` on the Mac compares with the one on Windows (created_windows.go).
func processCreated() time.Time {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", os.Getpid())
	if err != nil || k == nil {
		return time.Time{}
	}
	return time.Unix(k.Proc.P_starttime.Sec, int64(k.Proc.P_starttime.Usec)*1000)
}
