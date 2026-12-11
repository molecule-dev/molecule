// Package localembedding hosts optional ONNX model tools in a bounded worker.
package localembedding

import (
	"bufio"
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

var (
	ErrInput  = errors.New("local embeddings: invalid model or input")
	ErrWorker = errors.New("local embeddings: inference worker failed")
)

//go:embed worker.mjs
var script string

const maxMessage = 24 << 20

type Settings struct {
	Kind        string   `json:"kind"`
	Model       string   `json:"model"`
	Pooling     string   `json:"pooling,omitempty"`
	Normalize   bool     `json:"normalize"`
	Modalities  []string `json:"modalities,omitempty"`
	Dtype       string   `json:"dtype,omitempty"`
	Device      string   `json:"device,omitempty"`
	CacheDir    string   `json:"cacheDir,omitempty"`
	ModelPath   string   `json:"modelPath,omitempty"`
	AllowRemote bool     `json:"allowRemote"`
	Threads     int      `json:"threads"`
}

type Input struct {
	Text  *string `json:"text,omitempty"`
	Image []byte  `json:"image,omitempty"`
	Audio []byte  `json:"audio,omitempty"`
}

// Engine runs one model batch at a time.
type Engine interface {
	Infer(context.Context, []Input) ([][]float64, error)
	Close() error
}

type Worker struct {
	settings Settings
	nodeDir  string
	timeout  time.Duration
	life     context.Context
	cancel   context.CancelFunc
	slot     chan struct{}
	process  *process
}

type process struct {
	command *exec.Cmd
	in      io.WriteCloser
	out     *bufio.Reader
}

func New(settings Settings, nodeDir string, timeout time.Duration) (*Worker, error) {
	if timeout < 0 {
		return nil, ErrInput
	}
	if timeout == 0 {
		timeout = 5 * time.Minute
	}
	if nodeDir == "" {
		nodeDir = os.Getenv("MOLECULE_EMBEDDINGS_NODE_DIR")
	}
	if nodeDir == "" {
		nodeDir = "."
	}
	base, err := filepath.Abs(nodeDir)
	if err != nil {
		return nil, ErrInput
	}
	for _, path := range []*string{&settings.CacheDir, &settings.ModelPath} {
		if *path != "" {
			*path, err = filepath.Abs(*path)
			if err != nil {
				return nil, ErrInput
			}
		}
	}
	life, cancel := context.WithCancel(context.Background())
	return &Worker{settings: settings, nodeDir: base, timeout: timeout, life: life, cancel: cancel, slot: make(chan struct{}, 1)}, nil
}

func (w *Worker) start() (*process, error) {
	command := exec.CommandContext(w.life, "node", "--input-type=module", "-e", script)
	command.Dir = w.nodeDir
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "LANG=C", "NODE_NO_WARNINGS=1"}
	command.Stderr = io.Discard
	in, err := command.StdinPipe()
	if err != nil {
		return nil, ErrWorker
	}
	out, err := command.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, ErrWorker
	}
	if err := command.Start(); err != nil {
		in.Close()
		out.Close()
		return nil, ErrWorker
	}
	return &process{command: command, in: in, out: bufio.NewReaderSize(out, 64<<10)}, nil
}

func (p *process) stop() {
	_ = p.command.Process.Kill()
	_ = p.in.Close()
	_ = p.command.Wait()
}

func (w *Worker) Close() error {
	w.cancel()
	w.slot <- struct{}{}
	defer func() { <-w.slot }()
	if w.process != nil {
		w.process.stop()
		w.process = nil
	}
	return nil
}

func (w *Worker) Infer(ctx context.Context, batch []Input) ([][]float64, error) {
	ctx, cancel := context.WithTimeout(ctx, w.timeout)
	defer cancel()
	stop := context.AfterFunc(w.life, cancel)
	defer stop()
	select {
	case w.slot <- struct{}{}:
		defer func() { <-w.slot }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if err := w.life.Err(); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	data, err := json.Marshal(struct {
		Settings Settings `json:"settings"`
		Batch    []Input  `json:"batch"`
	}{w.settings, batch})
	if err != nil || len(data) > maxMessage {
		return nil, ErrInput
	}
	if w.process == nil {
		w.process, err = w.start()
		if err != nil {
			return nil, err
		}
	}
	p := w.process
	interrupt := context.AfterFunc(ctx, func() { _ = p.command.Process.Kill() })
	var vectors [][]float64
	if _, err = p.in.Write(append(data, '\n')); err == nil {
		vectors, err = p.read()
	}
	if !interrupt() || err != nil {
		p.stop()
		w.process = nil
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ErrWorker
	}
	return vectors, nil
}

func (p *process) read() ([][]float64, error) {
	var line bytes.Buffer
	for {
		part, err := p.out.ReadSlice('\n')
		if line.Len()+len(part) > maxMessage {
			return nil, ErrWorker
		}
		line.Write(part)
		if err == nil {
			break
		}
		if err != bufio.ErrBufferFull {
			return nil, err
		}
	}
	var message struct {
		Vectors [][]float64 `json:"vectors"`
	}
	if json.Unmarshal(line.Bytes(), &message) != nil || message.Vectors == nil {
		return nil, ErrWorker
	}
	return message.Vectors, nil
}
