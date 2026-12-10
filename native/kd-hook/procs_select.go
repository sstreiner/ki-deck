//go:build !kdtest

package main

import "runtime"

func systemProcs() procTable { return realProcs() }

func originOS() string { return runtime.GOOS }
