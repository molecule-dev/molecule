package llm

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aisummary"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
)

type script struct {
	calls []ai.Chat
	text  []string
}

func (*script) Name() string { return "go-script" }

func (s *script) Chat(_ context.Context, call ai.Chat, emit ai.Emit) error {
	s.calls = append(s.calls, call)
	content := s.text[min(len(s.calls)-1, len(s.text)-1)]
	if err := emit(ai.Event{Type: "text", Content: content}); err != nil {
		return err
	}
	return emit(ai.Event{Type: "done", Usage: &ai.Usage{InputTokens: 10, OutputTokens: 5}})
}

func TestSummariesKeepCompleteSentencesAndRetry(t *testing.T) {
	summary := "Go tests check scores. The draft ends without"
	chat := &script{text: []string{"<think>internal</think>Summary: This summary is too many words to use as requested.", summary}}
	registry := new(bond.Registry)
	if err := bond.RegisterNamed[ai.Provider](registry, ai.Category, "go-named", chat); err != nil {
		t.Fatal(err)
	}
	if err := bond.Register[aisummary.Provider](registry, aisummary.Category, New(Config{Registry: registry, Model: "go-default"})); err != nil {
		t.Fatal(err)
	}
	provider, err := bond.Require[aisummary.Provider](registry, aisummary.Category)
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.Summarize(t.Context(), aisummary.Input{Text: "Go example documents how tests check scores.", MaxWords: 5, Format: aisummary.TLDR,
		Provider: "go-named", Focus: "scores", Model: "go-override"})
	if err != nil || result.Summary != "Go tests check scores." || result.WithinCap == nil || !*result.WithinCap || result.Attempts != 2 || result.Usage.InputTokens != 20 {
		t.Fatalf("capped summary did not trim, retry, and aggregate usage correctly: %+v, %v", result, err)
	}
	if !chat.calls[1].NonStreaming || chat.calls[1].Model != "go-override" || len(chat.calls[1].Messages) != 3 ||
		chat.calls[0].System != "Summarize the user's text in one sentence of about 5 words (never more than 5), stating what the text does or says.\nFocus on: scores\nReply with the summary only: no preamble, no label, no quotes, no markdown." ||
		*chat.calls[1].Messages[2].Text != "That is 10 words. Rewrite it as one sentence of at most 5 words, ending with a full stop. Reply with the summary only." {
		t.Fatal("named summarizer did not use configured format, model, and retry history")
	}
	short := &script{text: []string{"Go tests check these additional words. Older response."}}
	answer, err := New(Config{Chat: short}).Summarize(t.Context(), aisummary.Input{Text: "go-prose", MaxWords: 3, Attempts: 1})
	if err != nil || answer.Summary != "Go tests check these additional words." || answer.WithinCap == nil || *answer.WithinCap {
		t.Fatal("over-cap fallback silently truncated the candidate sentence")
	}
	short.text = []string{"No complete sentence here"}
	if _, err := New(Config{Chat: short}).Summarize(t.Context(), aisummary.Input{Text: "go-prose", MaxWords: 3, Attempts: 1}); !errors.Is(err, aicompose.ErrResponse) {
		t.Fatal("unfinished model output was presented as a summary")
	}
	if cleaned := CleanSummary(" **TL;DR:** [Go](https://example.test) `runs` **tests**."); cleaned != "Go runs tests." || MeetsCap("It provides a.", 4) {
		t.Fatalf("summary output retained markup or was cut on a function word: %s", cleaned)
	}
}

func TestSummaryPromptsAndSentenceBoundaries(t *testing.T) {
	chat := &script{text: []string{"\ufeff Go uses narrow output. \u2007", "", "Go tests pass."}}
	provider := New(Config{Chat: chat, Model: "go-configured"})
	plain, err := provider.Summarize(t.Context(), aisummary.Input{Text: "Go summary fixture", Format: aisummary.Bullets, MaxLength: 15})
	if err != nil || plain.Summary != "Go uses narrow output." || plain.WithinCap != nil || len(chat.calls[0].Messages) != 1 ||
		chat.calls[0].Model != "go-configured" || chat.calls[0].System != "You are an expert summarizer. Produce a concise bulleted list summary of the user's text.\nKeep it to roughly 15 words max.\nReturn only the summary, with no preamble, labels, or commentary." {
		t.Fatal("the plain request did not reproduce the original prompt and response")
	}
	capped, err := provider.Summarize(t.Context(), aisummary.Input{Text: "Go empty response fixture", Sentences: 2})
	if err != nil || capped.WithinCap == nil || !*capped.WithinCap || capped.Attempts != 2 ||
		*chat.calls[2].Messages[1].Text != "(no answer)" || *chat.calls[2].Messages[2].Text != "Reply with the summary only, as at most 2 sentences." {
		t.Fatal("an empty model answer did not trigger the expected retry")
	}
	for _, test := range []struct {
		input, expected string
	}{
		{"Go  keeps spaces.\u2007Next sentence.", "Go  keeps spaces."},
		{"Go keeps text. Élan follows.", "Go keeps text. Élan follows."},
		{"No complete sentence here", ""},
		{"One statement. An incomplete tail", "One statement."},
	} {
		if got := FirstSentences(test.input, 1); got != test.expected {
			t.Errorf("FirstSentences(%q) = %q, want %q", test.input, got, test.expected)
		}
	}
	if CleanSummary("*Go tests pass.") != "*Go tests pass." || MeetsCap("Ends here.}", 5) {
		t.Fatal("summary decoration or terminal punctuation drifted")
	}
}

