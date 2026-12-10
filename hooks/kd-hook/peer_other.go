//go:build !windows && !darwin && !linux

package main

import (
	"net"
	"os"
)

// Other systems: the socket's file permissions are the only check.
func peerUID(*net.UnixConn) (int, error) { return os.Getuid(), nil }
