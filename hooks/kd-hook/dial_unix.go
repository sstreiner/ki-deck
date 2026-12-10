//go:build !windows

package main

import (
	"errors"
	"io"
	"net"
	"os"
	"time"
)

var errNotOurs = errors.New("the bridge socket belongs to another user")

// dial connects to the bridge's Unix socket. The socket is 0600 in a 0700 folder, so only
// this user can reach it; the peer check also makes sure the answer comes from this user's
// bridge before a gate trusts it.
func dial(endpoint string, timeout time.Duration) (io.ReadWriteCloser, error) {
	c, err := net.DialTimeout("unix", endpoint, timeout)
	if err != nil {
		return nil, err
	}
	uc, ok := c.(*net.UnixConn)
	if !ok {
		c.Close()
		return nil, errNotOurs
	}
	uid, err := peerUID(uc)
	if err != nil || uid != os.Getuid() {
		c.Close()
		return nil, errNotOurs
	}
	c.SetDeadline(time.Now().Add(timeout))
	return c, nil
}
