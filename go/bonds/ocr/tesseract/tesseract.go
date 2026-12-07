// Package tesseract transcribes images using a local native Tesseract executable.
package tesseract

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/ocr"
)

const maxOutput = 8 << 20

var languageCode = regexp.MustCompile(`^[A-Za-z0-9_]+([+-][A-Za-z0-9_]+)*$`)

type Config struct {
	Binary, Language, TessdataDir string
	Timeout                       time.Duration
	Concurrency                   int
}

type Provider struct {
	config Config
	slots  chan struct{}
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
	return &Provider{config: config, slots: make(chan struct{}, config.Concurrency)}, nil
}

func (*Provider) Name() string { return "tesseract" }

// Dispose needs no action because each recognition owns its process.
func (*Provider) Dispose() error { return nil }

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
		input.MIMEType != "image/"+format && !(format == "jpeg" && input.MIMEType == "image/jpg") {
		return ocr.Result{}, ocr.ErrInput
	}
	ctx, cancel := context.WithTimeout(ctx, p.config.Timeout)
	defer cancel()
	select {
	case p.slots <- struct{}{}:
		defer func() { <-p.slots }()
	case <-ctx.Done():
		return ocr.Result{}, ctx.Err()
	}
	args := []string{"stdin", "stdout", "-l", language}
	if p.config.TessdataDir != "" {
		args = append(args, "--tessdata-dir", p.config.TessdataDir)
	}
	args = append(args, "tsv")
	cmd := exec.CommandContext(ctx, p.config.Binary, args...)
	cmd.Env = []string{"OMP_THREAD_LIMIT=1", "LANG=C.UTF-8"}
	cmd.Stdin = bytes.NewReader(input.Data)
	out := new(limitedBuffer)
	cmd.Stdout, cmd.Stderr = out, io.Discard
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ocr.Result{}, ctx.Err()
		}
		return ocr.Result{}, ocr.ErrFailed
	}
	return fromTSV(out.Bytes())
}

type limitedBuffer struct{ bytes.Buffer }

func (b *limitedBuffer) Write(value []byte) (int, error) {
	if len(value) > maxOutput-b.Len() {
		return 0, errors.New("tesseract: oversized subprocess output")
	}
	return b.Buffer.Write(value)
}

func fromTSV(data []byte) (ocr.Result, error) {
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 8192), 1<<20)
	var text strings.Builder
	var last string
	var total float64
	var count int
	for scanner.Scan() {
		row := strings.SplitN(scanner.Text(), "\t", 12)
		if len(row) != 12 || row[0] != "5" {
			continue
		}
		word := strings.TrimSpace(row[11])
		if word == "" {
			continue
		}
		line := strings.Join(row[1:5], "/")
		if text.Len() > 0 {
			if last != line {
				text.WriteByte('\n')
			} else {
				text.WriteByte(' ')
			}
		}
		text.WriteString(word)
		last = line
		if confidence, err := strconv.ParseFloat(row[10], 64); err == nil && confidence >= 0 && confidence <= 100 {
			total += confidence
			count++
		}
	}
	if scanner.Err() != nil {
		return ocr.Result{}, ocr.ErrFailed
	}
	var confidence *float64
	if count > 0 {
		value := total / float64(count) / 100
		confidence = &value
	}
	return ocr.SinglePage(text.String(), confidence), nil
}
