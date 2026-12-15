package main

// Desktop helpers for the plugin on Windows, where the alternative is PowerShell: slow to start
// (0.4 to 1.5 s), and under Constrained Language Mode, which managed PCs often enforce, Add-Type
// and COM objects are blocked. All helpers are plain Win32 calls.

import (
	"fmt"
	"runtime"
	"strconv"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	procGetLastInputInfo = windows.NewLazySystemDLL("user32.dll").NewProc("GetLastInputInfo")
	procGetTickCount     = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetTickCount")
)

// idleMillis is the time since the last keyboard or mouse input of this session.
func idleMillis() (uint32, error) {
	var info struct {
		size uint32
		time uint32 // tick count of the last input
	}
	info.size = uint32(unsafe.Sizeof(info))
	if ok, _, err := procGetLastInputInfo.Call(uintptr(unsafe.Pointer(&info))); ok == 0 {
		return 0, err
	}
	now, _, _ := procGetTickCount.Call()
	return uint32(now) - info.time, nil // both wrap after 49.7 days, so the difference holds
}

// dialogAnswer shows a Yes/No question and returns "yes", "no", or "later" after `wait`. No is
// the default button, so a stray Return cannot say yes; the box stays above other windows.
func dialogAnswer(title, text string, wait time.Duration) (string, error) {
	t, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return "", err
	}
	m, err := windows.UTF16PtrFromString(text)
	if err != nil {
		return "", err
	}
	type result struct {
		button int32
		err    error
	}
	answered := make(chan result, 1)
	go func() {
		runtime.LockOSThread() // the box's window belongs to this thread
		button, err := windows.MessageBox(0, m, t, windows.MB_YESNO|windows.MB_ICONQUESTION|windows.MB_DEFBUTTON2|windows.MB_SYSTEMMODAL|windows.MB_SETFOREGROUND)
		answered <- result{button, err}
	}()
	select {
	case r := <-answered:
		switch r.button {
		case 6: // IDYES
			return "yes", nil
		case 7: // IDNO
			return "no", nil
		case 0:
			return "", r.err
		default:
			return "later", nil
		}
	case <-time.After(wait):
		return "later", nil // the box goes away when this process ends
	}
}

// openTarget opens a file in its default app, or a link (vscode://…) in the app registered for
// it, as a double click or Start-Process would: ShellExecuteW, after COM is started on this
// thread as Microsoft asks for (file handlers may be COM objects).
func openTarget(target string) error {
	t, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	verb, _ := windows.UTF16PtrFromString("open")
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED|windows.COINIT_DISABLE_OLE1DDE); err == nil {
		defer windows.CoUninitialize()
	}
	return windows.ShellExecute(0, verb, t, nil, nil, windows.SW_SHOWNORMAL)
}

// helper runs `kd-hook _idle`, `kd-hook _dialog <title> <text> <seconds>` or `kd-hook _open <target>`.
func helper(s *sys, mode string) int {
	switch mode {
	case "_open":
		if len(s.args) != 2 || s.args[1] == "" {
			fmt.Fprintln(s.stderr, "usage: kd-hook _open <file or link>")
			return 1
		}
		if err := openTarget(s.args[1]); err != nil {
			fmt.Fprintln(s.stderr, "kd-hook _open:", err)
			return 1
		}
		return 0
	case "_idle":
		ms, err := idleMillis()
		if err != nil {
			fmt.Fprintln(s.stderr, "kd-hook _idle:", err)
			return 1
		}
		fmt.Fprintln(s.stdout, ms)
		return 0
	case "_dialog":
		if len(s.args) != 4 {
			fmt.Fprintln(s.stderr, "usage: kd-hook _dialog <title> <text> <seconds>")
			return 1
		}
		seconds, err := strconv.Atoi(s.args[3])
		if err != nil || seconds < 1 {
			fmt.Fprintln(s.stderr, "kd-hook _dialog: seconds must be a positive number")
			return 1
		}
		answer, err := dialogAnswer(s.args[1], s.args[2], time.Duration(seconds)*time.Second)
		if err != nil {
			fmt.Fprintln(s.stderr, "kd-hook _dialog:", err)
			return 1
		}
		fmt.Fprintln(s.stdout, answer)
		return 0
	}
	return 1
}
