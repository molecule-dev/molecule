// Package vllmomni implements the self-hosted OpenAI-compatible Images protocol.
package vllmomni

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"mime"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/aiimage/internal/imagewire"
	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const (
	QwenImage21      = "Qwen/Qwen-Image-2.1"
	MiniMaxH3Image   = "MiniMaxAI/MiniMax-H3-Image"
	MiniMaxH3Default = "4096x4096"
	MiniMaxH3Steps   = 6
	MiniMaxH3CFG     = 1
	QwenEditLimit    = 10
	MiniMaxEditLimit = 16
	DefaultTimeout   = 5 * time.Minute
)

type Config struct {
	APIKey       string `json:"-"`
	BaseURL      string `json:"-"`
	DefaultModel string
	Timeout      time.Duration
	Client       httpclient.Client `json:"-"`
	Secrets      *secrets.Service  `json:"-"`
}

func (Config) String() string     { return "vLLM-Omni image configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct{ config Config }

var (
	_ aiimage.Provider         = (*Provider)(nil)
	_ aiimage.DetailedProvider = (*Provider)(nil)
	_ aiimage.Editor           = (*Provider)(nil)
	_ aiimage.Transformer      = (*Provider)(nil)
)

func New(config Config) *Provider { return &Provider{config: config} }

// Default resolves the environment when the provider is used.
func Default() *Provider { return New(Config{}) }

func (*Provider) Name() string { return "vllm-omni" }

func (*Provider) String() string     { return "vLLM-Omni image provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) resolve(model string) (Config, error) {
	out := p.config
	if out.BaseURL == "" {
		out.BaseURL = os.Getenv("VLLM_OMNI_BASE_URL")
	}
	out.BaseURL = strings.TrimSuffix(strings.TrimRight(strings.TrimSpace(out.BaseURL), "/"), "/v1")
	if out.BaseURL == "" {
		service := out.Secrets
		if service == nil {
			service = secrets.New(nil)
		}
		return Config{}, service.NotConfigured("VLLM_OMNI_BASE_URL", "vLLM-Omni image generation")
	}
	base, err := url.Parse(out.BaseURL)
	if err != nil || base.Hostname() == "" || base.User != nil || base.Fragment != "" || base.RawQuery != "" || base.ForceQuery ||
		base.Scheme != "http" && base.Scheme != "https" {
		return Config{}, aiimage.ErrInput
	}
	if out.APIKey == "" {
		out.APIKey = os.Getenv("VLLM_OMNI_API_KEY")
	}
	if model != "" {
		out.DefaultModel = model
	} else if out.DefaultModel == "" {
		out.DefaultModel = os.Getenv("VLLM_OMNI_MODEL")
		if out.DefaultModel == "" {
			out.DefaultModel = QwenImage21
		}
	}
	if out.Timeout == 0 {
		out.Timeout = DefaultTimeout
	}
	if out.Timeout < 0 {
		return Config{}, aiimage.ErrInput
	}
	if out.Client == nil {
		var err error
		out.Client, err = nethttp.New(nethttp.Config{BaseURL: out.BaseURL, Timeout: out.Timeout, RejectRedirects: true, MaxResponseBytes: 64 << 20})
		if err != nil {
			return Config{}, err
		}
	}
	return out, nil
}

func (p *Provider) Generate(ctx context.Context, input aiimage.Generate) (aiimage.Result, error) {
	cfg, err := p.resolve(input.Model)
	if err != nil {
		return aiimage.Result{}, err
	}
	payload, err := generation(cfg.DefaultModel, input.Prompt, input.Size, input.N)
	if err != nil {
		return aiimage.Result{}, err
	}
	return call(ctx, cfg, "/v1/images/generations", "application/json", payload, aiimage.PNG, nil)
}

func (p *Provider) GenerateImage(ctx context.Context, input aiimage.GenerateDetailed) (aiimage.Result, error) {
	cfg, err := p.resolve(input.Model)
	if err != nil {
		return aiimage.Result{}, err
	}
	model := cfg.DefaultModel
	fields, err := diffusion(model, input, "true_cfg_scale", false)
	if err != nil {
		return aiimage.Result{}, err
	}
	payload, err := generation(model, input.Prompt, requestedSize(model, input), input.Count)
	if err != nil {
		return aiimage.Result{}, err
	}
	for name, value := range fields {
		payload[name] = value
	}
	return call(ctx, cfg, "/v1/images/generations", "application/json", payload, aiimage.PNG, input.Seed)
}

func (p *Provider) Edit(ctx context.Context, input aiimage.Edit) (aiimage.Result, error) {
	cfg, err := p.resolve(input.Model)
	if err != nil {
		return aiimage.Result{}, err
	}
	model := cfg.DefaultModel
	if IsMiniMaxH3Image(model) && input.Mask != nil {
		return aiimage.Result{}, aiimage.ErrInput
	}
	limit := MiniMaxEditLimit
	if IsQwenImage21(model) {
		limit = QwenEditLimit
	}
	if len(input.Images) >= limit {
		return aiimage.Result{}, aiimage.ErrInput
	}
	fields, err := generation(model, input.Prompt, input.Size, input.N)
	if err != nil {
		return aiimage.Result{}, err
	}
	if input.N == 0 {
		delete(fields, "n")
	}
	return multipartEdit(ctx, cfg, fields, append([]aiimage.Reference{input.Image}, input.Images...), input.Mask, aiimage.PNG, nil, true)
}

func (p *Provider) ImageToImage(ctx context.Context, input aiimage.Transform) (aiimage.Result, error) {
	cfg, err := p.resolve(input.Model)
	if err != nil {
		return aiimage.Result{}, err
	}
	model := cfg.DefaultModel
	fields, err := diffusion(model, input.GenerateDetailed, "guidance_scale", true)
	if err != nil {
		return aiimage.Result{}, err
	}
	payload, err := generation(model, input.Prompt, requestedSize(model, input.GenerateDetailed), input.Count)
	if err != nil {
		return aiimage.Result{}, err
	}
	if input.Count == 0 {
		delete(payload, "n")
	}
	for name, value := range fields {
		payload[name] = value
	}
	format := input.OutputFormat
	if format == "" {
		format = aiimage.PNG
	}
	return multipartEdit(ctx, cfg, payload, []aiimage.Reference{input.Image}, nil, format, input.Seed, false)
}

func generation(model, prompt, size string, count int) (map[string]any, error) {
	if !imagewire.ValidPrompt(prompt) || count < 0 || count > 10 || len(size) > 40 {
		return nil, aiimage.ErrInput
	}
	fields := map[string]any{"model": model, "prompt": prompt, "n": max(1, count), "response_format": "b64_json"}
	if size == "" && IsMiniMaxH3Image(model) {
		size = MiniMaxH3Default
	}
	if size != "" {
		fields["size"] = NativeSize(model, size)
	}
	return fields, nil
}

func diffusion(model string, input aiimage.GenerateDetailed, cfgField string, transform bool) (map[string]any, error) {
	if input.Steps < 0 || input.Steps > 200 || input.GuidanceScale != nil &&
		(*input.GuidanceScale < 0 || *input.GuidanceScale > 50 || math.IsNaN(*input.GuidanceScale)) ||
		len(input.NegativePrompt) > 64<<10 || input.Width < 0 || input.Width > 32768 || input.Height < 0 || input.Height > 32768 {
		return nil, aiimage.ErrInput
	}
	fields := make(map[string]any)
	if input.Seed != nil {
		fields["seed"] = *input.Seed
	}
	if IsMiniMaxH3Image(model) {
		if input.Steps != 0 && input.Steps != MiniMaxH3Steps || input.GuidanceScale != nil && *input.GuidanceScale != MiniMaxH3CFG ||
			input.NegativePrompt != "" || input.OutputFormat != "" && input.OutputFormat != aiimage.PNG {
			return nil, aiimage.ErrInput
		}
		return fields, nil
	}
	if input.NegativePrompt != "" {
		fields["negative_prompt"] = input.NegativePrompt
	}
	if input.Steps != 0 {
		fields["num_inference_steps"] = input.Steps
	}
	if input.GuidanceScale != nil {
		fields[cfgField] = *input.GuidanceScale
	}
	if transform && input.OutputFormat != "" {
		if input.OutputFormat != aiimage.PNG && input.OutputFormat != aiimage.JPEG && input.OutputFormat != aiimage.WebP {
			return nil, aiimage.ErrInput
		}
		fields["output_format"] = input.OutputFormat
	}
	return fields, nil
}

func multipartEdit(ctx context.Context, cfg Config, fields map[string]any, images []aiimage.Reference, mask *aiimage.Reference,
	format aiimage.OutputFormat, seed *int64, indexed bool) (aiimage.Result, error) {
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	for name, value := range fields {
		if err := form.WriteField(name, fmt.Sprint(value)); err != nil {
			return aiimage.Result{}, err
		}
	}
	for i, ref := range images {
		filename := "image"
		if indexed {
			filename += "-" + strconv.Itoa(i)
		}
		if err := addImage(form, "image", filename, ref); err != nil {
			return aiimage.Result{}, err
		}
		if body.Len() > 32<<20 {
			return aiimage.Result{}, aiimage.ErrInput
		}
	}
	if mask != nil {
		if err := addImage(form, "mask_image", "mask", *mask); err != nil {
			return aiimage.Result{}, err
		}
		if body.Len() > 32<<20 {
			return aiimage.Result{}, aiimage.ErrInput
		}
	}
	if err := form.Close(); err != nil {
		return aiimage.Result{}, err
	}
	return call(ctx, cfg, "/v1/images/edits", form.FormDataContentType(), body.Bytes(), format, seed)
}

func addImage(form *multipart.Writer, field, filename string, reference aiimage.Reference) error {
	if strings.HasPrefix(reference.Base64, "data:") {
		metadata, payload, found := strings.Cut(reference.Base64, ",")
		if !found || !strings.HasPrefix(metadata, "data:image/") || !strings.HasSuffix(metadata, ";base64") {
			return aiimage.ErrInput
		}
		reference.Base64 = payload
	}
	data, kind, err := imagewire.Decode(reference)
	if err != nil {
		return err
	}
	extension := strings.TrimPrefix(kind, "image/")
	switch extension {
	case "jpeg":
		extension = "jpg"
	case "png", "webp":
	default:
		return aiimage.ErrInput
	}
	disposition := mime.FormatMediaType("form-data", map[string]string{"name": field, "filename": filename + "." + extension})
	part, err := form.CreatePart(textproto.MIMEHeader{"Content-Disposition": {disposition}, "Content-Type": {kind}})
	if err != nil {
		return err
	}
	_, err = part.Write(data)
	return err
}

type Failure struct {
	Status int
	Code   string
}

func (e *Failure) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("vLLM-Omni Images: HTTP %d (%s)", e.Status, e.Code)
	}
	return fmt.Sprintf("vLLM-Omni Images: HTTP %d", e.Status)
}

