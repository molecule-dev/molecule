// Package sse reads bounded server-sent event streams.
package sse

import (
	"bufio"
	"errors"
	"io"
	"strings"
)

// Entry represents an event or a comment heartbeat.
type Entry struct {
	Name, Data string
	Heartbeat  bool
}

// Read reads events in order. A handler can stop on the provider's final event.
func Read(source io.Reader, handle func(Entry) (bool, error)) error {
	bounded := &io.LimitedReader{R: source, N: 32 << 20}
	scan := bufio.NewScanner(bounded)
	scan.Buffer(make([]byte, 0, 4096), 1<<20)
	var data []string
	var name string
	size := 0
	dispatch := func() (bool, error) {
		if len(data) == 0 && name == "" {
			return false, nil
		}
		stop, err := handle(Entry{Name: name, Data: strings.Join(data, "\n")})
		data = nil
		name = ""
		size = 0
		return stop, err
	}
	for scan.Scan() {
		line := scan.Text()
		if line == "" {
			if stop, err := dispatch(); stop || err != nil {
				return err
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			if stop, err := handle(Entry{Heartbeat: true}); stop || err != nil {
				return err
			}
			continue
		}
		field, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		value = strings.TrimPrefix(value, " ")
		switch field {
		case "event":
			name = value
		case "data":
			size += len(value)
			if size > 1<<20 {
				return errors.New("ai: SSE frame exceeded size limit")
			}
			data = append(data, value)
		}
	}
	if err := scan.Err(); err != nil {
		return err
	}
	if bounded.N == 0 {
		return errors.New("ai: SSE stream exceeded size limit")
	}
	_, err := dispatch()
	return err
}
