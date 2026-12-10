package main

import (
	"bytes"
	"os"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

// darwinProcs reads processes with sysctl, the way ps does, without starting ps.
type darwinProcs struct{}

func realProcs() procTable { return darwinProcs{} }

func (darwinProcs) lookup(pid int) (proc, bool) {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || k == nil || int(k.Proc.P_pid) != pid {
		return proc{}, false
	}
	p := proc{ppid: int(k.Eproc.Ppid), exe: execPath(pid)}
	if p.exe == "" {
		p.exe = unix.ByteSliceToString(k.Proc.P_comm[:])
	}
	if k.Eproc.Tdev != -1 { // NODEV: no controlling terminal ("??" in ps)
		p.tty = ttyName(k.Eproc.Tdev)
	}
	return p, true
}

// execPath is the executable a process runs (what `ps -o comm=` shows): kern.procargs2 starts
// with argc, then the path. Only readable for this user's processes, which is all we need.
func execPath(pid int) string {
	buf, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil || len(buf) < 5 {
		return ""
	}
	path := buf[4:] // after argc
	if i := bytes.IndexByte(path, 0); i >= 0 {
		path = path[:i]
	}
	return string(path)
}

// ttyName finds the /dev entry of a terminal device, like devname(3): "ttys002".
func ttyName(dev int32) string {
	entries, err := os.ReadDir("/dev")
	if err != nil {
		return ""
	}
	// Terminal windows use ttys*; the legacy tty?? devices come after.
	for _, pass := range []func(string) bool{
		func(n string) bool { return strings.HasPrefix(n, "ttys") },
		func(n string) bool { return strings.HasPrefix(n, "tty") && !strings.HasPrefix(n, "ttys") },
	} {
		for _, e := range entries {
			if !pass(e.Name()) {
				continue
			}
			var st syscall.Stat_t
			if syscall.Stat("/dev/"+e.Name(), &st) == nil && st.Rdev == dev {
				return e.Name()
			}
		}
	}
	return ""
}
