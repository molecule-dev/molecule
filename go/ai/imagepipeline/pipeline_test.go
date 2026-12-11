package imagepipeline

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image"
	"image/png"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/bonds/aiimage/openai"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type fixtureImages struct {
	name   string
	image  aiimage.Generated
	params aiimage.Generate
	err    error
}

func (f *fixtureImages) Name() string { return f.name }
func (f *fixtureImages) Generate(_ context.Context, input aiimage.Generate) (aiimage.Result, error) {
	f.params = input
	return aiimage.Result{Images: []aiimage.Generated{f.image}}, f.err
}

type fixtureChat struct {
	request ai.Chat
	err     error
}

func (*fixtureChat) Name() string { return "go-chat" }
func (f *fixtureChat) Chat(_ context.Context, request ai.Chat, emit ai.Emit) error {
	f.request = request
	if f.err != nil {
		return f.err
	}
	if err := emit(ai.Event{Type: "text", Content: " Go square with directional light. "}); err != nil {
		return err
	}
	return emit(ai.Event{Type: "done", Usage: &ai.Usage{InputTokens: 10, OutputTokens: 6}})
}

func TestImagePipelineDefaultsAndNamedProvider(t *testing.T) {
	registry := new(bond.Registry)
	pipeline := New(registry)
	if out := pipeline.Run(t.Context(), Options{Prompt: "go-square"}); out.Status != Queued || out.ImageURL != nil || out.Error != nil {
		t.Fatal("unconfigured image pipeline must queue")
	}
	fallback := &fixtureImages{name: "openai", image: aiimage.Generated{URL: "https://images.example.test/go-result"}}
	if err := bond.Register[aiimage.Provider](registry, aiimage.Category, fallback); err != nil {
		t.Fatal(err)
	}
	var imageData bytes.Buffer
	if err := png.Encode(&imageData, image.NewRGBA(image.Rect(0, 0, 1, 1))); err != nil {
		t.Fatal(err)
	}
	named := &fixtureImages{name: "go-minimax", image: aiimage.Generated{URL: "javascript:alert(1)", Data: imageData.Bytes(), MIMEType: "image/jpeg", RevisedPrompt: "go-revised"}}
	if err := bond.RegisterNamed[aiimage.Provider](registry, aiimage.Category, "go-alt", named); err != nil {
		t.Fatal(err)
	}
	result := pipeline.Run(t.Context(), Options{Prompt: "go-square", Provider: "go-alt", StylePromptModifier: " clean lines ", Model: "concept",
		ResolveModel: func(model, provider string) string { return provider + "/" + model }})
	expected := "data:image/png;base64," + base64.StdEncoding.EncodeToString(imageData.Bytes())
	if result.Status != Succeeded || result.ImageURL == nil || *result.ImageURL != expected || result.RevisedPrompt == nil ||
		*result.RevisedPrompt != "go-revised" || named.params.Model != "go-minimax/concept" || named.params.Size != "1024x1024" ||
		named.params.Style != "natural" || named.params.Prompt != "go-square, clean lines" || fallback.params.Prompt != "" {
		t.Fatal("named image generation lost defaults, selected model, or output")
	}
	result = pipeline.Run(t.Context(), Options{Prompt: "go-fallback", Provider: "go-missing", Model: "reverie-print"})
	if result.Status != Succeeded || fallback.params.Model != "dall-e-3" || *result.ImageURL != "https://images.example.test/go-result" {
		t.Fatal("missing named image provider did not fall back to default")
	}
	result = pipeline.Run(t.Context(), Options{Prompt: "go-model-hint", Model: "reverie-print", ModelProvider: "go-other"})
	if result.Status != Succeeded || fallback.params.Prompt != "go-model-hint" || fallback.params.Model != "" {
		t.Fatal("a custom model mapping name changed the selected generation bond")
	}
	fallback.image = aiimage.Generated{Base64: base64.StdEncoding.EncodeToString([]byte("go-plain-text")), RevisedPrompt: "go-reviewable"}
	result = pipeline.Run(t.Context(), Options{Prompt: "go-malformed"})
	if result.Status != Failed || result.Error == nil || *result.Error != "Provider returned no image" || result.ImageURL != nil ||
		result.RevisedPrompt == nil || *result.RevisedPrompt != "go-reviewable" {
		t.Fatal("malformed generated image was presented as successful")
	}
	fallback.err = errors.New("go-private-upstream-response")
	result = pipeline.Run(t.Context(), Options{Prompt: "go-failed"})
	if result.Status != Failed || result.Error == nil || strings.Contains(*result.Error, "go-private-upstream-response") {
		t.Fatal("expected sanitized provider failure")
	}
	fallback.err = &vendorwire.Failure{Status: http.StatusTooManyRequests, Cause: fallback.err}
	result = pipeline.Run(t.Context(), Options{Prompt: "go-rate-limited"})
	if result.Status != Failed || result.Error == nil || *result.Error != "rate limited" {
		t.Fatal("known vendor rate limits lost their public failure text")
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	result = pipeline.Run(canceled, Options{Prompt: "go-must-not-run"})
	if result.Status != Failed || result.Error == nil || *result.Error != "Image generation was cancelled" || fallback.params.Prompt == "go-must-not-run" {
		t.Fatal("cancelled image generation called the vendor")
	}
}

func TestOpenAIImagePipelineLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_PIPELINE") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("OpenAI pipeline verification requires configured credentials and explicit opt-in")
	}
	registry := new(bond.Registry)
	generator, err := openai.New(openai.Config{BaseURL: "https://api.openai.com", DefaultModel: "gpt-image-2", DefaultQuality: "low", Timeout: 150 * time.Second})
	if err != nil {
		t.Fatal("could not initialize the OpenAI image bond")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions",
		APIKey: os.Getenv("OPENAI_API_KEY"), DefaultModel: "gpt-4.1-mini"})
	if err != nil {
		t.Fatal("could not initialize the OpenAI chat bond")
	}
	if err := errors.Join(bond.Register[aiimage.Provider](registry, aiimage.Category, generator), bond.Register[ai.Provider](registry, ai.Category, chat)); err != nil {
		t.Fatal(err)
	}
	pipeline := New(registry)
	const prompt = "A blue paper square centered on a flat yellow background. No text."
	rewrite := pipeline.Enhance(t.Context(), EnhanceOptions{Prompt: prompt, System: "Preserve the words blue and square. Add one sentence about composition and lighting. Return only the finished image description."})
	if !rewrite.Enhanced || !strings.Contains(strings.ToLower(rewrite.Text), "blue") || !strings.Contains(strings.ToLower(rewrite.Text), "square") {
		t.Fatal("live prompt enhancement did not preserve the fixture subject")
	}
	result := pipeline.Run(t.Context(), Options{Prompt: rewrite.Text, StylePromptModifier: "simple abstract shapes"})
	if result.Status != Succeeded || result.ImageURL == nil || result.Error != nil {
		t.Fatal("live pipeline did not produce an image")
	}
	encoded, found := strings.CutPrefix(*result.ImageURL, "data:image/png;base64,")
	config, format, err := image.DecodeConfig(base64.NewDecoder(base64.StdEncoding, strings.NewReader(encoded)))
	if !found || err != nil || format != "png" || config.Width != 1024 || config.Height != 1024 {
		t.Fatal("live pipeline output was not a usable 1024px inline PNG")
	}
}

