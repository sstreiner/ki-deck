package main

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

// windowsProcs takes one process snapshot, on the first lookup. Windows has no controlling
// terminals, so tty stays empty.
type windowsProcs struct {
	byPid map[int]proc
}

func realProcs() procTable { return &windowsProcs{} }

func (w *windowsProcs) lookup(pid int) (proc, bool) {
	if w.byPid == nil {
		w.byPid = snapshot()
	}
	p, ok := w.byPid[pid]
	return p, ok
}

func snapshot() map[int]proc {
	procs := map[int]proc{}
	h, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return procs
	}
	defer windows.CloseHandle(h)
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = windows.Process32First(h, &e); err == nil; err = windows.Process32Next(h, &e) {
		procs[int(e.ProcessID)] = proc{ppid: int(e.ParentProcessID), exe: windows.UTF16ToString(e.ExeFile[:])}
	}
	return procs
}
