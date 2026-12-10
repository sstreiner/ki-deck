//go:build kdtest

package main

// Test builds only (`go build -tags kdtest`): KD_HOOK_TEST_PROCS names a JSON file that
// replaces the process table, and KD_HOOK_TEST_GOOS picks whose rules tell an IDE session from
// a CLI one, so the end-to-end tests can stage process trees (a kiro-cli agent below its TUI)
// and run every OS's rules on any OS. Release builds never read either.

import (
	"encoding/json"
	"os"
	"runtime"
	"strconv"
)

func originOS() string {
	if goos := os.Getenv("KD_HOOK_TEST_GOOS"); goos != "" {
		return goos
	}
	return runtime.GOOS
}

type fakeProc struct {
	Ppid int    `json:"ppid"`
	Tty  string `json:"tty"`
	Exe  string `json:"exe"`
}

// fakeProcs answers from the fixture; "*" stands for every PID it does not list.
type fakeProcs map[string]fakeProc

func systemProcs() procTable {
	file := os.Getenv("KD_HOOK_TEST_PROCS")
	if file == "" {
		return realProcs()
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return realProcs()
	}
	var procs fakeProcs
	if json.Unmarshal(data, &procs) != nil {
		return realProcs()
	}
	return procs
}

func (f fakeProcs) lookup(pid int) (proc, bool) {
	p, ok := f[strconv.Itoa(pid)]
	if !ok {
		p, ok = f["*"]
	}
	if !ok {
		return proc{}, false
	}
	tty := p.Tty
	if tty == "??" || tty == "?" {
		tty = ""
	}
	return proc{ppid: p.Ppid, tty: tty, exe: p.Exe}, true
}
