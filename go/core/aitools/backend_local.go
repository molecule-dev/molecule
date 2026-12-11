package aitools

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"
)

const localBackendMaxOutputBytes = 10 * 1024 * 1024

var localCommandShell = func() string {
	if p, err := exec.LookPath("bash"); err == nil && p != "" {
		return "bash"
	}
	return "sh"
}()

type localBackend struct {
	projectRoot string
}

// CreateLocalBackend returns an ExecutionBackend operating directly on the host
// filesystem using os file operations and process-group-isolated shell execution.
func CreateLocalBackend(projectRoot string) ExecutionBackend {
	return &localBackend{projectRoot: projectRoot}
}

func (b *localBackend) ProjectRoot() string { return b.projectRoot }
func (b *localBackend) HostFS() bool        { return true }

func (b *localBackend) ReadFile(ctx context.Context, path string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func (b *localBackend) WriteFile(ctx context.Context, path string, content string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, []byte(content), 0o644)
}

func (b *localBackend) DeleteFile(ctx context.Context, path string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return os.Remove(path)
}

func (b *localBackend) ReadDir(ctx context.Context, path string) ([]BackendDirEntry, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return nil, err
	}
	out := make([]BackendDirEntry, len(entries))
	for i, e := range entries {
		typ := "file"
		if e.IsDir() {
			typ = "directory"
		}
		out[i] = BackendDirEntry{Name: e.Name(), Type: typ}
	}
	return out, nil
}

type localOutputCollector struct {
	mu      sync.Mutex
	stdout  bytes.Buffer
	stderr  bytes.Buffer
	stopped string // "", "timeout", "output"
	onStop  func(why string)
}

func (c *localOutputCollector) write(isStderr bool, p []byte) (int, error) {
	c.mu.Lock()
	if c.stopped != "" {
		c.mu.Unlock()
		return len(p), nil
	}
	if c.stdout.Len()+c.stderr.Len()+len(p) > localBackendMaxOutputBytes {
		c.stderr.WriteString("\nCommand exceeded the 10 MB output limit.")
		c.stopped = "output"
		onStop := c.onStop
		c.mu.Unlock()
		if onStop != nil {
			onStop("output")
		}
		return len(p), nil
	}
	if isStderr {
		c.stderr.Write(p)
	} else {
		c.stdout.Write(p)
	}
	c.mu.Unlock()
	return len(p), nil
}

type localChannelWriter struct {
	collector *localOutputCollector
	isStderr  bool
}

func (w localChannelWriter) Write(p []byte) (int, error) {
	return w.collector.write(w.isStderr, p)
}

func (b *localBackend) Run(ctx context.Context, command string, opts *ExecOptions) (ExecResult, error) {
	cwd := b.projectRoot
	timeoutMS := 30_000
	if opts != nil {
		if opts.Cwd != "" {
			cwd = opts.Cwd
		}
		if opts.Timeout > 0 {
			timeoutMS = opts.Timeout
		}
		if opts.BudgetMS > 0 && opts.BudgetMS < timeoutMS {
			timeoutMS = opts.BudgetMS
		}
	}

	cmd := exec.Command(localCommandShell, "-c", command)
	cmd.Dir = cwd
	configureCommandProcessGroup(cmd)

	collector := &localOutputCollector{}
	cmd.Stdout = localChannelWriter{collector: collector, isStderr: false}
	cmd.Stderr = localChannelWriter{collector: collector, isStderr: true}

	var stopOnce sync.Once
	var forceMu sync.Mutex
	var forceTimer *time.Timer
	forceDone := make(chan struct{})
	forceScheduled := false

	stop := func(why string) {
		stopOnce.Do(func() {
			collector.mu.Lock()
			if collector.stopped == "" {
				collector.stopped = why
			}
			collector.mu.Unlock()
			terminateCommandProcessGroup(cmd, false)
			forceMu.Lock()
			forceScheduled = true
			forceTimer = time.AfterFunc(time.Second, func() {
				terminateCommandProcessGroup(cmd, true)
				close(forceDone)
			})
			forceMu.Unlock()
		})
	}
	collector.onStop = stop

	if err := cmd.Start(); err != nil {
		return ExecResult{Stdout: "", Stderr: err.Error(), ExitCode: 1}, nil
	}

	doneCh := make(chan error, 1)
	go func() {
		doneCh <- cmd.Wait()
	}()

	deadline := time.NewTimer(time.Duration(timeoutMS) * time.Millisecond)
	defer deadline.Stop()

	var waitErr error
	select {
	case waitErr = <-doneCh:
	case <-deadline.C:
		stop("timeout")
		waitErr = <-doneCh
	case <-ctx.Done():
		stop("timeout")
		waitErr = <-doneCh
	}

	// If a stop was triggered, wait briefly or cancel the kill timer if the process already exited cleanly.
	forceMu.Lock()
	ft := forceTimer
	sched := forceScheduled
	forceMu.Unlock()
	if sched && ft != nil {
		if !ft.Stop() {
			<-forceDone
		}
	}

	code := 0
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			code = exitErr.ExitCode()
			if code < 0 {
				code = 1
			}
		} else {
			code = 1
		}
	}

	collector.mu.Lock()
	stdout := collector.stdout.String()
	stderr := collector.stderr.String()
	stopped := collector.stopped
	collector.mu.Unlock()

	switch stopped {
	case "timeout":
		code = 124
	case "output":
		code = 1
	}
	return ExecResult{Stdout: stdout, Stderr: stderr, ExitCode: code}, nil
}
