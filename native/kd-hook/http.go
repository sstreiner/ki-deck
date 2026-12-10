package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Largest answer read from the bridge: a deny reason or an "ask" document.
const maxAnswer = 1 << 20

// exchange sends one HTTP/1.0 POST and reads the answer until the bridge closes the
// connection. HTTP/1.0 keeps both sides simple: Node answers without chunked encoding and
// closes the connection after the response, and no HTTP library (with TLS) is linked in.
func exchange(conn io.ReadWriter, path string, headers [][2]string, body []byte) (int, []byte, error) {
	var req bytes.Buffer
	fmt.Fprintf(&req, "POST %s HTTP/1.0\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: %d\r\n", path, len(body))
	for _, h := range headers {
		req.WriteString(h[0])
		req.WriteString(": ")
		req.WriteString(headerValue(h[1]))
		req.WriteString("\r\n")
	}
	req.WriteString("\r\n")
	req.Write(body)
	if _, err := conn.Write(req.Bytes()); err != nil {
		return 0, nil, err
	}
	return parseResponse(io.LimitReader(conn, maxAnswer))
}

// parseResponse reads a status line, headers and the body. It accepts a Content-Length body, a
// chunked one, or one that ends when the connection closes.
func parseResponse(r io.Reader) (int, []byte, error) {
	br := bufio.NewReader(r)
	line, err := br.ReadString('\n')
	if err != nil {
		return 0, nil, err
	}
	fields := strings.Fields(line)
	if len(fields) < 2 || !strings.HasPrefix(fields[0], "HTTP/") {
		return 0, nil, errors.New("not an HTTP response")
	}
	status, err := strconv.Atoi(fields[1])
	if err != nil || status < 100 || status > 999 {
		return 0, nil, errors.New("bad status")
	}
	length := -1
	chunked := false
	for {
		h, err := br.ReadString('\n')
		if err != nil {
			return 0, nil, err
		}
		h = strings.TrimRight(h, "\r\n")
		if h == "" {
			break
		}
		name, value, ok := strings.Cut(h, ":")
		if !ok {
			continue
		}
		value = strings.TrimSpace(value)
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "content-length":
			if n, err := strconv.Atoi(value); err == nil && n >= 0 {
				length = n
			}
		case "transfer-encoding":
			chunked = strings.EqualFold(value, "chunked")
		}
	}
	var body []byte
	switch {
	case chunked:
		body, err = readChunked(br)
	case length >= 0:
		body = make([]byte, length)
		_, err = io.ReadFull(br, body)
	default:
		body, err = io.ReadAll(br)
	}
	if err != nil {
		return 0, nil, err
	}
	return status, body, nil
}

func readChunked(br *bufio.Reader) ([]byte, error) {
	var body []byte
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return nil, err
		}
		size, _, _ := strings.Cut(strings.TrimSpace(line), ";")
		n, err := strconv.ParseInt(size, 16, 32)
		if err != nil || n < 0 {
			return nil, errors.New("bad chunk size")
		}
		if n == 0 {
			return body, nil
		}
		if len(body)+int(n) > maxAnswer {
			return nil, errors.New("answer too large")
		}
		chunk := make([]byte, n+2) // the chunk and its CRLF
		if _, err := io.ReadFull(br, chunk); err != nil {
			return nil, err
		}
		body = append(body, chunk[:n]...)
	}
}

// headerValue keeps a header on one line: environment values are not trusted to be clean.
func headerValue(v string) string {
	v = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, v)
	if len(v) > 512 {
		v = v[:512]
		for len(v) > 0 && !utf8.ValidString(v) {
			v = v[:len(v)-1] // not in the middle of a character
		}
	}
	return strings.TrimSpace(v)
}
