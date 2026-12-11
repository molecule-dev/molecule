package docker

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

const spawnOutputQueueDepth = 256

type dockerProcess struct {
	sandbox  *sandbox
	execID   string
	tty      bool
	pid      atomic.Uint32
	conn     net.Conn
	writeMu  sync.Mutex
	output   chan codesandbox.ProcessOutput
	done     chan struct{}
	overflow atomic.Bool
	readErr  error
	closeMu  sync.Once
}

var _ codesandbox.Process = (*dockerProcess)(nil)

func (s *sandbox) Spawn(ctx context.Context, command string, options codesandbox.SpawnOptions) (codesandbox.Process, error) {
	if strings.TrimSpace(command) == "" || len(command) > 32<<10 || strings.ContainsRune(command, 0) {
		return nil, codesandbox.ErrInput
	}
	if options.Terminal != nil && (options.Terminal.Columns <= 0 || options.Terminal.Rows <= 0) {
		return nil, codesandbox.ErrInput
	}
	if s.provider.dialHijack == nil {
		return nil, codesandbox.ErrUnsupported
	}
	if _, err := s.usable(ctx, true); err != nil {
		return nil, err
	}
	directory, err := workspacePath(options.Directory, true)
	if err != nil {
		return nil, err
	}
	env, err := environment(options.Environment)
	if err != nil {
		return nil, err
	}

	tty := options.Terminal != nil
	body := map[string]any{
		"AttachStdin":  true,
		"AttachStdout": true,
		"AttachStderr": true,
		"Tty":          tty,
		"User":         "65534:65534",
		"Env":          env,
		"WorkingDir":   directory,
		"Cmd":          []string{"/bin/sh", "-lc", command},
	}
	if tty {
		body["ConsoleSize"] = []int{options.Terminal.Rows, options.Terminal.Columns}
	}

	var created struct{ ID string }
	if _, err := s.provider.api(ctx, httpclient.Request{
		Method: http.MethodPost,
		URL:    "/containers/" + s.id + "/exec",
		Body:   body,
	}, &created); err != nil {
		return nil, err
	}
	if !idSyntax.MatchString(created.ID) {
		return nil, codesandbox.ErrOutput
	}

	conn, reader, err := s.provider.hijackExecStart(ctx, created.ID, tty)
	if err != nil {
		return nil, err
	}

	proc := &dockerProcess{
		sandbox: s,
		execID:  created.ID,
		tty:     tty,
		conn:    conn,
		output:  make(chan codesandbox.ProcessOutput, spawnOutputQueueDepth),
		done:    make(chan struct{}),
	}

	// Best-effort initial PID lookup (exec may already be running).
	var inspected struct {
		Pid int `json:"Pid"`
	}
	if _, err := s.provider.api(ctx, httpclient.Request{URL: "/exec/" + created.ID + "/json"}, &inspected); err == nil && inspected.Pid > 0 {
		proc.pid.Store(uint32(inspected.Pid))
	}

	go proc.pump(reader)
	return proc, nil
}

func (p *Provider) hijackExecStart(ctx context.Context, execID string, tty bool) (net.Conn, *bufio.Reader, error) {
	conn, err := p.dialHijack(ctx)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: dial hijack: %v", codesandbox.ErrUpstream, err)
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	payload, _ := json.Marshal(map[string]bool{"Detach": false, "Tty": tty})
	req := fmt.Sprintf(
		"POST /exec/%s/start HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n%s",
		execID, p.hijackHost, len(payload), payload,
	)
	if _, err := io.WriteString(conn, req); err != nil {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("%w: write hijack request: %v", codesandbox.ErrUpstream, err)
	}

	reader := bufio.NewReader(conn)
	resp, err := http.ReadResponse(reader, &http.Request{Method: http.MethodPost})
	if err != nil {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("%w: read hijack response: %v", codesandbox.ErrUpstream, err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols && resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		_ = conn.Close()
		return nil, nil, fmt.Errorf("%w: exec hijack returned HTTP %d", codesandbox.ErrUpstream, resp.StatusCode)
	}
	// Clear setup deadline so the interactive stream lives until EOF, Kill, or Wait timeout.
	_ = conn.SetDeadline(time.Time{})
	return conn, reader, nil
}

func (p *dockerProcess) emit(item codesandbox.ProcessOutput) {
	select {
	case p.output <- item:
	default:
		p.overflow.Store(true)
	}
}

func (p *dockerProcess) pump(reader *bufio.Reader) {
	defer func() {
		p.closeConn()
		close(p.output)
		close(p.done)
	}()

	if p.tty {
		buf := make([]byte, 16*1024)
		for {
			n, err := reader.Read(buf)
			if n > 0 {
				chunk := make([]byte, n)
				copy(chunk, buf[:n])
				p.emit(codesandbox.ProcessOutput{Stream: codesandbox.ProcessPTY, Data: chunk})
			}
			if err != nil {
				if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
					p.readErr = err
				}
				return
			}
		}
	}

	var header [8]byte
	for {
		_, err := io.ReadFull(reader, header[:])
		if err != nil {
			if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
				p.readErr = codesandbox.ErrOutput
			}
			return
		}
		if header[1] != 0 || header[2] != 0 || header[3] != 0 {
			p.readErr = codesandbox.ErrOutput
			return
		}
		size := binary.BigEndian.Uint32(header[4:8])
		if size > maxReply {
			p.readErr = codesandbox.ErrOutput
			return
		}
		payload := make([]byte, size)
		if _, err := io.ReadFull(reader, payload); err != nil {
			if !errors.Is(err, net.ErrClosed) {
				p.readErr = codesandbox.ErrOutput
			}
			return
		}
		var stream codesandbox.ProcessStream
		switch header[0] {
		case 1:
			stream = codesandbox.ProcessStdout
		case 2:
			stream = codesandbox.ProcessStderr
		default:
			p.readErr = codesandbox.ErrOutput
			return
		}
		p.emit(codesandbox.ProcessOutput{Stream: stream, Data: payload})
	}
}