func (*Failure) Unwrap() error { return aiimage.ErrUpstream }

func call(ctx context.Context, cfg Config, path, mime string, body any, format aiimage.OutputFormat, seed *int64) (aiimage.Result, error) {
	header := http.Header{"Content-Type": {mime}, "Accept": {"application/json"}}
	if cfg.APIKey != "" {
		header.Set("Authorization", "Bearer "+cfg.APIKey)
	}
	response, err := cfg.Client.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: cfg.BaseURL + path, Header: header,
		Body: body, Timeout: cfg.Timeout})
	if ctx.Err() != nil {
		return aiimage.Result{}, ctx.Err()
	}
	if err != nil || response.Status < 200 || response.Status >= 300 {
		code := upstreamCode(response.Body)
		if cfg.APIKey != "" && strings.Contains(code, cfg.APIKey) {
			code = ""
		}
		return aiimage.Result{}, &Failure{Status: response.Status, Code: code}
	}
	var wire struct{ Data []imagewire.WireImage }
	if err := json.Unmarshal(response.Body, &wire); err != nil || len(wire.Data) > 10 {
		return aiimage.Result{}, &Failure{Status: http.StatusBadGateway}
	}
	result, err := imagewire.Images(cfg.DefaultModel, wire.Data)
	if err != nil {
		return aiimage.Result{}, err
	}
	for i := range result.Images {
		result.Images[i].MIMEType = "image/" + string(format)
		if seed != nil {
			used := *seed
			result.Images[i].Seed = &used
		}
	}
	return result, nil
}