func TestImagePipelinePromptEnhancementFallback(t *testing.T) {
	if value := (*Pipeline)(nil).Enhance(t.Context(), EnhanceOptions{Prompt: "go-original"}); value.Enhanced || value.Text != "go-original" {
		t.Fatal("unconfigured prompt enhancement must preserve the original")
	}
	registry := new(bond.Registry)
	chat := &fixtureChat{}
	if err := bond.Register[ai.Provider](registry, ai.Category, chat); err != nil {
		t.Fatal(err)
	}
	pipeline := New(registry)
	options := EnhanceOptions{Prompt: "go-original", Provider: "go-unknown"}
	value := pipeline.Enhance(t.Context(), options)
	if !value.Enhanced || value.Text != "Go square with directional light." || chat.request.MaxTokens != 600 ||
		chat.request.Temperature == nil || *chat.request.Temperature != 0.7 || len(chat.request.Messages) != 2 ||
		*chat.request.Messages[1].Text != "go-original" {
		t.Fatal("configured enhancement did not produce the rewritten prompt with default limits")
	}
	chat.err = errors.New("go-private-upstream-response")
	if value := pipeline.Enhance(t.Context(), options); value.Enhanced || value.Text != options.Prompt {
		t.Fatal("failed prompt enhancement must preserve the original")
	}
}
