// Package imagepipeline prepares prompts and normalizes image-generation results.
package imagepipeline

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"net/http"
	"net/url"
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
	_ "golang.org/x/image/webp"
)

type Status string

const (
	Queued    Status = "queued"
	Succeeded Status = "succeeded"
	Failed    Status = "failed"
)

type Outcome struct {
	ImageURL      *string `json:"imageUrl"`
	RevisedPrompt *string `json:"revisedPrompt"`
	Status        Status  `json:"status"`
	Error         *string `json:"error"`
}

type Options struct {
	Prompt, Size, Style, Model, Provider string
	StylePromptModifier                  string
	// ModelProvider supplies the brand-model mapping name without changing the selected bond.
	ModelProvider string
	ResolveModel  func(brandModel, provider string) string
}

type Pipeline struct{ registry *bond.Registry }

func New(registry *bond.Registry) *Pipeline { return &Pipeline{registry} }

func ApplyStyle(prompt, modifier string) string {
	if modifier = strings.TrimSpace(modifier); modifier == "" {
		return prompt
	}
	return prompt + ", " + modifier
}

func DefaultModel(brandModel, provider string) string {
	if strings.HasPrefix(brandModel, "gpt-image") || strings.HasPrefix(brandModel, "dall-e") {
		return brandModel
	}
	if brandModel == "" || provider != "openai" {
		return ""
	}
	if brandModel == "reverie-print" {
		return "dall-e-3"
	}
	return "gpt-image-1"
}

func (p *Pipeline) Run(ctx context.Context, options Options) Outcome {
	if p == nil || p.registry == nil {
		return Outcome{Status: Queued}
	}
	provider, ok := aiimage.GetProvider(p.registry)
	if options.Provider != "" {
		if selected, found := bond.GetNamed[aiimage.Provider](p.registry, aiimage.Category, options.Provider); found {
			provider, ok = selected, true
		}
	}
	if !ok {
		return Outcome{Status: Queued}
	}
	if options.Size == "" {
		options.Size = "1024x1024"
	}
	if options.Style == "" {
		options.Style = "natural"
	}
	if options.ResolveModel == nil {
		options.ResolveModel = DefaultModel
	}
	if options.ModelProvider == "" {
		options.ModelProvider = provider.Name()
	}
	if ctx.Err() != nil {
		return imageFailure("Image generation was cancelled")
	}
	result, err := provider.Generate(ctx, aiimage.Generate{Prompt: ApplyStyle(options.Prompt, options.StylePromptModifier), Size: options.Size,
		Style: options.Style, Model: options.ResolveModel(options.Model, options.ModelProvider)})
	if err != nil {
		if ctx.Err() != nil {
			return imageFailure("Image generation was cancelled")
		}
		if errors.Is(err, aiimage.ErrNoImages) {
			return imageFailure("Provider returned no image")
		}
		var response *vendorwire.Failure
		if errors.As(err, &response) && response.Status == http.StatusTooManyRequests {
			return imageFailure("rate limited")
		}
		return imageFailure("Image generation failed")
	}
	out := imageFailure("Provider returned no image")
	if len(result.Images) == 0 {
		return out
	}
	first := result.Images[0]
	if first.RevisedPrompt != "" {
		out.RevisedPrompt = &first.RevisedPrompt
	}
	if imageURL := normalizeImage(first); imageURL != "" {
		out.ImageURL, out.Status, out.Error = &imageURL, Succeeded, nil
	}
	return out
}

func imageFailure(message string) Outcome { return Outcome{Status: Failed, Error: &message} }

func normalizeImage(result aiimage.Generated) string {
	if link, err := url.Parse(result.URL); err == nil && link.Hostname() != "" && link.Scheme == "https" && link.User == nil {
		return link.String()
	}
	const maxImage = 32 << 20
	data := result.Data
	if result.Base64 != "" {
		if len(result.Base64) > base64.StdEncoding.EncodedLen(maxImage) {
			return ""
		}
		var err error
		data, err = base64.StdEncoding.DecodeString(result.Base64)
		if err != nil {
			return ""
		}
	}
	if len(data) == 0 || len(data) > maxImage {
		return ""
	}
	config, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width <= 0 || config.Height <= 0 || int64(config.Width)*int64(config.Height) > 64<<20 {
		return ""
	}
	switch format {
	case "png", "jpeg", "webp", "gif":
		return "data:image/" + format + ";base64," + base64.StdEncoding.EncodeToString(data)
	default:
		return ""
	}
}

type EnhanceOptions struct {
	Prompt, Provider, System string
	MaxTokens                int
	Temperature              *float64
}

type Enhancement struct {
	Text     string `json:"text"`
	Enhanced bool   `json:"enhanced"`
}

func (p *Pipeline) Enhance(ctx context.Context, options EnhanceOptions) Enhancement {
	fallback := Enhancement{Text: options.Prompt}
	if p == nil || p.registry == nil {
		return fallback
	}
	provider, err := (aicompose.Source{Registry: p.registry}).Resolve(options.Provider)
	if err != nil && options.Provider != "" {
		provider, err = (aicompose.Source{Registry: p.registry}).Resolve("")
	}
	if err != nil {
		return fallback
	}
	if options.System == "" {
		options.System = "You are an expert prompt engineer for AI image generators. Rewrite the user-supplied prompt so it produces a more striking image. Keep the subject identical; add concrete composition, lighting, lens and material direction. Respond with ONLY the rewritten prompt, no preamble."
	}
	if options.MaxTokens == 0 {
		options.MaxTokens = 600
	}
	if options.Temperature == nil {
		value := 0.7
		options.Temperature = &value
	}
	text, _, err := aicompose.Complete(ctx, provider, ai.Chat{MaxTokens: options.MaxTokens,
		Temperature: options.Temperature, Messages: []ai.Message{aicompose.Message(ai.System, options.System), aicompose.Message(ai.User, options.Prompt)}})
	if text = strings.TrimSpace(text); err != nil || text == "" {
		return fallback
	}
	return Enhancement{Text: text, Enhanced: true}
}
