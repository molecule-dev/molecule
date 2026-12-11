package llm

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/bonds/ocr/internal/ocrtest"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/ocr"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type scriptedVision struct {
	request ai.Chat
}

func (*scriptedVision) Name() string { return "go-fixture" }

func (p *scriptedVision) Chat(_ context.Context, call ai.Chat, emit ai.Emit) error {
	p.request = call
	if err := emit(ai.Event{Type: "text", Content: " ```text\ngo-first\ngo-second\n``` "}); err != nil {
		return err
	}
	return emit(ai.Event{Type: "done"})
}

func TestLLMOCRUsesNamedVisionBondAndReturnsOnlyTranscription(t *testing.T) {
	fixture := ocrtest.Picture(t)
	model := &scriptedVision{}
	registry := new(bond.Registry)
	if err := bond.RegisterNamed[ai.Provider](registry, ai.Category, "go-vision", model); err != nil {
		t.Fatal(err)
	}
	provider := New(Config{Registry: registry, Provider: "go-vision", Language: "en", Instructions: "go-fixture-format", Model: "go-model"})
	if err := ocr.SetProvider(registry, provider); err != nil {
		t.Fatal(err)
	}
	configured, err := ocr.RequireProvider(registry)
	if err != nil || configured.Name() != "llm" || ocr.HasProvider(new(bond.Registry)) {
		t.Fatal("OCR engine did not resolve from its own application registry")
	}
	if _, err := ocr.RequireProvider(new(bond.Registry)); !errors.Is(err, ocr.ErrProvider) {
		t.Fatal("missing OCR engine was not a configuration error")
	}
	out, err := configured.Recognize(t.Context(), fixture, ocr.Options{Language: "et"})
	if err != nil || out.Text != "go-first\ngo-second" || len(out.Pages) != 1 || out.Pages[0].Text != out.Text || out.Pages[0].Confidence != nil {
		t.Fatal("model transcription was modified or assigned a fabricated confidence")
	}
	call := model.request
	if call.Model != "go-model" || call.MaxTokens != 1024 || call.Temperature != nil || len(call.Messages) != 2 ||
		!strings.Contains(*call.Messages[0].Text, "go-fixture-format") || len(call.Messages[1].Blocks) != 2 {
		t.Fatal("vision call omitted its settings or sent a default temperature")
	}
	part := call.Messages[1].Blocks[0]
	if part.MediaType != "image/png" || part.Data != base64.StdEncoding.EncodeToString(fixture.Data) ||
		!strings.Contains(call.Messages[1].Blocks[1].Text, "\"et\"") {
		t.Fatal("vision call did not preserve the image bytes and language override")
	}
	fixture.MIMEType = "image/gif"
	if _, err := configured.Recognize(t.Context(), fixture, ocr.Options{}); !errors.Is(err, ocr.ErrInput) {
		t.Fatal("mismatched media type reached the vision provider")
	}
}

func TestOpenAIOCRLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_OCR") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires an opted-in OpenAI chat credential")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions",
		DefaultModel: "gpt-4.1-mini", APIKey: os.Getenv("OPENAI_API_KEY")})
	if err != nil {
		t.Fatal("could not initialize OpenAI vision")
	}
	out, err := New(Config{AI: chat}).Recognize(t.Context(), ocrtest.Picture(t), ocr.Options{Language: "en"})
	if err != nil || len(out.Pages) != 1 || !strings.Contains(strings.Join(strings.Fields(strings.ToUpper(out.Text)), " "), ocrtest.Text) || out.Pages[0].Confidence != nil {
		t.Fatal("live vision provider did not recognize the synthetic document")
	}
}
