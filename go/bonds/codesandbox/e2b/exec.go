package e2b

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

const maxExecOutput = 4 << 20
const maxExecFrame = 1 << 20
const connectJSON = "application/connect+json"

type process struct {
	Command     string            `json:"cmd"`
	Arguments   []string          `json:"args"`
	Directory   string            `json:"cwd,omitempty"`
	Environment map[string]string `json:"envs,omitempty"`
}

type startProcess struct {
	Process process `json:"process"`
	Stdin   bool    `json:"stdin"`
}

type processEvent struct {
	Event struct {
		Start *struct{ PID uint32 }
		Data  *struct{ Stdout, Stderr []byte }
		End   *struct {
			ExitCode int
			Error    string
		}
		Keepalive *struct{}
	}
}

func frameJSON(value any) ([]byte, error) {
	data, err := json.Marshal(value)
	if err != nil || len(data) > maxExecFrame {
		return nil, codesandbox.ErrInput
	}
	var head [5]byte
	binary.BigEndian.PutUint32(head[1:], uint32(len(data)))
	return append(head[:], data...), nil
}

func readFrame(input io.Reader) (byte, []byte, error) {
	var head [5]byte
	if _, err := io.ReadFull(input, head[:]); err != nil {
		return 0, nil, codesandbox.ErrOutput
	}
	length := binary.BigEndian.Uint32(head[1:])
	if length > maxExecFrame || head[0] != 0 && head[0] != 2 {
		return 0, nil, codesandbox.ErrOutput
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(input, payload); err != nil {
		return 0, nil, codesandbox.ErrOutput
	}
	return head[0], payload, nil
}

func (h *handle) Exec(ctx context.Context, command string, options codesandbox.ExecOptions) (result codesandbox.ExecResult, err error) {
	if strings.TrimSpace(command) == "" || len(command) > 65_536 || strings.ContainsRune(command, 0) ||
		(options.Directory != "" && !validPath(options.Directory)) || !validEnvironment(options.Environment) {
		return result, codesandbox.ErrInput
	}
	timeout := options.Timeout
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	if timeout < time.Millisecond || timeout > time.Hour {
		return result, codesandbox.ErrInput
	}
	payload, err := frameJSON(startProcess{Process: process{
		Command: "/bin/bash", Arguments: []string{"-l", "-c", command}, Directory: options.Directory, Environment: options.Environment,
	}})
	if err != nil {
		return result, err
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	transport, header, err := h.connectGuest(timeout, connectJSON)
	if err != nil {
		return result, err
	}
	header.Set("Connect-Protocol-Version", "1")
	header.Set("Connect-Timeout-Ms", strconv.FormatInt(timeout.Milliseconds(), 10))
	header.Set("Accept", connectJSON)
	stream, err := transport.Open(ctx, httpclient.Request{
		Method: http.MethodPost, URL: "/process.Process/Start", Body: payload, Header: header,
	})
	if err != nil {
		return result, failure(err)
	}
	defer stream.Body.Close()
	var pid uint32
	var ended bool
	defer func() {
		if pid != 0 && !ended {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			err = errors.Join(err, h.killProcess(cleanup, pid))
		}
	}()
	var stdout, stderr bytes.Buffer
	for {
		flag, data, err := readFrame(stream.Body)
		if err != nil {
			if ctx.Err() != nil {
				return result, ctx.Err()
			}
			return result, err
		}
		if flag == 2 {
			var end struct{ Error json.RawMessage }
			if json.Unmarshal(data, &end) != nil || end.Error != nil && string(end.Error) != "null" || !ended {
				return result, codesandbox.ErrOutput
			}
			result.Stdout = strings.ToValidUTF8(stdout.String(), "\uFFFD")
			result.Stderr = strings.ToValidUTF8(stderr.String(), "\uFFFD")
			return result, nil
		}
		var event processEvent
		if json.Unmarshal(data, &event) != nil || ended {
			return result, codesandbox.ErrOutput
		}
		switch {
		case event.Event.Start != nil && pid == 0 && event.Event.Start.PID != 0:
			pid = event.Event.Start.PID
		case event.Event.Data != nil && pid != 0:
			chunk := event.Event.Data
			if stdout.Len()+stderr.Len()+len(chunk.Stdout)+len(chunk.Stderr) > maxExecOutput {
				return result, codesandbox.ErrOutput
			}
			stdout.Write(chunk.Stdout)
			stderr.Write(chunk.Stderr)
		case event.Event.End != nil && pid != 0:
			ended = true
			if event.Event.End.ExitCode < 0 || event.Event.End.ExitCode == 0 && event.Event.End.Error != "" {
				return result, codesandbox.ErrOutput
			}
			result.ExitCode = event.Event.End.ExitCode
		case event.Event.Keepalive != nil && pid != 0:
		default:
			return result, codesandbox.ErrOutput
		}
	}
}

func (h *handle) killProcess(ctx context.Context, pid uint32) error {
	transport, header, err := h.connectGuest(5*time.Second, "application/json")
	if err != nil {
		return err
	}
	header.Set("Connect-Protocol-Version", "1")
	_, err = transport.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: "/process.Process/SendSignal", Header: header,
		Body: map[string]any{"process": map[string]uint32{"pid": pid}, "signal": 9}})
	if err = failure(err); errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	return err
}
