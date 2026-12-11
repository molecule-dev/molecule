package emailcomposer

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
)

type replyFixture struct {
	chat ai.Chat
	raw  string
	err  bool
}

func (*replyFixture) Name() string { return "go-email" }

func (f *replyFixture) Chat(_ context.Context, call ai.Chat, emit ai.Emit) error {
	f.chat = call
	if err := emit(ai.Event{Type: "text", Content: f.raw}); err != nil {
		return err
	}
	if f.err {
		return emit(ai.Event{Type: "error", Content: "go-private-chat-error"})
	}
	return emit(ai.Event{Type: "done"})
}

func TestEmailDraftPreviewAndProviderContract(t *testing.T) {
	primary := &replyFixture{raw: "Go draft in plain text, for review."}
	registry := new(bond.Registry)
	if err := errors.Join(
		bond.RegisterNamed[ai.Provider](registry, ai.Category, "go-primary", primary),
		bond.RegisterNamed[ai.Provider](registry, ai.Category, "go-secondary", &replyFixture{}),
	); err != nil {
		t.Fatal(err)
	}
	composer := New(registry, nil)
	input := Options{Brief: "Go draft request", InReplyTo: &Reply{Body: "Go prior text"}}
	if _, err := composer.ComposePreview(t.Context(), input); !errors.Is(err, aicompose.ErrProvider) {
		t.Fatal("preview silently picked an ambiguous default provider")
	}
	if err := bond.Register[ai.Provider](registry, ai.Category, primary); err != nil {
		t.Fatal(err)
	}
	preview, err := composer.ComposePreview(t.Context(), input)
	if err != nil || preview.Subject != "(draft failed)" || preview.Body != primary.raw || preview.Reasoning != "malformed JSON" {
		t.Fatal("review did not retain the public plain-text fallback")
	}
	if input.InReplyTo.From != "" || input.InReplyTo.Subject != "" || len(primary.chat.Messages) != 2 ||
		!strings.Contains(*primary.chat.Messages[1].Text, `(unknown)`) || !strings.Contains(*primary.chat.Messages[1].Text, `(no subject)`) ||
		!strings.Contains(*primary.chat.Messages[0].Text, "measured, neutral, polite") {
		t.Fatal("preview lost default guidance or mutated the caller's reply")
	}
	if result, err := composer.Compose(t.Context(), input); !errors.Is(err, ErrDraft) || result.Body != "" {
		t.Fatal("review-only content passed strict draft validation")
	}
	primary.err = true
	if result, err := composer.ComposePreview(t.Context(), input); err != nil || result.Subject != "(draft failed)" || result.Body != "" || result.Reasoning != "malformed JSON" {
		t.Fatal("provider error did not produce a safe failed preview")
	}
}

func TestEmailDraftComposition(t *testing.T) {
	fixture := &replyFixture{raw: "```json\n" + `{"subject":"Go draft subject","body":"Go draft body","reasoning":"Friendly update"}` + "\n```"}
	registry := new(bond.Registry)
	if err := bond.Register[ai.Provider](registry, ai.Category, fixture); err != nil {
		t.Fatal(err)
	}
	composer := New(registry, nil)
	input := Options{Brief: "Go brief", InReplyTo: &Reply{From: "Go person", Body: "Go prior context"},
		Tone: Friendly, Length: Short, Model: "go-model", SenderName: "Go Author"}
	draft, err := composer.Compose(t.Context(), input)
	if err != nil || draft.Subject != "Go draft subject" || draft.Body != "Go draft body" || draft.Reasoning != "Friendly update" {
		t.Fatalf("draft wire fields did not parse: %+v, %v", draft, err)
	}
	if !fixture.chat.NonStreaming || fixture.chat.Model != "go-model" || len(fixture.chat.Messages) != 2 || fixture.chat.Temperature == nil || *fixture.chat.Temperature != 0.4 ||
		!strings.Contains(*fixture.chat.Messages[1].Text, "Go prior context") || !strings.Contains(*fixture.chat.Messages[0].Text, "warm") {
		t.Fatal("email draft did not carry caller tone, length, reply context or model")
	}
	for _, invalid := range []string{`{"subject":"Go subjects\nExtra: unauthorized","body":"go"}`, `{"subject":"Go"}`, "go-internal-provider-response"} {
		fixture.raw = invalid
		if result, err := composer.Compose(t.Context(), input); !errors.Is(err, ErrDraft) || result.Subject != "(draft failed)" || result.Body != "" {
			t.Fatal("malformed or header-injected draft was presented as sendable")
		}
	}
	if _, err := New(nil, nil).Compose(t.Context(), input); !errors.Is(err, aicompose.ErrProvider) {
		t.Fatal("missing underlying chat bond did not surface explicitly")
	}
}

func TestOpenAIEmailDraftLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_COMPOSITION") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires an opted-in OpenAI chat credential")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions", DefaultModel: "gpt-4.1-mini", APIKey: os.Getenv("OPENAI_API_KEY")})
	if err != nil {
		t.Fatal("could not initialize OpenAI chat")
	}
	composer := New(nil, chat)
	draft, err := composer.Compose(t.Context(), Options{Brief: "Go test fixture: invite community volunteers to a Friday book sale at the library.",
		Tone: Friendly, Length: Short, Audience: "community volunteers", SenderName: "Go Test"})
	if err != nil || draft.Subject == "" || !strings.Contains(strings.ToLower(draft.Body), "friday") || !strings.Contains(draft.Body, "Go Test") {
		t.Fatalf("live email composer did not return a structured draft for the supplied brief: %v", err)
	}
}