func (p *dockerProcess) closeConn() {
	p.closeMu.Do(func() {
		_ = p.conn.Close()
	})
}

func (p *dockerProcess) PID() uint32 {
	return p.pid.Load()
}

func (p *dockerProcess) Output() <-chan codesandbox.ProcessOutput {
	return p.output
}

func (p *dockerProcess) WriteInput(ctx context.Context, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(data) == 0 {
		return nil
	}
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	if deadline, ok := ctx.Deadline(); ok {
		_ = p.conn.SetWriteDeadline(deadline)
		defer func() { _ = p.conn.SetWriteDeadline(time.Time{}) }()
	}
	_, err := p.conn.Write(data)
	return err
}

func (p *dockerProcess) Resize(ctx context.Context, size codesandbox.TerminalSize) error {
	if size.Columns <= 0 || size.Rows <= 0 {
		return codesandbox.ErrInput
	}
	_, err := p.sandbox.provider.api(ctx, httpclient.Request{
		Method: http.MethodPost,
		URL:    "/exec/" + p.execID + "/resize",
		Query: url.Values{
			"h": {strconv.Itoa(size.Rows)},
			"w": {strconv.Itoa(size.Columns)},
		},
	}, nil)
	return err
}

func (p *dockerProcess) inspectExec(ctx context.Context) (running bool, pid int, exitCode *int, err error) {
	var status struct {
		Running  bool `json:"Running"`
		Pid      int  `json:"Pid"`
		ExitCode *int `json:"ExitCode"`
	}
	if _, err := p.sandbox.provider.api(ctx, httpclient.Request{URL: "/exec/" + p.execID + "/json"}, &status); err != nil {
		return false, 0, nil, err
	}
	if status.Pid > 0 {
		p.pid.Store(uint32(status.Pid))
	}
	return status.Running, status.Pid, status.ExitCode, nil
}

func (p *dockerProcess) Kill(ctx context.Context) error {
	running, pid, _, err := p.inspectExec(ctx)
	if err == nil && running && pid > 0 {
		_, _ = p.sandbox.exec(ctx, []string{"/bin/sh", "-c", "kill -KILL " + strconv.Itoa(pid) + " 2>/dev/null || true"}, codesandbox.ExecOptions{Timeout: 5 * time.Second})
	}
	p.closeConn()
	select {
	case <-p.done:
	case <-ctx.Done():
		return ctx.Err()
	}
	return nil
}

func (p *dockerProcess) Wait(ctx context.Context) (int, error) {
	select {
	case <-p.done:
	case <-ctx.Done():
		return -1, ctx.Err()
	}
	for {
		running, _, exitCode, err := p.inspectExec(ctx)
		if err != nil {
			return -1, err
		}
		if !running {
			if p.overflow.Load() {
				return -1, codesandbox.ErrOutput
			}
			if p.readErr != nil {
				return -1, p.readErr
			}
			if exitCode == nil {
				return -1, codesandbox.ErrOutput
			}
			return *exitCode, nil
		}
		select {
		case <-ctx.Done():
			return -1, ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
	}
}