func upstreamCode(data []byte) string {
	var body struct {
		Error struct {
			Code any
			Type string
		}
	}
	if json.Unmarshal(data, &body) != nil {
		return ""
	}
	code := body.Error.Type
	switch raw := body.Error.Code.(type) {
	case string:
		code = raw
	case float64:
		code = strconv.FormatFloat(raw, 'f', -1, 64)
	}
	if len(code) > 64 || strings.IndexFunc(code, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-' || r == '.')
	}) >= 0 {
		return ""
	}
	return code
}

type nativeSize struct{ ratio, size string }

var qwenSizes = []nativeSize{
	{"1:1", "2048x2048"}, {"4:3", "2400x1792"}, {"3:4", "1792x2400"}, {"3:2", "2528x1696"},
	{"2:3", "1696x2528"}, {"16:9", "2752x1536"}, {"9:16", "1536x2752"},
}
var miniMaxSizes = []nativeSize{
	{"1:1", MiniMaxH3Default}, {"4:3", "4736x3552"}, {"3:4", "3552x4736"}, {"3:2", "5024x3360"},
	{"2:3", "3360x5024"}, {"16:9", "5472x3072"}, {"9:16", "3072x5472"}, {"21:9", "6272x2688"},
}

// IsQwenImage21 identifies the Qwen model independently of its organization prefix.
func IsQwenImage21(model string) bool {
	return strings.HasSuffix(strings.ToLower(model), "qwen-image-2.1")
}

