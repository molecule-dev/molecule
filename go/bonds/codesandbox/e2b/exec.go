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
	Process process   `json:"process"`
	Stdin   bool      `json:"stdin"`
	PTY     *terminal `json:"pty,omitempty"`
}

type terminal struct {
	Size codesandbox.TerminalSize `json:"size"`
}

type processData struct{ Stdout, Stderr, PTY []byte }

type processEvent struct {
	Event struct {
		Start *struct{ PID uint32 }
		Data  *processData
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
	timeout := options.Timeout
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	input, err := processRequest(command, options, timeout)
	if err != nil {
		return result, err
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	stream, pid, err := h.start(ctx, input, timeout)
	if err != nil {
		return result, err
	}
	defer stream.Close()
	var stdout, stderr bytes.Buffer
	var ended bool
	result.ExitCode, ended, err = processEvents(ctx, stream, func(data *processData) error {
		if len(data.PTY) != 0 || stdout.Len()+stderr.Len()+len(data.Stdout)+len(data.Stderr) > maxExecOutput {
			return codesandbox.ErrOutput
		}
		stdout.Write(data.Stdout)
		stderr.Write(data.Stderr)
		return nil
	})
	if !ended {
		err = errors.Join(err, h.discardProcess(ctx, pid))
	}
	if err != nil {
		return result, err
	}
	result.Stdout = strings.ToValidUTF8(stdout.String(), "\uFFFD")
	result.Stderr = strings.ToValidUTF8(stderr.String(), "\uFFFD")
	return result, nil
}

func processRequest(command string, options codesandbox.ExecOptions, timeout time.Duration) (startProcess, error) {
	if strings.TrimSpace(command) == "" || len(command) > 65_536 || strings.ContainsRune(command, 0) ||
		(options.Directory != "" && !validPath(options.Directory)) || !validEnvironment(options.Environment) || timeout < time.Millisecond || timeout > time.Hour {
		return startProcess{}, codesandbox.ErrInput
	}
	return startProcess{Process: process{
		Command: "/bin/bash", Arguments: []string{"-l", "-c", command}, Directory: options.Directory, Environment: options.Environment,
	}}, nil
}

func (h *handle) start(ctx context.Context, input startProcess, timeout time.Duration) (io.ReadCloser, uint32, error) {
	payload, err := frameJSON(input)
	if err != nil {
		return nil, 0, err
	}
	transport, header, err := h.connectGuest(ctx, timeout, connectJSON)
	if err != nil {
		return nil, 0, err
	}
	header.Set("Connect-Protocol-Version", "1")
	header.Set("Connect-Timeout-Ms", strconv.FormatInt(timeout.Milliseconds(), 10))
	header.Set("Accept", connectJSON)
	stream, err := transport.Open(ctx, httpclient.Request{
		Method: http.MethodPost, URL: "/process.Process/Start", Body: payload, Header: header,
	})
	if err != nil {
		return nil, 0, failure(err)
	}
	flag, data, err := readFrame(stream.Body)
	var event processEvent
	if err != nil || flag != 0 || json.Unmarshal(data, &event) != nil || event.Event.Start == nil || event.Event.Start.PID == 0 {
		_ = stream.Body.Close()
		if ctx.Err() != nil {
			return nil, 0, ctx.Err()
		}
		return nil, 0, codesandbox.ErrOutput
	}
	return stream.Body, event.Event.Start.PID, nil
}

func processEvents(ctx context.Context, stream io.Reader, receive func(*processData) error) (exitCode int, ended bool, err error) {
	for {
		flag, data, err := readFrame(stream)
		if err != nil {
			if ctx.Err() != nil {
				return exitCode, ended, ctx.Err()
			}
			return exitCode, ended, err
		}
		if flag == 2 {
			var end struct{ Error json.RawMessage }
			if json.Unmarshal(data, &end) != nil || end.Error != nil && string(end.Error) != "null" || !ended {
				return exitCode, ended, codesandbox.ErrOutput
			}
			return exitCode, true, nil
		}
		var event processEvent
		if json.Unmarshal(data, &event) != nil || ended {
			return exitCode, ended, codesandbox.ErrOutput
		}
		switch {
		case event.Event.Data != nil:
			if err := receive(event.Event.Data); err != nil {
				return exitCode, ended, err
			}
		case event.Event.End != nil:
			ended = true
			// E2B uses -1 when the guest exits on a signal instead of returning a status code.
			if event.Event.End.ExitCode < -1 || event.Event.End.ExitCode == 0 && event.Event.End.Error != "" {
				return exitCode, ended, codesandbox.ErrOutput
			}
			exitCode = event.Event.End.ExitCode
		case event.Event.Keepalive != nil:
		default:
			return exitCode, ended, codesandbox.ErrOutput
		}
	}
}

func (h *handle) discardProcess(ctx context.Context, pid uint32) error {
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	return h.killProcess(cleanup, pid)
}

func (h *handle) killProcess(ctx context.Context, pid uint32) error {
	err := h.processRPC(ctx, "SendSignal", map[string]any{"process": map[string]uint32{"pid": pid}, "signal": 9})
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	return err
}

func (h *handle) processRPC(ctx context.Context, method string, request any) error {
	transport, header, err := h.connectGuest(ctx, 5*time.Second, "application/json")
	if err != nil {
		return err
	}
	header.Set("Connect-Protocol-Version", "1")
	_, err = transport.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: "/process.Process/" + method, Header: header, Body: request})
	return failure(err)
}
