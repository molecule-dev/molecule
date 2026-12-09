package llm_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/bonds/translation/llm"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/translatewire"
)

type fixtureChat struct {
	t     *testing.T
	calls []int
	fail  bool
	last  ai.Chat
}

func (*fixtureChat) Name() string { return "fixture" }

func (f *fixtureChat) Chat(_ context.Context, request ai.Chat, emit ai.Emit) error {
	f.t.Helper()
	f.last = request
	if !request.NonStreaming || len(request.Messages) != 2 || request.Messages[0].Role != ai.System || request.Messages[1].Role != ai.User ||
		!strings.Contains(*request.Messages[0].Text, "Estonian") || strings.Contains(*request.Messages[1].Text, "go-private-name") {
		f.t.Error("translation model received an unexpected prompt or a protected value")
	}
	var input struct {
		Strings []string `json:"strings"`
	}
	if err := json.Unmarshal([]byte(*request.Messages[1].Text), &input); err != nil {
		return err
	}
	f.calls = append(f.calls, len(input.Strings))
	out := make([]any, len(input.Strings))
	for i, value := range input.Strings {
		out[i] = "go-et-" + value
	}
	if len(out) == 3 {
		out[1], out[2] = "dropped tags", nil
	}
	if f.fail {
		out[0] = "extra ⟦6⟧"
	}
	value, err := json.Marshal(map[string]any{"translations": out})
	if err != nil {
		return err
	}
	if err := emit(ai.Event{Type: "text", Content: "```json\n" + string(value) + "\n```"}); err != nil {
		return err
	}
	return emit(ai.Event{Type: "done"})
}

func TestModelTranslationUsesTypeScriptPromptAndTokenBudget(t *testing.T) {
	chat := &fixtureChat{t: t}
	provider, err := llm.New(llm.Config{AI: chat, Instructions: "go standing guidance"})
	if err != nil {
		t.Fatal(err)
	}
	text := strings.Repeat("é", 300) + " <go-ui>\u2028"
	result, err := provider.Translate(t.Context(), translation.Request{TargetLang: "et", Texts: []string{text}, Context: "go context"})
	if err != nil || len(result.Translations) != 1 || result.Translations[0].Text != "go-et-"+text {
		t.Fatalf("translation did not preserve the model's structured text: %v", err)
	}
	prompt := *chat.last.Messages[0].Text
	if !strings.HasPrefix(prompt, `You are a professional software localizer. Translate every string from the source language (detect it) into Estonian (language code "et").`) ||
		!strings.HasSuffix(prompt, "Context about these strings: go context\ngo standing guidance") ||
		*chat.last.Messages[1].Text != `{"strings":["`+text+`"]}` || chat.last.MaxTokens != int(translatewire.UTF16Units(text))*4 {
		t.Fatal("translation did not preserve the TypeScript prompt, JSON or token budget")
	}
}

func TestModelTranslationRetriesAndProtectsLiterals(t *testing.T) {
	ctx := t.Context()
	var registry bond.Registry
	model := &fixtureChat{t: t}
	if err := bond.RegisterNamed[ai.Provider](&registry, ai.Category, "go-model", model); err != nil {
		t.Fatal(err)
	}
	provider, err := llm.New(llm.Config{Registry: &registry, ProviderName: "go-model", BatchSize: 3})
	if err != nil {
		t.Fatal(err)
	}
	request := translation.Request{SourceLang: "en", TargetLang: "et", Protect: []string{"go-private", "go-private-name"},
		Texts: []string{"one ⟦02⟧", "two go-private-name / go-private-name", "three🙂"}}
	result, err := provider.Translate(ctx, request)
	if err != nil || len(result.Translations) != 3 || !slices.Equal(model.calls, []int{3, 1, 1}) {
		t.Fatalf("protected batch = %+v, calls = %v, %v", result, model.calls, err)
	}
	var expected int64
	for i, text := range request.Texts {
		expected += translatewire.UTF16Units(text)
		if value := result.Translations[i]; value.Text != "go-et-"+text || value.DetectedSourceLang != "en" {
			t.Fatalf("translation %d = %+v", i, value)
		}
	}
	model.fail = true
	request.Texts = []string{"go-private-name"}
	if _, err := provider.Translate(ctx, request); !errors.Is(err, translation.ErrPlaceholder) || !slices.Equal(model.calls, []int{3, 1, 1, 1, 1}) {
		t.Fatalf("broken placeholder after retry = %v, calls = %v", err, model.calls)
	}
	if usage, err := provider.Usage(ctx); err != nil || usage.Count != expected || usage.Limit != nil {
		t.Fatalf("translation metering = %+v, %v", usage, err)
	}
	if languages, err := provider.Languages(ctx, translation.Target); err != nil || !slices.ContainsFunc(languages, func(value translation.Language) bool {
		return value.Code == "et" && value.Name == "Estonian"
	}) {
		t.Fatalf("language picker omitted Estonian: %v", err)
	}
}

func TestOpenAIProtectedTranslationLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_COMPOSITION") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires opted-in OpenAI chat credentials")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions", DefaultModel: "gpt-4.1-mini", APIKey: os.Getenv("OPENAI_API_KEY")})
	if err != nil {
		t.Fatal("could not initialize OpenAI chat")
	}
	provider, err := llm.New(llm.Config{AI: chat})
	if err != nil {
		t.Fatal(err)
	}
	request := translation.Request{SourceLang: "en", TargetLang: "es", Texts: []string{"Hello, go-fictional-customer!", "Save"}, Protect: []string{"go-fictional-customer"}}
	result, err := provider.Translate(t.Context(), request)
	if err != nil || len(result.Translations) != 2 || !strings.Contains(strings.ToLower(result.Translations[0].Text), "hola") ||
		strings.Count(result.Translations[0].Text, "go-fictional-customer") != 1 || !strings.Contains(strings.ToLower(result.Translations[1].Text), "guard") {
		t.Fatal("live translation did not preserve the protected value and the two expected Spanish strings")
	}
}
