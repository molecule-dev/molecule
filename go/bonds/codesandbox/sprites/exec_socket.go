package sprites

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/gorilla/websocket"
	fly "github.com/superfly/sprites-go"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

const (
	maxExecStreamBytes = 2 << 20
	execSocketWrite    = 10 * time.Second
	execSocketPing     = 15 * time.Second
	execSocketIdle     = 45 * time.Second
)

func (s *sandbox) runSocket(ctx context.Context, binary string, args []string, directory, input string) (codesandbox.ExecResult, error) {
	endpoint := s.provider.endpoint
	endpoint.Scheme = "ws"
	if s.provider.endpoint.Scheme == "https" {
		endpoint.Scheme = "wss"
	}
	endpoint.Path = s.path() + "/exec"
	query := url.Values{"path": {binary}, "cmd": append([]string{binary}, args...), "stdin": {strconv.FormatBool(input != "")}}
	if directory != "" {
		query.Set("dir", directory)
	}
	endpoint.RawQuery = query.Encode()
	header := http.Header{"Authorization": {"Bearer " + s.provider.config.Token}}
	connection, response, err := s.provider.exec.DialContext(ctx, endpoint.String(), header)
	if err != nil {
		if response != nil && response.Body != nil {
			_ = response.Body.Close()
		}
		return codesandbox.ExecResult{}, codesandbox.ErrUpstream
	}
	defer connection.Close()
	stopCancel := context.AfterFunc(ctx, func() { _ = connection.Close() })
	defer stopCancel()
	connection.SetReadLimit(maxExecStreamBytes + 1)
	resetReadDeadline := func(string) error { return connection.SetReadDeadline(time.Now().Add(execSocketIdle)) }
	connection.SetPongHandler(resetReadDeadline)
	_ = resetReadDeadline("")
	stopPing := make(chan struct{})
	defer close(stopPing)
	go keepExecConnectionAlive(connection, stopPing)

	// Send stdin with one writer. Gorilla allows concurrent control frames,
	// but the write deadline for data frames must belong to that writer.
	if err := sendExecInput(connection, input); err != nil && input != "" {
		return codesandbox.ExecResult{}, codesandbox.ErrUpstream
	}
	result, err := readExecResult(connection)
	if err == nil {
		_ = connection.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
	}
	return result, err
}

func sendExecInput(connection *websocket.Conn, input string) error {
	for len(input) > 0 {
		limit := min(len(input), 32<<10)
		_ = connection.SetWriteDeadline(time.Now().Add(execSocketWrite))
		frame := append([]byte{byte(fly.StreamStdin)}, input[:limit]...)
		if err := connection.WriteMessage(websocket.BinaryMessage, frame); err != nil {
			return err
		}
		input = input[limit:]
	}
	_ = connection.SetWriteDeadline(time.Now().Add(execSocketWrite))
	return connection.WriteMessage(websocket.BinaryMessage, []byte{byte(fly.StreamStdinEOF)})
}

func keepExecConnectionAlive(connection *websocket.Conn, done <-chan struct{}) {
	ticker := time.NewTicker(execSocketPing)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			if err := connection.WriteControl(websocket.PingMessage, nil, time.Now().Add(execSocketWrite)); err != nil {
				_ = connection.Close()
				return
			}
		}
	}
}

func readExecResult(connection *websocket.Conn) (codesandbox.ExecResult, error) {
	var stdout, stderr []byte
	for {
		kind, frame, err := connection.ReadMessage()
		if errors.Is(err, websocket.ErrReadLimit) {
			return codesandbox.ExecResult{}, codesandbox.ErrOutput
		}
		if err != nil {
			return codesandbox.ExecResult{}, codesandbox.ErrUpstream
		}
		_ = connection.SetReadDeadline(time.Now().Add(execSocketIdle))
		if kind == websocket.TextMessage {
			var control struct {
				Type     string `json:"type"`
				ExitCode *int   `json:"exit_code"`
			}
			if json.Unmarshal(frame, &control) == nil {
				switch control.Type {
				case "exit":
					if control.ExitCode == nil {
						return codesandbox.ExecResult{}, codesandbox.ErrOutput
					}
					return codesandbox.ExecResult{Stdout: string(stdout), Stderr: string(stderr), ExitCode: *control.ExitCode}, nil
				case "error":
					return codesandbox.ExecResult{}, codesandbox.ErrUpstream
				}
			}
			continue
		}
		if kind != websocket.BinaryMessage || len(frame) == 0 {
			continue
		}
		switch fly.StreamID(frame[0]) {
		case fly.StreamStdout:
			stdout = append(stdout, frame[1:]...)
		case fly.StreamStderr:
			stderr = append(stderr, frame[1:]...)
		case fly.StreamExit:
			if len(frame) != 2 {
				return codesandbox.ExecResult{}, codesandbox.ErrOutput
			}
			return codesandbox.ExecResult{Stdout: string(stdout), Stderr: string(stderr), ExitCode: int(frame[1])}, nil
		}
		if len(stdout) > maxExecStreamBytes || len(stderr) > maxExecStreamBytes {
			return codesandbox.ExecResult{}, codesandbox.ErrOutput
		}
	}
}
