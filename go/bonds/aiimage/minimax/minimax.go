// Package minimax supplies MiniMax H3 generation and ordered reference edits.
package minimax

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/aiimage/internal/imagewire"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/minimaxwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultModel       = "MiniMax-H3-Image"
	HighspeedModel     = "MiniMax-H3-Image-Highspeed"
	MaxReferenceImages = 16
	maxTotalImageBytes = 30 << 20
)

type Config struct {
	APIKey                string `json:"-"`
	BaseURL               string `json:"-"`
	DefaultModel          string
	DisablePromptEnhanced bool
	Timeout               time.Duration
	Client                httpclient.Client `json:"-"`
	OnPartial             func(failed int)  `json:"-"`
}

func (Config) String() string     { return "MiniMax image generation configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the MiniMax API credential and optional deployment settings.
func SecretDefinitions() []secrets.Definition {
	optional := false
	return []secrets.Definition{
		minimaxwire.KeyDefinition(),
		minimaxwire.BaseURLDefinition(),
		{
			Key:         "MINIMAX_IMAGE_MODEL",
			Description: "MiniMax image model id — One of MiniMax-H3-Image, MiniMax-H3-Image-Highspeed. Defaults to MiniMax-H3-Image.",
			HelpURL:     "https://platform.minimax.io/docs/guides/image-generation",
			Required:    &optional,
			Example:     DefaultModel,
		},
	}
}

type Provider struct {
	config    Config
	baseURL   string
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
	if cfg.Timeout == 0 {
		cfg.Timeout = 610 * time.Second
	}
	baseURL, _ := cfg.endpoint()
	transport, err := imagewire.Transport(baseURL, cfg.Timeout, cfg.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{cfg, baseURL, transport}, nil
}

func (c Config) endpoint() (string, string) {
	deployment := normalizeBaseURL(os.Getenv(minimaxwire.BaseURLEnv))
	if deployment == "" {
		deployment = minimaxwire.BaseURL
	}
	return vendorwire.ScopedAPIKey(normalizeBaseURL(c.BaseURL), deployment, c.APIKey, minimaxwire.APIKeyEnv, c.Client != nil)
}

func normalizeBaseURL(raw string) string {
	return strings.TrimSuffix(strings.TrimRight(strings.TrimSpace(raw), "/"), "/v1")
}

func (*Provider) Name() string       { return "minimax" }
func (*Provider) String() string     { return "MiniMax image generation provider" }
func (p *Provider) GoString() string { return p.String() }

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
	if model == "" {
		model = os.Getenv("MINIMAX_IMAGE_MODEL")
	}
	if model == "" {
		model = DefaultModel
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
		address, size, err := referenceURL(image)
		total += size
		if err != nil || total > maxTotalImageBytes {
			return aiimage.Result{}, &Failure{Status: 400, Cause: aiimage.ErrInput}
		}
		value.Images = append(value.Images, reference{URL: address})
	}
	return p.send(ctx, "/v1/images/edits", value)
}

var fileID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$`)

func referenceURL(image aiimage.Reference) (string, int, error) {
	var declared string
	if image.URL != "" {
		if len(image.Data) > 0 || image.Base64 != "" {
			return "", 0, aiimage.ErrInput
		}
		address := strings.TrimSpace(image.URL)
		if id, ok := strings.CutPrefix(address, "mm_file://"); ok && fileID.MatchString(id) || imagewire.PublicHTTPS(address) {
			return address, 0, nil
		}
		mediaType, encoded, ok := strings.Cut(address, ";base64,")
		declared = strings.TrimPrefix(mediaType, "data:")
		if !ok || declared == "" || declared == mediaType {
			return "", 0, aiimage.ErrInput
		}
		image = aiimage.Reference{Base64: encoded}
	}
	data, mime, err := imagewire.Decode(image)
	if err != nil || declared != "" && mime != declared {
		return "", 0, aiimage.ErrInput
	}
	return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data), len(data), nil
}

func (p *Provider) send(ctx context.Context, path string, body request) (aiimage.Result, error) {
	baseURL, key := p.config.endpoint()
	key = strings.TrimSpace(key)
	if key == "" {
		return aiimage.Result{}, &Failure{Status: 401, Cause: errors.Join(minimaxwire.MissingKey("MiniMax image generation"), aiimage.ErrCredentials)}
	}
	if strings.ContainsAny(key, "\r\n\x00") {
		return aiimage.Result{}, &Failure{Status: 400, Cause: aiimage.ErrInput}
	}
	transport := p.transport
	if baseURL != p.baseURL {
		var err error
		transport, err = imagewire.Transport(baseURL, p.config.Timeout, p.config.Client)
		if err != nil {
			return aiimage.Result{}, &Failure{Status: 400, Cause: aiimage.ErrInput}
		}
	}
	var wire struct {
		Data  []imagewire.WireImage `json:"data"`
		Error struct {
			Code any    `json:"code"`
			Type string `json:"type"`
		} `json:"error"`
	}
	response, err := transport.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: path, Body: body,
		Header: http.Header{"Authorization": {"Bearer " + key}, "Content-Type": {"application/json"}, "Accept": {"application/json"}}})
	if ctx.Err() != nil {
		return aiimage.Result{}, ctx.Err()
	}
	decodeErr := json.Unmarshal(response.Body, &wire)
	if err != nil {
		return aiimage.Result{}, &Failure{Status: response.Status, Code: codeOf(wire.Error.Code, wire.Error.Type, key), Cause: aiimage.ErrUpstream}
	}
	if decodeErr != nil {
		return aiimage.Result{}, &Failure{Status: 502, Cause: aiimage.ErrUpstream}
	}
	result, err := imagewire.Images(body.Model, wire.Data)
	if err != nil {
		var code string
		for _, item := range wire.Data {
			if item.Error != nil {
				code = codeOf(item.Error.Code, "", key)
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

func codeOf(raw any, fallback, key string) string {
	code := fallback
	switch value := raw.(type) {
	case string:
		code = value
	case float64:
		code = strconv.FormatFloat(value, 'f', -1, 64)
	}
	if len(code) > 64 || strings.Contains(code, key) || strings.IndexFunc(code, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-' || r == '.')
	}) >= 0 {
		return ""
	}
	return code
}
