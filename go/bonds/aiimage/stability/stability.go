// Package stability implements Stable Image text generation, transformation, and upscaling.
package stability

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"math"
	"mime/multipart"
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

const imagePath = "/v2beta/stable-image"

type Config struct {
	APIKey, BaseURL, DefaultModel string
	Attempts                      int
	Timeout                       time.Duration
	Client                        httpclient.Client
}

type Provider struct {
	config Config
	wire   vendorwire.Transport
}

var (
	_ aiimage.Provider         = (*Provider)(nil)
	_ aiimage.DetailedProvider = (*Provider)(nil)
	_ aiimage.Transformer      = (*Provider)(nil)
	_ aiimage.Upscaler         = (*Provider)(nil)
)

func New(cfg Config) (*Provider, error) {
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv("STABILITY_API_KEY")
	}
	if strings.TrimSpace(cfg.APIKey) == "" {
		return nil, aiimage.ErrCredentials
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("STABILITY_BASE_URL")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://api.stability.ai"
	}
	if cfg.DefaultModel == "" {
		cfg.DefaultModel = "sd3.5-large"
	}
	if cfg.Attempts == 0 {
		cfg.Attempts = 4
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 2 * time.Minute
	}
	if cfg.Attempts < 1 || cfg.Attempts > 6 || !knownModel(cfg.DefaultModel) {
		return nil, aiimage.ErrInput
	}
	wire, err := imagewire.Transport(cfg.BaseURL, cfg.Timeout, cfg.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{cfg, wire}, nil
}

func (*Provider) Name() string { return "stability" }

func (p *Provider) Generate(ctx context.Context, input aiimage.Generate) (aiimage.Result, error) {
	detailed := aiimage.GenerateDetailed{Prompt: input.Prompt, Model: input.Model, Count: input.N}
	if input.Size != "" && input.Size != "auto" {
		w, h, ok := imagewire.Dimensions(input.Size)
		if !ok {
			return aiimage.Result{}, aiimage.ErrInput
		}
		detailed.Width, detailed.Height = w, h
	}
	return p.GenerateImage(ctx, detailed)
}

func (p *Provider) GenerateImage(ctx context.Context, input aiimage.GenerateDetailed) (aiimage.Result, error) {
	return p.generate(ctx, input, nil)
}

func (p *Provider) ImageToImage(ctx context.Context, input aiimage.Transform) (aiimage.Result, error) {
	if input.Strength != nil && !inRange(*input.Strength, 0, 1) {
		return aiimage.Result{}, aiimage.ErrInput
	}
	if input.Model != "" && !sd3Model(input.Model) || input.Model == "" && !sd3Model(p.config.DefaultModel) {
		return aiimage.Result{}, aiimage.ErrInput
	}
	return p.generate(ctx, input.GenerateDetailed, &input)
}

func (p *Provider) generate(ctx context.Context, input aiimage.GenerateDetailed, transform *aiimage.Transform) (aiimage.Result, error) {
	if input.Model == "" {
		input.Model = p.config.DefaultModel
	}
	if input.OutputFormat == "" {
		input.OutputFormat = aiimage.PNG
	}
	if !knownModel(input.Model) || !imagewire.ValidPrompt(input.Prompt) || !validFormat(input.OutputFormat) ||
		len(input.NegativePrompt) > 64<<10 || input.Count < 0 || input.Count > 10 || !validDimension(input.Width) || !validDimension(input.Height) ||
		input.Steps < 0 || input.Steps > 150 || input.GuidanceScale != nil && !inRange(*input.GuidanceScale, 0, 40) ||
		input.Seed != nil && (*input.Seed < 0 || *input.Seed > math.MaxUint32-int64(max(input.Count, 1))) {
		return aiimage.Result{}, aiimage.ErrInput
	}
	mode := "sd3"
	fields := map[string]string{"prompt": input.Prompt, "output_format": string(input.OutputFormat)}
	if input.NegativePrompt != "" {
		fields["negative_prompt"] = input.NegativePrompt
	}
	if sd3Model(input.Model) {
		fields["model"] = input.Model
	} else {
		mode = input.Model
	}
	var picture *aiimage.Reference
	if transform == nil {
		if input.AspectRatio != "" {
			fields["aspect_ratio"] = input.AspectRatio
		} else if input.Width > 0 || input.Height > 0 {
			if mode == "sd3" {
				appendDimensions(fields, input.Width, input.Height)
			} else {
				fields["aspect_ratio"] = nearestRatio(input.Width, input.Height)
			}
		}
		if input.GuidanceScale != nil {
			fields["cfg_scale"] = strconv.FormatFloat(*input.GuidanceScale, 'f', -1, 64)
		}
		if mode == "sd3" && input.Steps > 0 {
			fields["steps"] = strconv.Itoa(input.Steps)
		}
		if mode != "sd3" && input.StylePreset != "" {
			fields["style_preset"] = input.StylePreset
		}
	} else {
		fields["mode"] = "image-to-image"
		picture = &transform.Image
		if transform.Strength != nil {
			fields["strength"] = strconv.FormatFloat(*transform.Strength, 'f', -1, 64)
		}
	}
	out := aiimage.Result{Model: input.Model, Images: make([]aiimage.Generated, 0, max(input.Count, 1))}
	for index := range max(input.Count, 1) {
		if input.Seed != nil {
			fields["seed"] = strconv.FormatInt(*input.Seed+int64(index), 10)
		}
		img, err := p.request(ctx, imagePath+"/generate/"+mode, fields, picture, input.OutputFormat)
		if err != nil {
			return aiimage.Result{}, err
		}
		out.Images = append(out.Images, img)
	}
	return out, nil
}

