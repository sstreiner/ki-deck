package main

import (
	"errors"
	"io"
	"os"
	"time"

	"golang.org/x/sys/windows"
)

var errNotOurs = errors.New("the bridge pipe belongs to another user")

// dial opens the bridge's named pipe. Windows' default pipe ACL lets other users read but not
// write, so they cannot send requests; but another user could create the pipe name before the
// bridge starts. So the server process must run as this user before a gate trusts its answer,
// and it may only identify us, not impersonate us.
func dial(endpoint string, timeout time.Duration) (io.ReadWriteCloser, error) {
	name, err := windows.UTF16PtrFromString(endpoint)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(timeout)
	for {
		h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING,
			windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION, 0)
		if err == nil {
			if err := checkServer(h); err != nil {
				windows.CloseHandle(h)
				return nil, err
			}
			return pipeConn{os.NewFile(uintptr(h), endpoint)}, nil
		}
		// All instances busy: the bridge opens a new one as soon as it accepts.
		if !errors.Is(err, windows.ERROR_PIPE_BUSY) || time.Now().After(deadline) {
			return nil, err
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// checkServer makes sure the process serving the pipe runs as this user.
func checkServer(h windows.Handle) error {
	var pid uint32
	if err := windows.GetNamedPipeServerProcessId(h, &pid); err != nil {
		return err
	}
	ph, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(ph)
	var token windows.Token
	if err := windows.OpenProcessToken(ph, windows.TOKEN_QUERY, &token); err != nil {
		return err
	}
	defer token.Close()
	theirs, err := token.GetTokenUser()
	if err != nil {
		return err
	}
	mine, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	if !windows.EqualSid(theirs.User.Sid, mine.User.Sid) {
		return errNotOurs
	}
	return nil
}

// pipeConn reads a closed pipe as the end of the answer.
type pipeConn struct{ f *os.File }

func (p pipeConn) Read(b []byte) (int, error) {
	n, err := p.f.Read(b)
	if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_PIPE_NOT_CONNECTED) {
		return n, io.EOF
	}
	return n, err
}

func (p pipeConn) Write(b []byte) (int, error) { return p.f.Write(b) }

func (p pipeConn) Close() error { return p.f.Close() }
