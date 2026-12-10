package bullmq

import (
	"bufio"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
)

//go:embed bridge.mjs
var bridgeScript string

var errBridge = errors.New("bullmq cron: Redis or the runtime is unavailable")

type bridge struct {
	command *exec.Cmd
	in      io.WriteCloser
	done    chan struct{}
	ids     atomic.Uint64
	writes  sync.Mutex
	mu      sync.Mutex
	waiting map[uint64]chan response
}

type response struct {
	ID     uint64 `json:"id"`
	OK     bool   `json:"ok"`
	Tick   string `json:"tick"`
	Name   string `json:"name"`
	Result struct {
		Paused  bool `json:"paused"`
		Removed bool `json:"removed"`
		Jobs    []struct {
			Paused bool  `json:"paused"`
			Next   int64 `json:"next"`
		} `json:"jobs"`
	} `json:"result"`
}

func startBridge(life context.Context, dir string, onTick func(string, string)) (*bridge, error) {
	command := exec.CommandContext(life, "node", "--input-type=module", "-e", bridgeScript)
	command.Dir = dir
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "LANG=C", "NODE_NO_WARNINGS=1"}
	command.Stderr = io.Discard
	in, err := command.StdinPipe()
	if err != nil {
		return nil, errBridge
	}
	out, err := command.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, errBridge
	}
	if err := command.Start(); err != nil {
		in.Close()
		out.Close()
		return nil, errBridge
	}
	bridge := &bridge{command: command, in: in, done: make(chan struct{}), waiting: make(map[uint64]chan response)}
	go bridge.read(out, onTick)
	return bridge, nil
}

func (b *bridge) read(output io.ReadCloser, onTick func(string, string)) {
	defer close(b.done)
	defer func() { _ = b.command.Wait() }()
	defer output.Close()
	scanner := bufio.NewScanner(output)
	for scanner.Scan() {
		var reply response
		if json.Unmarshal(scanner.Bytes(), &reply) != nil {
			_ = b.command.Process.Kill()
			return
		}
		if reply.Tick != "" {
			onTick(reply.Tick, reply.Name)
			continue
		}
		b.mu.Lock()
		channel := b.waiting[reply.ID]
		b.mu.Unlock()
		if channel != nil {
			select {
			case channel <- reply:
			default:
			}
		}
	}
	if scanner.Err() != nil {
		_ = b.command.Process.Kill()
	}
}

func (b *bridge) write(value any) error {
	data, err := json.Marshal(value)
	if err != nil || len(data) > 16<<10 {
		return errBridge
	}
	b.writes.Lock()
	defer b.writes.Unlock()
	if _, err := b.in.Write(append(data, '\n')); err != nil {
		return errBridge
	}
	return nil
}

func (b *bridge) invoke(ctx context.Context, operation map[string]any) (response, error) {
	if err := ctx.Err(); err != nil {
		return response{}, err
	}
	id := b.ids.Add(1)
	channel := make(chan response, 1)
	b.mu.Lock()
	b.waiting[id] = channel
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		delete(b.waiting, id)
		b.mu.Unlock()
	}()
	operation["id"] = id
	if err := b.write(operation); err != nil {
		return response{}, err
	}
	var result response
	select {
	case result = <-channel:
	case <-ctx.Done():
		return response{}, ctx.Err()
	case <-b.done:
		select {
		case result = <-channel:
		default:
			return response{}, errBridge
		}
	}
	if !result.OK {
		return response{}, errBridge
	}
	return result, nil
}