// IsMiniMaxH3Image identifies the MiniMax checkpoint and its compatible variants.
func IsMiniMaxH3Image(model string) bool {
	return strings.Contains(strings.ToLower(model), "minimax-h3-image")
}

func grid(model string) []nativeSize {
	if IsQwenImage21(model) {
		return qwenSizes
	}
	if IsMiniMaxH3Image(model) {
		return miniMaxSizes
	}
	return nil
}

// QwenNativeSizes returns an independent copy of the supported aspect-ratio grid.
func QwenNativeSizes() map[string]string { return copySizes(qwenSizes) }

// MiniMaxNativeSizes returns an independent copy of the H3 Image aspect-ratio grid.
func MiniMaxNativeSizes() map[string]string { return copySizes(miniMaxSizes) }

func copySizes(table []nativeSize) map[string]string {
	sizes := make(map[string]string, len(table))
	for _, entry := range table {
		sizes[entry.ratio] = entry.size
	}
	return sizes
}

// NearestQwenImage21Size snaps dimensions to the model's supported sizes.
func NearestQwenImage21Size(size string) string { return NativeSize(QwenImage21, size) }

// NearestMiniMaxH3ImageSize snaps dimensions to the H3 Image grid.
func NearestMiniMaxH3ImageSize(size string) string { return NativeSize(MiniMaxH3Image, size) }

// NativeSize selects the closest native aspect ratio for a recognized model.
func NativeSize(model, size string) string {
	table := grid(model)
	w, h, ok := imagewire.Dimensions(strings.TrimFunc(size, validation.JavaScriptWhitespace))
	if !ok || len(table) == 0 {
		return size
	}
	target := math.Log(float64(w) / float64(h))
	closest, distance := table[0].size, math.Inf(1)
	for _, entry := range table {
		cw, ch, _ := imagewire.Dimensions(entry.size)
		delta := math.Abs(math.Log(float64(cw)/float64(ch)) - target)
		if delta < distance {
			closest, distance = entry.size, delta
		}
	}
	return closest
}

func requestedSize(model string, input aiimage.GenerateDetailed) string {
	if input.Width > 0 && input.Height > 0 {
		return fmt.Sprintf("%dx%d", input.Width, input.Height)
	}
	ratio := strings.TrimSpace(input.AspectRatio)
	table := grid(model)
	for _, entry := range table {
		if entry.ratio == ratio {
			return entry.size
		}
	}
	if value := strings.Replace(ratio, ":", "x", 1); len(table) > 0 && value != ratio {
		if _, _, valid := imagewire.Dimensions(value); valid {
			return NativeSize(model, value)
		}
	}
	return ""
}

// TransparentPrompt requests transparent output from Qwen-Image-2.1.
func TransparentPrompt(description string) string {
	return "This is an RGBA image with transparency. " + strings.TrimRight(strings.TrimFunc(description, validation.JavaScriptWhitespace), ".") +
		". The image has alpha channel and the background is transparent."
}
