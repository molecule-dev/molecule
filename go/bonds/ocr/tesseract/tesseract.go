// Package tesseract transcribes images using a local native Tesseract executable.
package tesseract

import (
	"bufio"
	"bytes"
	"context"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/ocr"
	_ "golang.org/x/image/bmp"
	_ "golang.org/x/image/tiff"
	_ "golang.org/x/image/webp"
)

const maxOutput = 8 << 20

var languageCode = regexp.MustCompile(`^[A-Za-z0-9_]+([+-][A-Za-z0-9_]+)*$`)

type Config struct {
	Binary, Language, TessdataDir string
	Timeout                       time.Duration
	Concurrency                   int
	TrainedData                   *TrainedDataConfig
}

type Provider struct {
	config Config
	slots  chan struct{}
	mu     sync.Mutex
	work   *recognitionGroup
	data   *trainedData
}

type recognitionGroup struct {
	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

var (
	_ ocr.Provider   = (*Provider)(nil)
	_ ocr.Disposable = (*Provider)(nil)
)

func New(config Config) (*Provider, error) {
	if config.Binary == "" {
		config.Binary = "tesseract"
	}
	if config.Language == "" {
		config.Language = "eng"
	}
	if config.Timeout == 0 {
		config.Timeout = 45 * time.Second
	}
	if config.Concurrency == 0 {
		config.Concurrency = 2
	}
	if config.Timeout < 0 || config.Concurrency < 1 || config.Concurrency > 32 ||
		len(config.Language) > 128 || !languageCode.MatchString(config.Language) {
		return nil, ocr.ErrInput
	}
	binary, err := exec.LookPath(config.Binary)
	if err != nil {
		return nil, ocr.ErrProvider
	}
	config.Binary = binary
	data, err := openTrainedData(config.TrainedData, config.TessdataDir)
	if err != nil {
		return nil, err
	}
	return &Provider{config: config, slots: make(chan struct{}, config.Concurrency), work: newRecognitionGroup(), data: data}, nil
}

func (*Provider) Name() string { return "tesseract" }

func newRecognitionGroup() *recognitionGroup {
	ctx, cancel := context.WithCancel(context.Background())
	return &recognitionGroup{ctx: ctx, cancel: cancel}
}

// Dispose cancels active and waiting recognitions. Later calls can start new work.
func (p *Provider) Dispose() error {
	p.mu.Lock()
	work := p.work
	if work != nil {
		p.work = newRecognitionGroup()
	}
	p.mu.Unlock()
	if work != nil {
		work.cancel()
		work.wg.Wait()
	}
	return nil
}

func (p *Provider) Recognize(ctx context.Context, input ocr.Input, options ocr.Options) (ocr.Result, error) {
	language := options.Language
	if language == "" {
		language = p.config.Language
	}
	if len(language) > 128 || !languageCode.MatchString(language) || len(input.Data) == 0 || len(input.Data) > 20<<20 {
		return ocr.Result{}, ocr.ErrInput
	}
	metadata, format, err := image.DecodeConfig(bytes.NewReader(input.Data))
	if err != nil || metadata.Width < 1 || metadata.Height < 1 || int64(metadata.Width)*int64(metadata.Height) > 50_000_000 ||
		!supportedInput(format, input.MIMEType) {
		return ocr.Result{}, ocr.ErrInput
	}
	ctx, cancel := context.WithTimeout(ctx, p.config.Timeout)
	defer cancel()
	p.mu.Lock()
	work := p.work
	if work == nil {
		p.mu.Unlock()
		return ocr.Result{}, ocr.ErrProvider
	}
	work.wg.Add(1)
	p.mu.Unlock()
	defer work.wg.Done()
	stop := context.AfterFunc(work.ctx, cancel)
	defer stop()
	select {
	case p.slots <- struct{}{}:
		defer func() { <-p.slots }()
	case <-ctx.Done():
		return ocr.Result{}, ctx.Err()
	}
	tessdataDir := p.config.TessdataDir
	if p.data != nil {
		if err := p.data.prepare(ctx, language); err != nil {
			return ocr.Result{}, err
		}
		tessdataDir = p.data.cache
	}
	directory, err := os.MkdirTemp("", "go-tesseract-")
	if err != nil {
		return ocr.Result{}, ocr.ErrFailed
	}
	defer os.RemoveAll(directory)
	output := filepath.Join(directory, "recognition")
	args := []string{"stdin", output, "-l", language, "--oem", "1", "--psm", "6",
		"-c", "tessedit_page_number=0", "-c", "tessedit_create_txt=1", "-c", "tessedit_create_tsv=1"}
	if tessdataDir != "" {
		args = append(args, "--tessdata-dir", tessdataDir)
	}
	cmd := exec.CommandContext(ctx, p.config.Binary, args...)
	cmd.WaitDelay = time.Second
	cmd.Env = []string{"OMP_THREAD_LIMIT=1", "LANG=C.UTF-8"}
	cmd.Stdin = bytes.NewReader(input.Data)
	cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ocr.Result{}, ctx.Err()
		}
		return ocr.Result{}, ocr.ErrFailed
	}
	text, err := boundedOutput(output + ".txt")
	if err != nil {
		return ocr.Result{}, err
	}
	tsv, err := boundedOutput(output + ".tsv")
	if err != nil {
		return ocr.Result{}, err
	}
	confidence, err := tsvConfidence(tsv)
	if err != nil {
		return ocr.Result{}, err
	}
	return ocr.SinglePage(string(text), &confidence), nil
}

func supportedInput(format, mime string) bool {
	switch format {
	case "png", "gif", "webp":
		return mime == "image/"+format
	case "jpeg":
		return mime == "image/jpeg" || mime == "image/jpg"
	case "bmp":
		return mime == "image/bmp" || mime == "image/x-ms-bmp"
	case "tiff":
		return mime == "image/tiff" || mime == "image/x-tiff"
	default:
		return false
	}
}

func boundedOutput(name string) ([]byte, error) {
	file, err := os.Open(name)
	if err != nil {
		return nil, ocr.ErrFailed
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxOutput+1))
	if err != nil || len(data) > maxOutput {
		return nil, ocr.ErrFailed
	}
	return data, nil
}

func tsvConfidence(data []byte) (float64, error) {
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 8192), 1<<20)
	var total, count int
	for scanner.Scan() {
		row := strings.SplitN(scanner.Text(), "\t", 12)
		if len(row) != 12 || row[0] != "5" || row[1] != "1" || strings.TrimSpace(row[11]) == "" {
			continue
		}
		if confidence, err := strconv.ParseFloat(row[10], 64); err == nil && confidence >= 0 && confidence <= 100 {
			// Tesseract's MeanTextConf truncates each word's confidence and
			// computes an integer mean before its client scales the result.
			total += int(confidence)
			count++
		}
	}
	if scanner.Err() != nil {
		return 0, ocr.ErrFailed
	}
	if count == 0 {
		return 0, nil
	}
	return float64(total/count) / 100, nil
}
