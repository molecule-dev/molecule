package e2b

import (
	"context"
	"errors"
	"maps"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

var _ codesandbox.ProcessSpawner = (*handle)(nil)

type runningProcess struct {
	sandbox *handle
	pid     uint32
	pty     bool
	input   sync.Mutex
	output  chan codesandbox.ProcessOutput
	done    chan struct{}
	exit    int
	err     error
}

func validSize(size codesandbox.TerminalSize) bool {
	return size.Columns > 0 && size.Columns <= 1000 && size.Rows > 0 && size.Rows <= 1000
}

func (h *handle) Spawn(ctx context.Context, command string, options codesandbox.SpawnOptions) (codesandbox.Process, error) {
	timeout := options.Timeout
	if timeout == 0 {
		timeout = 20 * time.Minute
	}
	input, err := processRequest(command, options.ExecOptions, timeout)
	if err != nil {
		return nil, err
	}
	input.Stdin = options.Terminal == nil
	if options.Terminal != nil {
		if !validSize(*options.Terminal) {
			return nil, codesandbox.ErrInput
		}
		input.PTY = &terminal{Size: *options.Terminal}
		environment := map[string]string{"TERM": "xterm-256color", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"}
		maps.Copy(environment, input.Process.Environment)
		if !validEnvironment(environment) {
			return nil, codesandbox.ErrInput
		}
		input.Process.Environment = environment
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	stream, pid, err := h.start(ctx, input, timeout)
	if err != nil {
		cancel()
		return nil, err
	}
	child := &runningProcess{sandbox: h, pid: pid, pty: input.PTY != nil, output: make(chan codesandbox.ProcessOutput, 32), done: make(chan struct{})}
	go func() {
		defer close(child.done)
		defer close(child.output)
		defer cancel()
		var ended bool
		child.exit, ended, child.err = processEvents(ctx, stream, child.receive)
		_ = stream.Close()
		if !ended {
			child.err = errors.Join(child.err, h.discardProcess(ctx, pid))
		}
	}()
	return child, nil
}

func (p *runningProcess) PID() uint32                              { return p.pid }
func (p *runningProcess) Output() <-chan codesandbox.ProcessOutput { return p.output }

func (p *runningProcess) receive(data *processData) error {
	for _, output := range []codesandbox.ProcessOutput{
		{Stream: codesandbox.ProcessStdout, Data: data.Stdout},
		{Stream: codesandbox.ProcessStderr, Data: data.Stderr},
		{Stream: codesandbox.ProcessPTY, Data: data.PTY},
	} {
		if len(output.Data) == 0 {
			continue
		}
		select {
		case p.output <- output:
		default:
			return codesandbox.ErrOutput
		}
	}
	return nil
}

func (p *runningProcess) Wait(ctx context.Context) (int, error) {
	select {
	case <-p.done:
		return p.exit, p.err
	case <-ctx.Done():
		return 0, ctx.Err()
	}
}

func (p *runningProcess) WriteInput(ctx context.Context, bytes []byte) error {
	if len(bytes) == 0 || len(bytes) > 64<<10 {
		return codesandbox.ErrInput
	}
	stream := "stdin"
	if p.pty {
		stream = "pty"
	}
	p.input.Lock()
	defer p.input.Unlock()
	return p.sandbox.processRPC(ctx, "SendInput", map[string]any{
		"process": map[string]uint32{"pid": p.pid}, "input": map[string][]byte{stream: bytes},
	})
}

func (p *runningProcess) Resize(ctx context.Context, size codesandbox.TerminalSize) error {
	if !p.pty {
		return codesandbox.ErrUnsupported
	}
	if !validSize(size) {
		return codesandbox.ErrInput
	}
	return p.sandbox.processRPC(ctx, "Update", map[string]any{
		"process": map[string]uint32{"pid": p.pid}, "pty": terminal{Size: size},
	})
}

func (p *runningProcess) Kill(ctx context.Context) error {
	select {
	case <-p.done:
		return nil
	default:
		return p.sandbox.killProcess(ctx, p.pid)
	}
}
