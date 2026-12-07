// Package minimax supplies MiniMax H3 generation and ordered reference edits.
package minimax

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/aiimage/internal/imagewire"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultModel       = "MiniMax-H3-Image"
	HighspeedModel     = "MiniMax-H3-Image-Highspeed"
	MaxReferenceImages = 16
	maxTotalImageBytes = 30 << 20
)

type Config struct {
	APIKey, BaseURL, DefaultModel string
	DisablePromptEnhanced         bool
	Timeout                       time.Duration
	Client                        httpclient.Client
	OnPartial                     func(failed int)
}

type Provider struct {
	config    Config
	transport vendorwire.Transport
}

var _ aiimage.Provider = (*Provider)(nil)
var _ aiimage.Editor = (*Provider)(nil)

type Failure struct {
	Status int
	Code   string
	Cause  error
}

func (e *Failure) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("MiniMax Images: %s (%d %s)", e.Cause, e.Status, e.Code)
	}
	return fmt.Sprintf("MiniMax Images: %s (%d)", e.Cause, e.Status)
}

func (e *Failure) Unwrap() error { return e.Cause }

func New(cfg Config) (*Provider, error) {
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv("MINIMAX_API_KEY")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("MINIMAX_BASE_URL")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://api.minimax.io"
	}
	cfg.BaseURL = strings.TrimSuffix(strings.TrimRight(cfg.BaseURL, "/"), "/v1")
	if cfg.DefaultModel == "" {
		cfg.DefaultModel = os.Getenv("MINIMAX_IMAGE_MODEL")
	}
	if cfg.DefaultModel == "" {
		cfg.DefaultModel = DefaultModel
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 610 * time.Second
	}
	transport, err := imagewire.Transport(cfg.BaseURL, cfg.Timeout, cfg.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{cfg, transport}, nil
}

func (*Provider) Name() string { return "minimax" }

type reference struct {
	URL string `json:"image_url"`
}

type request struct {
	Model    string      `json:"model"`
	Prompt   string      `json:"prompt"`
	N        int         `json:"n"`
	Size     string      `json:"size,omitempty"`
	Response string      `json:"response_format,omitempty"`
	Enhance  bool        `json:"disable_prompt_enhanced,omitempty"`
	Images   []reference `json:"images,omitempty"`
}

func (p *Provider) params(model, prompt, size string, n int, format aiimage.ResponseFormat) (request, error) {
	if model == "" {
		model = p.config.DefaultModel
	}
	if (model != DefaultModel && model != HighspeedModel) || !imagewire.ValidPrompt(prompt) || n < 0 || n > 10 || !imagewire.ValidResponseFormat(format) {
		return request{}, &Failure{Status: 400, Cause: aiimage.ErrInput}
	}
	size = strings.TrimSpace(size)
	if size == "auto" {
		size = ""
	}
	if size != "" {
		if _, _, ok := imagewire.Dimensions(size); !ok {
			return request{}, &Failure{Status: 400, Cause: aiimage.ErrInput}
		}
	}
	value := request{Model: model, Prompt: prompt, N: max(1, n), Size: size, Enhance: p.config.DisablePromptEnhanced}
	if format == aiimage.Base64 {
		value.Response = "b64_json"
	}
	return value, nil
}

func (p *Provider) Generate(ctx context.Context, input aiimage.Generate) (aiimage.Result, error) {
	value, err := p.params(input.Model, input.Prompt, input.Size, input.N, input.ResponseFormat)
	if err != nil {
		return aiimage.Result{}, err
	}
	return p.send(ctx, "/v1/images/generations", value)
}

func (p *Provider) Edit(ctx context.Context, input aiimage.Edit) (aiimage.Result, error) {
	if input.Mask != nil || len(input.Images) >= MaxReferenceImages {
		return aiimage.Result{}, &Failure{Status: 400, Cause: aiimage.ErrInput}
	}
	value, err := p.params(input.Model, input.Prompt, input.Size, input.N, input.ResponseFormat)
	if err != nil {
		return aiimage.Result{}, err
	}
	total := 0
	for _, image := range append([]aiimage.Reference{input.Image}, input.Images...) {
		if image.URL != "" {
			if len(image.Data) > 0 || image.Base64 != "" || !imagewire.PublicHTTPS(image.URL) {
				return aiimage.Result{}, &Failure{Status: 400, Cause: aiimage.ErrInput}
			}
			value.Images = append(value.Images, reference{URL: image.URL})
			continue
		}
		data, mime, err := imagewire.Decode(image)
		total += len(data)
		if err != nil || total > maxTotalImageBytes {
			return aiimage.Result{}, &Failure{Status: 400, Cause: aiimage.ErrInput}
		}
		value.Images = append(value.Images, reference{URL: "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data)})
	}
	return p.send(ctx, "/v1/images/edits", value)
}

func (p *Provider) send(ctx context.Context, path string, body request) (aiimage.Result, error) {
	if strings.TrimSpace(p.config.APIKey) == "" {
		return aiimage.Result{}, &Failure{Status: 401, Cause: aiimage.ErrCredentials}
	}
	var wire struct {
		Data  []imagewire.WireImage `json:"data"`
		Error struct {
			Code any    `json:"code"`
			Type string `json:"type"`
		} `json:"error"`
	}
	response, err := p.transport.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: path, Body: body,
		Header: http.Header{"Authorization": {"Bearer " + p.config.APIKey}, "Content-Type": {"application/json"}, "Accept": {"application/json"}}})
	if ctx.Err() != nil {
		return aiimage.Result{}, ctx.Err()
	}
	decodeErr := json.Unmarshal(response.Body, &wire)
	if err != nil {
		return aiimage.Result{}, &Failure{Status: response.Status, Code: codeOf(wire.Error.Code, wire.Error.Type), Cause: aiimage.ErrUpstream}
	}
	if decodeErr != nil {
		return aiimage.Result{}, &Failure{Status: 502, Cause: aiimage.ErrUpstream}
	}
	result, err := imagewire.Images(body.Model, wire.Data)
	if err != nil {
		var code string
		for _, item := range wire.Data {
			if item.Error != nil {
				code = codeOf(item.Error.Code, "")
				break
			}
		}
		return aiimage.Result{}, &Failure{Status: 502, Code: code, Cause: err}
	}
	if p.config.OnPartial != nil && body.N > len(result.Images) {
		p.config.OnPartial(body.N - len(result.Images))
	}
	return result, nil
}

func codeOf(raw any, fallback string) string {
	code := fallback
	switch value := raw.(type) {
	case string:
		code = value
	case float64:
		code = strconv.FormatFloat(value, 'f', -1, 64)
	}
	if len(code) > 64 || strings.IndexFunc(code, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-' || r == '.')
	}) >= 0 {
		return ""
	}
	return code
}
