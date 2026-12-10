package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestParseResponse(t *testing.T) {
	cases := []struct {
		name, raw string
		status    int
		body      string
	}{
		{"content length", "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nno, x", 403, "no, x"},
		{"chunked", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3;ext\r\n:1}\r\n0\r\n\r\n", 200, `{"a":1}`},
		{"until close", "HTTP/1.0 200 OK\r\nConnection: close\r\n\r\nhello", 200, "hello"},
		{"empty", "HTTP/1.1 204 No Content\r\n\r\n", 204, ""},
	}
	for _, c := range cases {
		status, body, err := parseResponse(strings.NewReader(c.raw))
		if err != nil || status != c.status || string(body) != c.body {
			t.Errorf("%s: got %d %q %v", c.name, status, body, err)
		}
	}
}

func TestParseResponseRejectsGarbage(t *testing.T) {
	for _, raw := range []string{"", "hello\r\n\r\n", "HTTP/1.1 abc\r\n\r\n", "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort"} {
		if status, _, err := parseResponse(strings.NewReader(raw)); err == nil {
			t.Errorf("%q: accepted with %d", raw, status)
		}
	}
}

type recorder struct {
	bytes.Buffer
	answer *strings.Reader
}

func (r *recorder) Read(p []byte) (int, error) { return r.answer.Read(p) }

func TestExchangeWritesOneRequest(t *testing.T) {
	conn := &recorder{answer: strings.NewReader("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")}
	status, _, err := exchange(conn, "/v1/hook", [][2]string{{"X-KD-Mode", "gate"}, {"X-KD-Term", "a\r\nX-Evil: 1"}}, []byte(`{"x":1}`))
	if err != nil || status != 200 {
		t.Fatalf("got %d %v", status, err)
	}
	req := conn.String()
	for _, want := range []string{"POST /v1/hook HTTP/1.0\r\n", "Content-Length: 7\r\n", "X-KD-Mode: gate\r\n", "X-KD-Term: aX-Evil: 1\r\n", "\r\n\r\n{\"x\":1}"} {
		if !strings.Contains(req, want) {
			t.Errorf("request lacks %q:\n%s", want, req)
		}
	}
}

func TestHeaderValueIsBounded(t *testing.T) {
	long := strings.Repeat("é", 400) // 800 bytes
	got := headerValue(long)
	if len(got) > 512 || !strings.HasPrefix(long, got) {
		t.Errorf("cut badly: %d bytes", len(got))
	}
}
