package main

import (
	"io"
	"os"

	"golang.org/x/sys/windows"
)

// readShared reads a small state file, letting the bridge or the CLI replace it meanwhile:
// Go's os.Open shares no delete access, and Windows refuses a rename over a file opened that way.
func readShared(path string) ([]byte, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(h), path)
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, 1<<16))
}
