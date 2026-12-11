package tesseract

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/ocr"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const maxTrainedDataBytes = 64 << 20

// TrainedDataConfig selects the directory or HTTPS mirror for language models.
// CacheDir must be owned by the application. Sources provide gzip files by default.
type TrainedDataConfig struct {
	Source     string
	CacheDir   string
	Compressed *bool
}

type trainedData struct {
	directory  string
	mirror     *url.URL
	cache      string
	suffix     string
	client     httpclient.Client
	prepareOne chan struct{}
}

func openTrainedData(config *TrainedDataConfig, installed string) (*trainedData, error) {
	if config == nil {
		return nil, nil
	}
	if installed != "" || config.Source == "" || !filepath.IsAbs(config.CacheDir) {
		return nil, ocr.ErrInput
	}
	data := &trainedData{suffix: ".traineddata.gz", prepareOne: make(chan struct{}, 1)}
	if config.Compressed != nil && !*config.Compressed {
		data.suffix = ".traineddata"
	}
	source := config.Source
	if strings.HasPrefix(source, "file:") {
		file, err := url.Parse(source)
		if err != nil || file.Host != "" || file.User != nil || file.RawQuery != "" || file.ForceQuery || file.Fragment != "" || !filepath.IsAbs(file.Path) {
			return nil, ocr.ErrInput
		}
		source = file.Path
	}
	if filepath.IsAbs(source) {
		data.directory = filepath.Clean(source)
		source = data.directory
	} else {
		mirror, err := url.Parse(source)
		if err != nil || mirror.Host == "" || mirror.User != nil || mirror.RawQuery != "" || mirror.ForceQuery || mirror.Fragment != "" {
			return nil, ocr.ErrInput
		}
		if _, err := vendorwire.NewEndpointWithoutRedirects(mirror.String(), time.Minute, nil); err != nil {
			return nil, ocr.ErrInput
		}
		client, err := nethttp.New(nethttp.Config{Timeout: time.Minute, MaxResponseBytes: maxTrainedDataBytes, RejectRedirects: true})
		if err != nil {
			return nil, ocr.ErrProvider
		}
		data.mirror, data.client = mirror, client
		source = mirror.String()
	}
	identity := sha256.Sum256([]byte(source + "\x00" + data.suffix))
	data.cache = filepath.Join(config.CacheDir, hex.EncodeToString(identity[:]))
	return data, nil
}

func (data *trainedData) prepare(ctx context.Context, languages string) error {
	select {
	case data.prepareOne <- struct{}{}:
		defer func() { <-data.prepareOne }()
	case <-ctx.Done():
		return ctx.Err()
	}
	for _, language := range strings.FieldsFunc(languages, func(char rune) bool { return char == '+' || char == '-' }) {
		if err := data.prepareLanguage(ctx, language); err != nil {
			return err
		}
	}
	return nil
}

func (data *trainedData) prepareLanguage(ctx context.Context, language string) error {
	target := filepath.Join(data.cache, language+".traineddata")
	if info, err := os.Lstat(target); err == nil {
		if info.Mode().IsRegular() && info.Size() > 0 && info.Size() <= maxTrainedDataBytes {
			return nil
		}
		return ocr.ErrProvider
	} else if !errors.Is(err, os.ErrNotExist) {
		return ocr.ErrProvider
	}
	input, err := data.open(ctx, language+data.suffix)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return ocr.ErrProvider
	}
	defer input.Close()
	var contents io.Reader = input
	if data.suffix == ".traineddata.gz" {
		compressed, err := gzip.NewReader(input)
		if err != nil {
			return ocr.ErrProvider
		}
		defer compressed.Close()
		contents = compressed
	}
	return cacheLanguage(data.cache, target, contents)
}

func (data *trainedData) open(ctx context.Context, name string) (io.ReadCloser, error) {
	if data.mirror == nil {
		return os.Open(filepath.Join(data.directory, name))
	}
	endpoint, err := vendorwire.NewEndpointWithoutRedirects(data.mirror.JoinPath(name).String(), time.Minute, data.client)
	if err != nil {
		return nil, err
	}
	response, err := endpoint.Do(ctx, httpclient.Request{Method: http.MethodGet})
	if err != nil {
		return nil, err
	}
	return io.NopCloser(bytes.NewReader(response.Body)), nil
}

func cacheLanguage(directory, target string, contents io.Reader) error {
	if err := os.MkdirAll(directory, 0700); err != nil {
		return ocr.ErrProvider
	}
	tmp, err := os.CreateTemp(directory, ".go-tessdata-")
	if err != nil {
		return ocr.ErrProvider
	}
	defer os.Remove(tmp.Name())
	size, readErr := io.Copy(tmp, io.LimitReader(contents, maxTrainedDataBytes+1))
	if err := errors.Join(readErr, tmp.Close()); err != nil || size == 0 || size > maxTrainedDataBytes {
		return ocr.ErrProvider
	}
	if err := os.Rename(tmp.Name(), target); err != nil {
		return ocr.ErrProvider
	}
	return nil
}
