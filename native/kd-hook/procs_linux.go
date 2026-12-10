package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// linuxProcs reads processes from /proc.
type linuxProcs struct{}

func realProcs() procTable { return linuxProcs{} }

func (linuxProcs) lookup(pid int) (proc, bool) {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return proc{}, false
	}
	return parseStat(pid, string(data))
}

// parseStat reads "pid (comm) state ppid pgrp session tty_nr ..."; comm may hold spaces and
// parentheses, so the fields start after the last ")".
func parseStat(pid int, stat string) (proc, bool) {
	open, end := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
	if open < 0 || end < open {
		return proc{}, false
	}
	fields := strings.Fields(stat[end+1:])
	if len(fields) < 5 {
		return proc{}, false
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil {
		return proc{}, false
	}
	ttyNr, _ := strconv.Atoi(fields[4])
	exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid))
	if err != nil {
		exe = stat[open+1 : end]
	}
	return proc{ppid: ppid, tty: linuxTty(ttyNr), exe: exe}, true
}

// linuxTty names a tty_nr device number the way ps does: "pts/3", "tty2".
func linuxTty(nr int) string {
	if nr == 0 {
		return ""
	}
	major := (nr >> 8) & 0xfff
	minor := (nr & 0xff) | ((nr >> 12) & 0xfff00)
	switch {
	case major >= 136 && major <= 143:
		return "pts/" + strconv.Itoa((major-136)*256+minor)
	case major == 4 && minor < 64:
		return "tty" + strconv.Itoa(minor)
	case major == 4:
		return "ttyS" + strconv.Itoa(minor-64)
	default:
		return fmt.Sprintf("%d,%d", major, minor)
	}
}
