// Package imagepipeline prepares prompts and normalizes image-generation results.
package imagepipeline

import (
	"context"
	"encoding/base64"
	"net/url"
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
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
	ResolveModel                         func(brandModel, provider string) string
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
	provider, ok := bond.Get[aiimage.Provider](p.registry, aiimage.Category)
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
	result, err := provider.Generate(ctx, aiimage.Generate{Prompt: ApplyStyle(options.Prompt, options.StylePromptModifier), Size: options.Size,
		Style: options.Style, Model: options.ResolveModel(options.Model, provider.Name())})
	if err != nil {
		message := "Image generation failed"
		if ctx.Err() != nil {
			message = "Image generation was cancelled"
		}
		return Outcome{Status: Failed, Error: &message}
	}
	if len(result.Images) > 0 {
		first := result.Images[0]
		if image := normalizeImage(first); image != "" {
			out := Outcome{ImageURL: &image, Status: Succeeded}
			if first.RevisedPrompt != "" {
				out.RevisedPrompt = &first.RevisedPrompt
			}
			return out
		}
	}
	message := "Provider returned no image"
	return Outcome{Status: Failed, Error: &message}
}

func normalizeImage(image aiimage.Generated) string {
	if link, err := url.Parse(image.URL); err == nil && link.Hostname() != "" && link.Scheme == "https" && link.User == nil {
		return link.String()
	}
	mime := image.MIMEType
	switch mime {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
	default:
		mime = "image/png"
	}
	const maxImage = 32 << 20
	encoded := image.Base64
	if encoded == "" && len(image.Data) > 0 && len(image.Data) <= maxImage {
		encoded = base64.StdEncoding.EncodeToString(image.Data)
	}
	if len(encoded) == 0 || len(encoded) > base64.StdEncoding.EncodedLen(maxImage) {
		return ""
	}
	if _, err := base64.StdEncoding.DecodeString(encoded); err != nil {
		return ""
	}
	return "data:" + mime + ";base64," + encoded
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
		options.System = "Rewrite the image prompt with specific composition, lighting and materials. Keep the subject unchanged. Reply only with the rewritten prompt."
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
