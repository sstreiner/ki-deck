package main

import (
	"path/filepath"
	"testing"
)

func TestEndpointPOSIX(t *testing.T) {
	for _, goos := range []string{"darwin", "linux"} {
		got := endpointFor(filepath.Join("home", "me", ".ki-deck"), goos)
		if want := filepath.Join("home", "me", ".ki-deck", "run", "bridge.sock"); got != want {
			t.Errorf("%s: got %q, want %q", goos, got, want)
		}
	}
}

// The same vectors are in test/endpoint.test.ts, so the hook and the bridge agree.
func TestEndpointWindows(t *testing.T) {
	cases := map[string]string{
		`C:\Users\Me\.ki-deck`:  `\\.\pipe\ki-deck-0ee44731eb5233dc`,
		`c:/Users/Me/.ki-deck/`: `\\.\pipe\ki-deck-0ee44731eb5233dc`,
		`D:\x\..\Data\ki-deck`:  `\\.\pipe\ki-deck-94c38183d0b297fc`,
	}
	for base, want := range cases {
		if got := endpointFor(base, "windows"); got != want {
			t.Errorf("%q: got %q, want %q", base, got, want)
		}
	}
}
