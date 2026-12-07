// Package openai supplies OpenAI Images generation and multipart edits.
package openai

import (
	"bytes"
	"context"
	"errors"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/aiimage/internal/imagewire"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey, BaseURL, DefaultModel string
	DefaultSize, DefaultQuality   string
	Timeout                       time.Duration
	Client                        httpclient.Client
}

type Provider struct {
	config    Config
	transport vendorwire.Transport
}

var _ aiimage.Provider = (*Provider)(nil)
var _ aiimage.Editor = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv("OPENAI_API_KEY")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("OPENAI_BASE_URL")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://api.openai.com"
	}
	cfg.BaseURL = strings.TrimSuffix(strings.TrimRight(cfg.BaseURL, "/"), "/v1")
	if cfg.DefaultModel == "" {
		cfg.DefaultModel = "gpt-image-1"
	}
	if cfg.DefaultSize == "" {
		cfg.DefaultSize = "1024x1024"
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 2 * time.Minute
	}
	transport, err := imagewire.Transport(cfg.BaseURL, cfg.Timeout, cfg.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{cfg, transport}, nil
}

func (*Provider) Name() string { return "openai" }

func (p *Provider) Generate(ctx context.Context, input aiimage.Generate) (aiimage.Result, error) {
	model := input.Model
	if model == "" {
		model = p.config.DefaultModel
	}
	if !imagewire.ValidPrompt(input.Prompt) || !validCount(model, input.N) || !imagewire.ValidResponseFormat(input.ResponseFormat) {
		return aiimage.Result{}, aiimage.ErrInput
	}
	size, quality := input.Size, input.Quality
	if size == "" {
		size = p.config.DefaultSize
	}
	if quality == "" {
		quality = p.config.DefaultQuality
	}
	body := struct {
		Model    string `json:"model"`
		Prompt   string `json:"prompt"`
		N        int    `json:"n"`
		Size     string `json:"size"`
		Quality  string `json:"quality,omitempty"`
		Output   string `json:"output_format,omitempty"`
		Response string `json:"response_format,omitempty"`
	}{Model: model, Prompt: input.Prompt, N: max(input.N, 1), Size: normalizeSize(size, model), Quality: quality}
	if strings.HasPrefix(model, "gpt-image") {
		body.Output = "png"
	} else if input.ResponseFormat == aiimage.Base64 {
		body.Response = "b64_json"
	}
	return p.request(ctx, model, "/v1/images/generations", "application/json", body)
}

func (p *Provider) Edit(ctx context.Context, input aiimage.Edit) (aiimage.Result, error) {
	model := input.Model
	if model == "" {
		model = p.config.DefaultModel
	}
	if !imagewire.ValidPrompt(input.Prompt) || !validCount(model, input.N) || !imagewire.ValidResponseFormat(input.ResponseFormat) || len(input.Images) > 0 {
		return aiimage.Result{}, aiimage.ErrInput
	}
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	fields := [][2]string{{"model", model}, {"prompt", input.Prompt}}
	if input.N != 0 {
		fields = append(fields, [2]string{"n", strconv.Itoa(input.N)})
	}
	if input.Size != "" {
		fields = append(fields, [2]string{"size", normalizeSize(input.Size, model)})
	}
	for _, field := range fields {
		if err := form.WriteField(field[0], field[1]); err != nil {
			return aiimage.Result{}, err
		}
	}
	if err := addImage(form, "image", input.Image); err != nil {
		return aiimage.Result{}, err
	}
	if input.Mask != nil {
		if err := addImage(form, "mask", *input.Mask); err != nil {
			return aiimage.Result{}, err
		}
	}
	if err := form.Close(); err != nil {
		return aiimage.Result{}, err
	}
	return p.request(ctx, model, "/v1/images/edits", form.FormDataContentType(), body.Bytes())
}

func addImage(form *multipart.Writer, name string, reference aiimage.Reference) error {
	data, mime, err := imagewire.Decode(reference)
	if err != nil || name == "mask" && mime != "image/png" {
		return aiimage.ErrInput
	}
	part, err := form.CreatePart(textproto.MIMEHeader{"Content-Disposition": {`form-data; name="` + name + `"; filename="` + name + `.` + strings.TrimPrefix(mime, "image/") + `"`},
		"Content-Type": {mime}})
	if err != nil {
		return err
	}
	_, err = part.Write(data)
	return err
}

func (p *Provider) request(ctx context.Context, model, path, mime string, body any) (aiimage.Result, error) {
	if p.config.APIKey == "" {
		return aiimage.Result{}, aiimage.ErrCredentials
	}
	wire, err := vendorwire.RequestJSON[struct{ Data []imagewire.WireImage }](ctx, p.transport, httpclient.Request{
		Method: http.MethodPost, URL: path, Body: body,
		Header: http.Header{"Authorization": {"Bearer " + p.config.APIKey}, "Content-Type": {mime}, "Accept": {"application/json"}},
	}, 4, func(response httpclient.Response) bool {
		return response.Status == 429 || response.Status == 503 || response.Status == 529
	})
	if err != nil {
		var failure *vendorwire.Failure
		if errors.As(err, &failure) {
			return aiimage.Result{}, &vendorwire.Failure{Status: failure.Status, Cause: aiimage.ErrUpstream}
		}
		return aiimage.Result{}, err
	}
	return imagewire.Images(model, wire.Data)
}

func validCount(model string, n int) bool {
	return n >= 0 && n <= 10 && (!strings.HasPrefix(model, "dall-e-3") || n <= 1)
}

func normalizeSize(size, model string) string {
	var wide, tall string
	switch {
	case strings.HasPrefix(model, "gpt-image"):
		if size == "auto" {
			return size
		}
		wide, tall = "1536x1024", "1024x1536"
	case strings.HasPrefix(model, "dall-e-3"):
		wide, tall = "1792x1024", "1024x1792"
	default:
		return size
	}
	w, h, ok := imagewire.Dimensions(size)
	if !ok || w == h {
		return "1024x1024"
	}
	if w > h {
		return wide
	}
	return tall
}
