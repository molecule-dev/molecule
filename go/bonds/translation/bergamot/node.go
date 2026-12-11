package bergamot

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"io"
	"os"
	"os/exec"
)

//go:embed engine.mjs
var nodeRunner string

type nodeEngine struct {
	store  *modelStore
	slots  chan struct{}
	life   context.Context
	cancel context.CancelFunc
}

func newNodeEngine(store *modelStore, workers int) *nodeEngine {
	life, cancel := context.WithCancel(context.Background())
	return &nodeEngine{store: store, slots: make(chan struct{}, workers), life: life, cancel: cancel}
}

func (e *nodeEngine) Close() error {
	e.cancel()
	return nil
}

type nodeContent struct {
	Batch
	WASM string `json:"wasm"`
	Glue string `json:"glue"`
}

type engineOutput struct{ bytes.Buffer }

func (w *engineOutput) Write(data []byte) (int, error) {
	if w.Len()+len(data) > 16<<20 {
		return 0, ErrEngine
	}
	return w.Buffer.Write(data)
}

func (e *nodeEngine) Translate(ctx context.Context, batch Batch) ([]string, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(e.life, cancel)
	defer stop()
	select {
	case e.slots <- struct{}{}:
		defer func() { <-e.slots }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	wasm, glue, err := e.store.runtime(ctx)
	if err != nil {
		return nil, err
	}
	input, err := json.Marshal(nodeContent{Batch: batch, WASM: wasm, Glue: glue})
	if err != nil || len(input) > 16<<20 {
		return nil, ErrInput
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", nodeRunner)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "LANG=C", "NO_COLOR=1"}
	command.Stdin = bytes.NewReader(input)
	command.Stderr = io.Discard
	output := &engineOutput{}
	command.Stdout = output
	if err := command.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ErrEngine
	}
	var texts []string
	if json.Unmarshal(output.Bytes(), &texts) != nil || len(texts) != len(batch.Texts) {
		return nil, ErrEngine
	}
	return texts, nil
}
