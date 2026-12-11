package whistle

import (
	"bufio"
	"context"
	_ "embed"
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/internal/speechpcm"
)

//go:embed needle.mjs
var needleScript string

// NeedleConfig points to a trusted installation of the published Whistle
// package and local Cactus assets. Opening the engine never downloads models.
type NeedleConfig struct {
	NodeDir     string
	EnginePath  string
	WASMPath    string
	WeightsPath string
	Timeout     time.Duration
}

// Needle runs the vendor WASM interface in a local Node process. A Runtime
// owns the stream lease. Close releases the process when its owner shuts down.
type Needle struct {
	config  NeedleConfig
	life    context.Context
	cancel  context.CancelFunc
	slot    chan struct{}
	worker  *needleProcess
	runtime *Runtime
}

type needleProcess struct {
	command *exec.Cmd
	input   io.WriteCloser
	output  *bufio.Scanner
}

var _ Engine = (*Needle)(nil)

// OpenNeedle configures a worker and its shared stream runtime. The model is
// loaded on first use from the configured files. The caller owns Close.
func OpenNeedle(config NeedleConfig) (*Needle, error) {
	if config.Timeout < 0 {
		return nil, ErrInput
	}
	if config.Timeout == 0 {
		config.Timeout = 2 * time.Minute
	}
	var err error
	config.NodeDir, err = filepath.Abs(config.NodeDir)
	if err != nil {
		return nil, ErrInput
	}
	for _, path := range []*string{&config.EnginePath, &config.WASMPath, &config.WeightsPath} {
		if *path == "" {
			return nil, ErrEngine
		}
		*path, err = filepath.Abs(*path)
		if err != nil {
			return nil, ErrInput
		}
		info, err := os.Stat(*path)
		if err != nil || !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > 256<<20 {
			return nil, ErrEngine
		}
	}
	life, cancel := context.WithCancel(context.Background())
	needle := &Needle{config: config, life: life, cancel: cancel, slot: make(chan struct{}, 1)}
	needle.runtime = newRuntime(needle)
	return needle, nil
}

func (n *Needle) start() (*needleProcess, error) {
	command := exec.CommandContext(n.life, "node", "--input-type=module", "--eval", needleScript)
	command.Dir = n.config.NodeDir
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "LANG=C", "NODE_NO_WARNINGS=1",
		"NEEDLE_ENGINE_PATH=" + n.config.EnginePath, "NEEDLE_WASM_PATH=" + n.config.WASMPath,
		"NEEDLE_WHISTLE_WEIGHTS=" + n.config.WeightsPath}
	command.Stderr = io.Discard
	input, err := command.StdinPipe()
	if err != nil {
		return nil, ErrEngine
	}
	output, err := command.StdoutPipe()
	if err != nil {
		_ = input.Close()
		return nil, ErrEngine
	}
	if err := command.Start(); err != nil {
		_ = input.Close()
		_ = output.Close()
		return nil, ErrEngine
	}
	scanner := bufio.NewScanner(output)
	scanner.Buffer(make([]byte, 64<<10), 8<<20)
	return &needleProcess{command: command, input: input, output: scanner}, nil
}

func (p *needleProcess) stop() {
	_ = p.command.Process.Kill()
	_ = p.input.Close()
	_ = p.command.Wait()
}

func (n *Needle) Close() error {
	n.cancel()
	n.slot <- struct{}{}
	defer func() { <-n.slot }()
	if n.worker != nil {
		n.worker.stop()
		n.worker = nil
	}
	return nil
}

type needleReply struct {
	OK       bool            `json:"ok"`
	Text     string          `json:"text"`
	Pending  string          `json:"pending"`
	Language string          `json:"language"`
	Words    []aispeech.Word `json:"words"`
}

func (n *Needle) Transcribe(ctx context.Context, audio []float32, opts Options) (Result, error) {
	reply, err := n.call(ctx, "transcribe", audio, opts)
	return Result{Text: reply.Text, Language: reply.Language, Words: reply.Words}, err
}

func (n *Needle) StreamProcess(ctx context.Context, audio []float32, opts Options) (Progress, error) {
	reply, err := n.call(ctx, "process", audio, opts)
	return Progress{Text: reply.Text, Pending: reply.Pending}, err
}

func (n *Needle) StreamStop(ctx context.Context) (Progress, error) {
	reply, err := n.call(ctx, "stop", nil, Options{})
	return Progress{Text: reply.Text, Pending: reply.Pending}, err
}

func (n *Needle) call(ctx context.Context, operation string, audio []float32, opts Options) (needleReply, error) {
	language, err := Language(opts.Language)
	if err != nil || len(audio) > MaxClipSeconds*speechpcm.TargetRate || (operation != "stop" && len(audio) == 0) ||
		len(opts.Keywords) > maxKeywordBytes || strings.ContainsRune(opts.Keywords, 0) {
		return needleReply{}, ErrInput
	}
	opts.Language = language
	ctx, cancel := context.WithTimeout(ctx, n.config.Timeout)
	defer cancel()
	stop := context.AfterFunc(n.life, cancel)
	defer stop()
	select {
	case n.slot <- struct{}{}:
		defer func() { <-n.slot }()
	case <-ctx.Done():
		return needleReply{}, ctx.Err()
	}
	if err := n.life.Err(); err != nil {
		return needleReply{}, err
	}
	if err := ctx.Err(); err != nil {
		return needleReply{}, err
	}
	pcm := make([]byte, 0, len(audio)*4)
	for _, sample := range audio {
		if math.IsNaN(float64(sample)) || sample < -1 || sample > 1 {
			return needleReply{}, ErrInput
		}
		pcm = binary.LittleEndian.AppendUint32(pcm, math.Float32bits(sample))
	}
	data, err := json.Marshal(struct {
		Operation string  `json:"operation"`
		PCM       []byte  `json:"pcm"`
		Options   Options `json:"options"`
	}{operation, pcm, opts})
	if err != nil {
		return needleReply{}, ErrInput
	}
	if n.worker == nil {
		n.worker, err = n.start()
		if err != nil {
			return needleReply{}, err
		}
	}
	worker := n.worker
	interrupt := context.AfterFunc(ctx, func() { _ = worker.command.Process.Kill() })
	var reply needleReply
	_, err = worker.input.Write(append(data, '\n'))
	decodable := err == nil && worker.output.Scan() && json.Unmarshal(worker.output.Bytes(), &reply) == nil
	if !interrupt() || !decodable {
		worker.stop()
		n.worker = nil
		if err := ctx.Err(); err != nil {
			return needleReply{}, err
		}
		return needleReply{}, ErrEngine
	}
	if !reply.OK {
		return needleReply{}, ErrEngine
	}
	return reply, nil
}