func TestSummaryCachePersistsOnlyUsableResults(t *testing.T) {
	name := filepath.Join(t.TempDir(), "go-cache", "summaries.json")
	cache, err := OpenFileCache(name)
	if err != nil {
		t.Fatal(err)
	}
	chat := &script{text: []string{"Go tests pass."}}
	provider := New(Config{Chat: chat})
	first := aisummary.Input{Text: " Go\t source   example ", MaxWords: 5}
	same := aisummary.Input{Text: "Go source example", MaxWords: 5}
	one, err := SummarizeCached(t.Context(), first, cache, provider)
	if err != nil || one.Cached || one.Key != SummaryKey(same) {
		t.Fatal("cold cache or whitespace-normalized key failed")
	}
	if err := cache.Save(); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenFileCache(name)
	if err != nil {
		t.Fatal(err)
	}
	two, err := SummarizeCached(t.Context(), same, reopened, provider)
	if err != nil || !two.Cached || len(chat.calls) != 1 || two.Summary != one.Summary || two.Usage != nil {
		t.Fatal("summary cache did not round-trip without another model call")
	}
	limited := aisummary.Input{Text: "go shorter summary", MaxWords: 1, Attempts: 1}
	answer, err := SummarizeCached(t.Context(), limited, reopened, provider)
	if err != nil || answer.WithinCap == nil || *answer.WithinCap || len(reopened.Entries()) != 1 {
		t.Fatal("unsuitable summary was cached as accepted output")
	}
	if err := os.WriteFile(name, []byte("{bad"), 0o600); err != nil {
		t.Fatal(err)
	}
	cold, err := OpenFileCache(name)
	if err != nil || len(cold.Entries()) != 0 {
		t.Fatal("corrupt cache did not recover as a miss")
	}
}

func TestSummaryKeyMatchesTypeScriptUnicode(t *testing.T) {
	for _, test := range []struct {
		text, focus, expected string
	}{
		{"\ufeffGo\u2007 example\u0085token\u2029", "native\u2028focus", "13793c3c39c9241b3fa81021f9e99fd3b254f5a1bd22077e2923ca4829fea286"},
		{"Go example\u0085token", `native\u2028focus`, "7e6c778866d3042f8b5bd4821e2a71d296fb80524bc9d40b18f968edf55148a5"},
		{"Go example token", "native\u2028focus", "db330f5ae5f5fd714ea8b387f89d1c02502ee741ee269fdd7da3960b86b7d1e5"},
	} {
		if key := SummaryKey(aisummary.Input{Text: test.text, Focus: test.focus}); key != test.expected {
			t.Fatalf("summary key %s did not match the TypeScript reference %s", key, test.expected)
		}
	}
	if CountWords("\ufeffGo\u2007example\u0085token") != 2 || CleanSummary("\ufeffSummary: Go\u2007 works.\u2029") != "Go works." {
		t.Fatal("summary whitespace did not follow JavaScript normalization")
	}
}

func TestOpenAISummarizationLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_COMPOSITION") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires an opted-in OpenAI chat credential")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions", DefaultModel: "gpt-4.1-mini", APIKey: os.Getenv("OPENAI_API_KEY")})
	if err != nil {
		t.Fatal("could not initialize OpenAI chat")
	}
	result, err := New(Config{Chat: chat}).Summarize(t.Context(), aisummary.Input{Format: aisummary.TLDR, MaxWords: 20,
		Text: "Go test fixture: A town library is open on Saturday. Families can borrow books and attend a free science workshop. The event starts at noon."})
	if err != nil || result.WithinCap == nil || !*result.WithinCap || CountWords(result.Summary) > 20 ||
		!strings.Contains(strings.ToLower(result.Summary), "library") {
		t.Fatalf("live semantic summarizer did not produce the bounded library summary: %v", err)
	}
}
