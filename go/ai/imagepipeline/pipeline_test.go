package imagepipeline

import (
	"context"
	"encoding/base64"
	"errors"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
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
	data := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}
	named := &fixtureImages{name: "go-minimax", image: aiimage.Generated{URL: "javascript:alert(1)", Data: data, MIMEType: "image/png", RevisedPrompt: "go-revised"}}
	if err := bond.RegisterNamed[aiimage.Provider](registry, aiimage.Category, "go-alt", named); err != nil {
		t.Fatal(err)
	}
	result := pipeline.Run(t.Context(), Options{Prompt: "go-square", Provider: "go-alt", StylePromptModifier: " clean lines ", Model: "concept",
		ResolveModel: func(model, provider string) string { return provider + "/" + model }})
	expected := "data:image/png;base64," + base64.StdEncoding.EncodeToString(data)
	if result.Status != Succeeded || result.ImageURL == nil || *result.ImageURL != expected || result.RevisedPrompt == nil ||
		*result.RevisedPrompt != "go-revised" || named.params.Model != "go-minimax/concept" || named.params.Size != "1024x1024" ||
		named.params.Style != "natural" || named.params.Prompt != "go-square, clean lines" || fallback.params.Prompt != "" {
		t.Fatal("named image generation lost defaults, selected model, or output")
	}
	result = pipeline.Run(t.Context(), Options{Prompt: "go-fallback", Provider: "go-missing", Model: "reverie-print"})
	if result.Status != Succeeded || fallback.params.Model != "dall-e-3" || *result.ImageURL != "https://images.example.test/go-result" {
		t.Fatal("missing named image provider did not fall back to default")
	}
	fallback.image = aiimage.Generated{Base64: "!"}
	result = pipeline.Run(t.Context(), Options{Prompt: "go-malformed"})
	if result.Status != Failed || result.Error == nil || result.ImageURL != nil {
		t.Fatal("malformed generated image was presented as successful")
	}
	fallback.err = errors.New("go-private-upstream-response")
	result = pipeline.Run(t.Context(), Options{Prompt: "go-failed"})
	if result.Status != Failed || result.Error == nil || strings.Contains(*result.Error, "go-private-upstream-response") {
		t.Fatal("expected sanitized provider failure")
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
