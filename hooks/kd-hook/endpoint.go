package main

import (
	"crypto/sha256"
	"encoding/hex"
	"path/filepath"
	"strings"
)

// endpointFor is the bridge's address for the ki-deck folder `base`. It must match
// src/bridge/endpoint.ts exactly (test/endpoint.test.ts checks both):
//
//	POSIX:   <base>/run/bridge.sock, a Unix domain socket (0600 in a 0700 folder)
//	Windows: \\.\pipe\ki-deck-<first 16 hex of sha256(lowercase absolute base)>, a named pipe
//
// The pipe name is derived from the folder, so it is per user (the folder is in the profile),
// tests with their own KI_DECK_HOME get their own pipe, and no file has to be read to find it.
func endpointFor(base, goos string) string {
	if goos != "windows" {
		return filepath.Join(base, "run", "bridge.sock")
	}
	return `\\.\pipe\ki-deck-` + pipeKey(windowsAbs(base))
}

func pipeKey(absBase string) string {
	sum := sha256.Sum256([]byte(strings.ToLower(absBase)))
	return hex.EncodeToString(sum[:])[:16]
}

// windowsAbs normalizes like Node's path.win32.resolve for an absolute path: backslashes,
// no "." or ".." segments and no trailing separator (except for a drive root).
func windowsAbs(p string) string {
	if abs, err := filepath.Abs(p); err == nil && filepath.Separator == '\\' {
		return abs
	}
	// Built for another OS (tests): normalize by hand.
	p = strings.ReplaceAll(p, "/", `\`)
	var parts []string
	prefix := ""
	if len(p) >= 2 && p[1] == ':' {
		prefix, p = p[:2], p[2:]
	}
	for _, seg := range strings.Split(p, `\`) {
		switch seg {
		case "", ".":
		case "..":
			if len(parts) > 0 {
				parts = parts[:len(parts)-1]
			}
		default:
			parts = append(parts, seg)
		}
	}
	return prefix + `\` + strings.Join(parts, `\`)
}
