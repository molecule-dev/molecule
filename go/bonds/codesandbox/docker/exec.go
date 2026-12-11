package docker

import (
	"bytes"
	"context"
	"encoding/binary"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func workspacePath(value string, allowRoot bool) (string, error) {
	if value == "" && allowRoot {
		return "/workspace", nil
	}
	if value == "" || len(value) > 2048 || strings.ContainsAny(value, "\x00\r\n\\") {
		return "", codesandbox.ErrInput
	}
	for part := range strings.SplitSeq(value, "/") {
		if part == ".." {
			return "", codesandbox.ErrInput
		}
	}
	if !strings.HasPrefix(value, "/") {
		value = "/workspace/" + value
	}
	value = path.Clean(value)
	if allowRoot && value == "/workspace" || strings.HasPrefix(value, "/workspace/") {
		return value, nil
	}
	return "", codesandbox.ErrInput
}

func (s *sandbox) Exec(ctx context.Context, command string, options codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	if strings.TrimSpace(command) == "" || len(command) > 32<<10 || strings.ContainsRune(command, 0) {
		return codesandbox.ExecResult{}, codesandbox.ErrInput
	}
	return s.exec(ctx, []string{"/bin/sh", "-lc", command}, options)
}

func (s *sandbox) exec(ctx context.Context, command []string, options codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	if _, err := s.usable(ctx, true); err != nil {
		return codesandbox.ExecResult{}, err
	}
	directory, err := workspacePath(options.Directory, true)
	if err != nil {
		return codesandbox.ExecResult{}, err
	}
	env, err := environment(options.Environment)
	if err != nil {
		return codesandbox.ExecResult{}, err
	}
	timeout := options.Timeout
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	if timeout < time.Second || timeout > 5*time.Minute {
		return codesandbox.ExecResult{}, codesandbox.ErrInput
	}
	if ctx.Err() != nil {
		return codesandbox.ExecResult{}, ctx.Err()
	}
	seconds := strconv.FormatFloat(timeout.Seconds(), 'f', 3, 64)
	// The timeout runs in the guest so cancellation of the Engine request
	// cannot leave an unbounded background command running.
	guest := append([]string{"/usr/bin/timeout", "-k", "1", seconds}, command...)
	body := map[string]any{
		"AttachStdout": true, "AttachStderr": true, "Tty": false, "User": "65534:65534", "Env": env, "WorkingDir": directory, "Cmd": guest,
	}
	var process struct{ ID string }
	if _, err := s.provider.api(ctx, httpclient.Request{Method: http.MethodPost, URL: "/containers/" + s.id + "/exec", Body: body}, &process); err != nil {
		return codesandbox.ExecResult{}, err
	}
	if !idSyntax.MatchString(process.ID) {
		return codesandbox.ExecResult{}, codesandbox.ErrOutput
	}
	path := "/exec/" + process.ID
	response, err := s.provider.api(ctx, httpclient.Request{Method: http.MethodPost, URL: path + "/start", Timeout: timeout + 5*time.Second,
		Body: map[string]bool{"Detach": false, "Tty": false}}, nil)
	if err != nil {
		return codesandbox.ExecResult{}, err
	}
	stdout, stderr, err := splitOutput(response.Body)
	if err != nil {
		return codesandbox.ExecResult{}, err
	}
	var status struct {
		Running  bool
		ExitCode *int
	}
	if _, err := s.provider.api(ctx, httpclient.Request{URL: path + "/json"}, &status); err != nil {
		return codesandbox.ExecResult{}, err
	}
	if status.Running || status.ExitCode == nil {
		return codesandbox.ExecResult{}, codesandbox.ErrOutput
	}
	return codesandbox.ExecResult{Stdout: stdout, Stderr: stderr, ExitCode: *status.ExitCode}, nil
}

func splitOutput(frames []byte) (string, string, error) {
	var stdout, stderr bytes.Buffer
	for len(frames) != 0 {
		if len(frames) < 8 || frames[1] != 0 || frames[2] != 0 || frames[3] != 0 {
			return "", "", codesandbox.ErrOutput
		}
		size := int(binary.BigEndian.Uint32(frames[4:8]))
		if size > len(frames)-8 {
			return "", "", codesandbox.ErrOutput
		}
		switch frames[0] {
		case 1:
			stdout.Write(frames[8 : 8+size])
		case 2:
			stderr.Write(frames[8 : 8+size])
		default:
			return "", "", codesandbox.ErrOutput
		}
		frames = frames[8+size:]
	}
	return stdout.String(), stderr.String(), nil
}