func (p *Provider) Upscale(ctx context.Context, input aiimage.Upscale) (aiimage.Result, error) {
	if input.OutputFormat == "" {
		input.OutputFormat = aiimage.PNG
	}
	if !validFormat(input.OutputFormat) || !validDimension(input.Width) || !validDimension(input.Height) ||
		input.Prompt != "" && !imagewire.ValidPrompt(input.Prompt) {
		return aiimage.Result{}, aiimage.ErrInput
	}
	fields := map[string]string{"output_format": string(input.OutputFormat)}
	if input.Prompt != "" {
		fields["prompt"] = input.Prompt
	}
	appendDimensions(fields, input.Width, input.Height)
	img, err := p.request(ctx, imagePath+"/upscale/conservative", fields, &input.Image, input.OutputFormat)
	if err != nil {
		return aiimage.Result{}, err
	}
	return aiimage.Result{Model: "upscale-conservative", Images: []aiimage.Generated{img}}, nil
}

func (p *Provider) request(ctx context.Context, path string, fields map[string]string, picture *aiimage.Reference, format aiimage.OutputFormat) (aiimage.Generated, error) {
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	for name, value := range fields {
		if err := form.WriteField(name, value); err != nil {
			return aiimage.Generated{}, err
		}
	}
	if picture != nil {
		if err := imagewire.AddMultipartImage(form, "image", *picture, ""); err != nil {
			return aiimage.Generated{}, err
		}
	}
	if err := form.Close(); err != nil {
		return aiimage.Generated{}, err
	}
	request := httpclient.Request{Method: http.MethodPost, URL: path, Body: body.Bytes(), Header: http.Header{
		"Authorization": {"Bearer " + p.config.APIKey}, "Accept": {"application/json"}, "Content-Type": {form.FormDataContentType()},
	}}
	for index := 0; ; index++ {
		response, err := p.wire.Do(ctx, request)
		if err == nil {
			return parseImage(response, format)
		}
		if ctx.Err() != nil {
			return aiimage.Generated{}, ctx.Err()
		}
		if index+1 >= p.config.Attempts || !retryable(response.Status) {
			return aiimage.Generated{}, &vendorwire.Failure{Status: response.Status, Cause: aiimage.ErrUpstream}
		}
		delay := time.Second << index
		if hint := vendorwire.RetryAfter(response.Header.Get("Retry-After"), time.Now()); hint != nil {
			delay = min(*hint, time.Minute)
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return aiimage.Generated{}, ctx.Err()
		case <-timer.C:
		}
	}
}

func parseImage(response httpclient.Response, format aiimage.OutputFormat) (aiimage.Generated, error) {
	out := aiimage.Generated{MIMEType: "image/" + string(format)}
	if strings.HasPrefix(response.Header.Get("Content-Type"), "application/json") {
		var body struct {
			Image string `json:"image"`
			Seed  *int64 `json:"seed"`
		}
		if err := json.Unmarshal(response.Body, &body); err != nil {
			return aiimage.Generated{}, aiimage.ErrUpstream
		}
		out.Base64, out.Seed = body.Image, body.Seed
		data, err := base64.StdEncoding.DecodeString(body.Image)
		if err != nil {
			return aiimage.Generated{}, aiimage.ErrNoImages
		}
		out.Data = data
	} else {
		out.Data = response.Body
		if n, err := strconv.ParseInt(response.Header.Get("X-Seed"), 10, 64); err == nil {
			out.Seed = &n
		}
	}
	if len(out.Data) > 32<<20 || imagewire.MIMEType(out.Data) != out.MIMEType {
		return aiimage.Generated{}, aiimage.ErrNoImages
	}
	return out, nil
}

func sd3Model(value string) bool {
	switch value {
	case "sd3.5-large", "sd3.5-large-turbo", "sd3.5-medium", "sd3-large", "sd3-large-turbo", "sd3-medium":
		return true
	default:
		return false
	}
}

func knownModel(value string) bool { return value == "core" || value == "ultra" || sd3Model(value) }

func validFormat(value aiimage.OutputFormat) bool {
	return value == aiimage.PNG || value == aiimage.WebP || value == aiimage.JPEG
}

func validDimension(value int) bool { return value >= 0 && value <= 32768 }

func inRange(value, lower, upper float64) bool { return value >= lower && value <= upper }

func retryable(status int) bool {
	switch status {
	case 429, 500, 502, 503, 529:
		return true
	default:
		return false
	}
}

func appendDimensions(fields map[string]string, w, h int) {
	if w > 0 {
		fields["width"] = strconv.Itoa(w)
	}
	if h > 0 {
		fields["height"] = strconv.Itoa(h)
	}
}

func nearestRatio(w, h int) string {
	if w == 0 {
		w = 1024
	}
	if h == 0 {
		h = 1024
	}
	ratio := float64(w) / float64(h)
	name, nearest := "1:1", math.Inf(1)
	for _, item := range []struct {
		name  string
		ratio float64
	}{{"1:1", 1}, {"16:9", 16.0 / 9}, {"9:16", 9.0 / 16}, {"21:9", 21.0 / 9}, {"9:21", 9.0 / 21}, {"2:3", 2.0 / 3}, {"3:2", 3.0 / 2}, {"4:5", 4.0 / 5}, {"5:4", 5.0 / 4}} {
		if distance := math.Abs(ratio - item.ratio); distance < nearest {
			name, nearest = item.name, distance
		}
	}
	return name
}
