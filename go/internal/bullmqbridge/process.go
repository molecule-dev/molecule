// Package bullmqbridge owns the private transport to a pinned BullMQ Node worker.
package bullmqbridge

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
)

var ErrUnavailable = errors.New("BullMQ runtime is unavailable")

type Reply[T any] struct {
	ID     uint64 `json:"id"`
	OK     bool   `json:"ok"`
	Code   string `json:"code"`
	Tick   string `json:"tick"`
	Name   string `json:"name"`
	Result T      `json:"result"`
}

// Process exchanges bounded JSON messages through private pipes. Credentials in
// configuration are sent through the pipes without entering argv or the worker environment.
type Process[T any] struct {
	command    *exec.Cmd
	input      *os.File
	done       chan struct{}
	ids        atomic.Uint64
	maxRequest int
	maxReply   int
	writeLock  chan struct{}
	mu         sync.Mutex
	waiting    map[uint64]chan Reply[T]
}

func Start[T any](life context.Context, dir, script string, maxRequest, maxReply int, onTick func(string, string), onError func(string)) (*Process[T], error) {
	command := exec.CommandContext(life, "node", "--input-type=module", "-e", script)
	command.Dir = dir
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "LANG=C", "NODE_NO_WARNINGS=1"}
	command.Stderr = io.Discard
	input, childInput, err := os.Pipe()
	if err != nil {
		return nil, ErrUnavailable
	}
	command.Stdin = input
	output, err := command.StdoutPipe()
	if err != nil || command.Start() != nil {
		_ = input.Close()
		_ = childInput.Close()
		if output != nil {
			_ = output.Close()
		}
		return nil, ErrUnavailable
	}
	_ = input.Close()
	process := &Process[T]{command: command, input: childInput, done: make(chan struct{}), maxRequest: maxRequest,
		maxReply: maxReply, writeLock: make(chan struct{}, 1), waiting: make(map[uint64]chan Reply[T])}
	go process.read(output, onTick, onError)
	return process, nil
}

func (p *Process[T]) Done() <-chan struct{} { return p.done }

func (p *Process[T]) read(output io.ReadCloser, onTick func(string, string), onError func(string)) {
	defer close(p.done)
	defer func() { _ = p.command.Wait() }()
	defer p.input.Close()
	defer output.Close()
	scanner := bufio.NewScanner(output)
	scanner.Buffer(make([]byte, min(p.maxReply, 64<<10)), p.maxReply)
	for scanner.Scan() {
		var reply Reply[T]
		if json.Unmarshal(scanner.Bytes(), &reply) != nil {
			_ = p.command.Process.Kill()
			return
		}
		if reply.Tick != "" && onTick != nil {
			onTick(reply.Tick, reply.Name)
			continue
		}
		if reply.ID == 0 && reply.Code != "" && onError != nil {
			onError(reply.Code)
			continue
		}
		p.mu.Lock()
		channel := p.waiting[reply.ID]
		p.mu.Unlock()
		if channel != nil {
			select {
			case channel <- reply:
			default:
			}
		}
	}
	if scanner.Err() != nil {
		_ = p.command.Process.Kill()
	}
}

func (p *Process[T]) Write(ctx context.Context, value any) error {
	data, err := json.Marshal(value)
	if err != nil || len(data) > p.maxRequest {
		return ErrUnavailable
	}
	select {
	case p.writeLock <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	case <-p.done:
		return ErrUnavailable
	}
	defer func() { <-p.writeLock }()
	if err := ctx.Err(); err != nil {
		return err
	}
	deadline, _ := ctx.Deadline()
	if err := p.input.SetWriteDeadline(deadline); err != nil {
		return ErrUnavailable
	}
	if _, err := p.input.Write(append(data, '\n')); err != nil {
		// A partial JSON line makes this worker's stream unusable.
		_ = p.command.Process.Kill()
		if err := ctx.Err(); err != nil {
			return err
		}
		return ErrUnavailable
	}
	return nil
}

func (p *Process[T]) Invoke(ctx context.Context, operation map[string]any) (Reply[T], error) {
	if err := ctx.Err(); err != nil {
		return Reply[T]{}, err
	}
	id := p.ids.Add(1)
	channel := make(chan Reply[T], 1)
	p.mu.Lock()
	p.waiting[id] = channel
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		delete(p.waiting, id)
		p.mu.Unlock()
	}()
	operation["id"] = id
	if err := p.Write(ctx, operation); err != nil {
		return Reply[T]{}, err
	}
	select {
	case reply := <-channel:
		return reply, nil
	case <-ctx.Done():
		return Reply[T]{}, ctx.Err()
	case <-p.done:
		select {
		case reply := <-channel:
			return reply, nil
		default:
			return Reply[T]{}, ErrUnavailable
		}
	}
}
