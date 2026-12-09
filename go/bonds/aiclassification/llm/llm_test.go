package llm

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aiclassification"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
)

type fixture struct {
	call ai.Chat
	raw  string
}

func (*fixture) Name() string { return "go-fixture" }

func (f *fixture) Chat(_ context.Context, call ai.Chat, emit ai.Emit) error {
	f.call = call
	if err := emit(ai.Event{Type: "text", Content: f.raw}); err != nil {
		return err
	}
	return emit(ai.Event{Type: "done", Usage: &ai.Usage{InputTokens: 7, OutputTokens: 9}})
}

func TestLLMClassificationRestrictsAndRanksLabels(t *testing.T) {
	chat := &fixture{raw: "Example scores.\n```json\n" + `{"scores":{"go-low":-10,"go-winner":10,"go-middle":"0.5","ignore":1}}` + "\n```"}
	registry := new(bond.Registry)
	if err := bond.RegisterNamed[ai.Provider](registry, ai.Category, "go-fixture", chat); err != nil {
		t.Fatal(err)
	}
	if err := bond.Register[aiclassification.Provider](registry, aiclassification.Category, New(Config{Registry: registry})); err != nil {
		t.Fatal(err)
	}
	provider, err := bond.Require[aiclassification.Provider](registry, aiclassification.Category)
	if err != nil {
		t.Fatal(err)
	}
	input := aiclassification.Input{Text: "Go test input", Labels: []string{"go-low", "go-missing", "go-winner", "go-middle"},
		Provider: "go-fixture", Model: "go-model", Instructions: "go-guidance", MultiLabel: true}
	result, err := provider.Classify(t.Context(), input)
	if err != nil || result.Top != "go-winner" || len(result.Labels) != 4 || result.Labels[0].Score != 1 || result.Labels[1].Score != 0.5 ||
		result.Labels[2].Label != "go-low" || result.Labels[3].Score != 0 || result.Usage.OutputTokens != 9 {
		t.Fatalf("classification did not filter, clamp and stably sort configured labels: %+v, %v", result, err)
	}
	if !chat.call.NonStreaming || chat.call.Model != "go-model" || len(chat.call.Messages) != 2 ||
		!strings.Contains(*chat.call.Messages[0].Text, "go-guidance") || !strings.Contains(*chat.call.Messages[1].Text, input.Text) {
		t.Fatal("classification did not pass through the selected chat controls")
	}
	chat.raw = "go-unstructured answer"
	if _, err := provider.Classify(t.Context(), input); !errors.Is(err, aicompose.ErrResponse) {
		t.Fatal("invalid model response was presented as real classification")
	}
	input.Labels = nil
	if _, err := provider.Classify(t.Context(), input); !errors.Is(err, aiclassification.ErrInput) {
		t.Fatal("classification processed an empty label set")
	}
}

func TestLLMClassificationKeepsJavaScriptScoreAndPromptSemantics(t *testing.T) {
	const label = "go-<first>\u2028section"
	chat := &fixture{raw: `{"scores":{"go-<first>\u2028section":"\ufeff0x1","go-second":0.5}}`}
	result, err := New(Config{Chat: chat}).Classify(t.Context(), aiclassification.Input{
		Text: "go sample", Labels: []string{"go-second", label},
	})
	if err != nil || result.Top != label || result.Labels[0].Score != 1 {
		t.Fatalf("classification did not match JavaScript number coercion: %+v %v", result, err)
	}
	if !strings.Contains(*chat.call.Messages[0].Text, "No preamble, no explanation, no code fences.") ||
		*chat.call.Messages[1].Text != "Candidate labels: [\"go-second\",\""+label+"\"]\n\nText to classify:\ngo sample" {
		t.Fatal("classification changed the TypeScript model prompt")
	}
}

func TestOpenAIClassificationLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_COMPOSITION") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires an opted-in OpenAI chat credential")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions", DefaultModel: "gpt-4.1-mini", APIKey: os.Getenv("OPENAI_API_KEY")})
	if err != nil {
		t.Fatal("could not initialize OpenAI chat")
	}
	result, err := New(Config{Chat: chat}).Classify(t.Context(), aiclassification.Input{Text: "Go test: the strawberry plant grows two ripe berries",
		Labels: []string{"gardening", "aviation", "accounting"}})
	if err != nil || result.Top != "gardening" || len(result.Labels) != 3 || result.Labels[0].Score <= result.Labels[1].Score {
		t.Fatalf("live classifier did not meaningfully rank the constrained labels: %v", err)
	}
}
