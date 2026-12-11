package conformance_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/bonds/aidecisions/llm"
	"github.com/molecule-dev/molecule/go/bonds/aidecisions/molecule"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aidecisions"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

type chatFunc func(context.Context, ai.Chat, ai.Emit) error

func (chatFunc) Name() string { return "go-decision-fixture" }
func (chat chatFunc) Chat(ctx context.Context, input ai.Chat, emit ai.Emit) error {
	return chat(ctx, input, emit)
}

func TestLLMDecisionsNamedProviderAndProbabilities(t *testing.T) {
	var registry bond.Registry
	var selected atomic.Int32
	addFixture := func() chatFunc {
		return func(_ context.Context, input ai.Chat, emit ai.Emit) error {
			selected.Add(1)
			if input.Model != "go-request-model" || input.Temperature != nil || !input.NonStreaming || len(input.Messages) != 2 ||
				len(input.Messages[1].Blocks) != 2 || input.Messages[1].Blocks[0].MediaType != "image/png" ||
				!strings.Contains(input.Messages[1].Blocks[1].Text, `"fixture":"a message about an invoice"`) {
				t.Error("decision chat call lost model, options, or images")
			}
			value := "```json\n" + `{"department":{"probabilities":{"billing":"0.72","technical":0.18}},"urgency":{"probabilities":[0,0,0]},"__proto__":{"probability":"0.2"}}` + "\n```"
			if err := emit(ai.Event{Type: "text", Content: value}); err != nil {
				return err
			}
			return emit(ai.Event{Type: "done", Usage: &ai.Usage{InputTokens: 10, OutputTokens: 20}})
		}
	}
	if err := bond.RegisterNamed[ai.Provider](&registry, ai.Category, "go-chat", addFixture()); err != nil {
		t.Fatal(err)
	}
	provider := llm.New(llm.Config{Registry: &registry, Provider: "go-chat", Model: "go-default-model"})
	input := testQuestions(t, true)
	input.Model = "go-request-model"
	result, err := provider.Decide(t.Context(), input)
	if err != nil || result.Usage == nil || result.Usage.OutputTokens != 20 {
		t.Fatalf("LLM decisions did not retain usage: %v", err)
	}
	choice, choiceOK := result.Answers["department"].(aidecisions.ChoiceAnswer)
	score, scoreOK := result.Answers["urgency"].(aidecisions.ScoreAnswer)
	yes, yesOK := result.Answers["__proto__"].(aidecisions.YesNoAnswer)
	if !choiceOK || choice.Choice != "billing" || math.Abs(choice.Confidence-.8) > 1e-12 || !scoreOK || math.Abs(score.Score-1) > 1e-12 ||
		!yesOK || yes.Answer || yes.Confidence != .8 || selected.Load() != 1 {
		t.Fatal("LLM output did not normalize to typed probabilities")
	}
	broken := chatFunc(func(_ context.Context, _ ai.Chat, emit ai.Emit) error {
		if err := emit(ai.Event{Type: "text", Content: `{"department":{"probabilities":{"billing":1}}}`}); err != nil {
			return err
		}
		return emit(ai.Event{Type: "done"})
	})
	if err := bond.ReplaceNamed[ai.Provider](&registry, ai.Category, "go-chat", broken); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Decide(t.Context(), input); !errors.Is(err, aidecisions.ErrResponse) {
		t.Fatal("replaced named provider or missing question response handled incorrectly")
	}
}

func TestLLMDecisionModelOutputAndDirectProvider(t *testing.T) {
	want := `{"text":"}\"{","nested":{"amount":42}}`
	for _, fixture := range []struct{ input, object string }{
		{"Answer: " + want + ` notes {}`, want},
		{"Prose {}\n```JSON\n" + want + "\n```", want},
		{"incomplete {", ""},
		{"no JSON object", ""},
	} {
		if object, ok := llm.ExtractJSONObject(fixture.input); object != fixture.object || ok != (fixture.object != "") {
			t.Fatal("extracting the first balanced object changed")
		}
	}
	const nestedState = `{"list":[{"labels":[["go-nested"]]}]}`
	var reply = `{"valid":{"probability":null}}`
	temperature := .22
	provider := llm.New(llm.Config{Model: "go-default-model", Temperature: &temperature,
		Chat: chatFunc(func(_ context.Context, request ai.Chat, emit ai.Emit) error {
			if request.Model != "go-default-model" || request.Temperature == nil || *request.Temperature != .22 ||
				len(request.Messages) != 2 || request.Messages[1].Text == nil || !strings.Contains(*request.Messages[1].Text, nestedState) {
				t.Error("direct provider lost compact state, model, or explicit temperature")
			}
			if err := emit(ai.Event{Type: "text", Content: reply}); err != nil {
				return err
			}
			return emit(ai.Event{Type: "done"})
		})})
	temperature = 1 // configuration is copied independently of caller changes
	state := json.RawMessage("{\n  \"list\": [\n {\"labels\": [[\"go-nested\"]]}\n ]\n}")
	input := aidecisions.Input{State: state, Questions: map[string]aidecisions.Question{"valid": aidecisions.YesNo("Is this a fixture?", "", "")}}
	result, err := provider.Decide(t.Context(), input)
	if err != nil {
		t.Fatal(err)
	}
	if answer, ok := result.Answers["valid"].(aidecisions.YesNoAnswer); !ok || answer.Probability != 0 || answer.Answer || answer.Confidence != 1 {
		t.Fatal("defined zero probability was lost")
	}
	for _, invalid := range []string{`{"valid":{}}`, `{"valid":`, "output with no JSON"} {
		reply = invalid
		if _, err := provider.Decide(t.Context(), input); !errors.Is(err, aidecisions.ErrResponse) {
			t.Fatal("unusable model output did not return the typed contract error")
		}
	}
}

func TestMoleculeHostedDecisionProtocolAndLimits(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/services/ai-decisions/decide" || r.Header.Get("Authorization") != "Bearer go-fixture-key" {
			t.Error("hosted decisions route or authorization changed")
		}
		var body map[string]json.RawMessage
		if json.NewDecoder(r.Body).Decode(&body) != nil || body["model"] != nil || string(body["minConfidence"]) != "0.8" ||
			!strings.Contains(string(body["questions"]), `"type":"yesNo"`) || !strings.Contains(string(body["images"]), `"mimeType":"image/png"`) {
			t.Error("hosted decisions request shape changed")
		}
		w.Header().Set("Content-Type", "application/json")
		switch calls.Add(1) {
		case 2:
			w.WriteHeader(http.StatusTooManyRequests)
			fmt.Fprint(w, `{"errorKey":"hostedServices.error.rateLimited","error":"private hosted detail"}`)
			return
		case 3:
			w.WriteHeader(http.StatusPaymentRequired)
			fmt.Fprint(w, `{"errorKey":"broker.error.budgetExceeded","error":"private hosted detail"}`)
			return
		}
		fmt.Fprint(w, `{"model":"go-broker","usage":{"inputTokens":21,"outputTokens":9},"answers":{`+
			`"department":{"type":"choice","choice":"billing","probabilities":{"billing":0.7,"technical":0.3}},`+
			`"urgency":{"type":"score","level":2,"score":1.3,"probabilities":[0.11,0.22,0.67]},`+
			`"__proto__":{"type":"yesNo","probability":0.95,"answer":true,"confidence":0.81,"lowConfidence":false}}}`)
	}))
	defer server.Close()
	provider, err := molecule.New(molecule.Config{APIKey: "go-fixture-key", ServicesURL: server.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal(err)
	}
	input := testQuestions(t, true)
	input.Model = "go-ignored-model"
	result, err := provider.Decide(t.Context(), input)
	if err != nil || result.Model != "go-broker" || result.Usage == nil || result.Usage.InputTokens != 21 || len(result.Answers) != 3 {
		t.Fatalf("hosted decision response changed: %v", err)
	}
	verdict, ok := result.Answers["__proto__"].(aidecisions.YesNoAnswer)
	if !ok || !verdict.Answer || verdict.Confidence != .81 || verdict.LowConfidence == nil || *verdict.LowConfidence {
		t.Fatal("hosted decision lost its explicit answer or confidence")
	}
	large := input
	large.State = aidecisions.TextState(strings.Repeat("a", molecule.MaxStateChars+1))
	var failure *hostedwire.ServiceError
	if _, err = provider.Decide(t.Context(), large); !errors.As(err, &failure) || failure.Status != http.StatusRequestEntityTooLarge || calls.Load() != 1 {
		t.Fatal("oversized state reached hosted decisions")
	}
	if _, err = provider.Decide(t.Context(), input); !errors.As(err, &failure) || failure.Status != http.StatusTooManyRequests ||
		failure.Key != "hostedServices.error.rateLimited" || strings.Contains(err.Error(), "private") || calls.Load() != 2 {
		t.Fatal("hosted decision refused request returned an unsafe or incorrect error")
	}
	var public *molecule.ServiceError
	if _, err = provider.Decide(t.Context(), input); !errors.As(err, &public) || public.Status != http.StatusPaymentRequired ||
		public.ErrorKey != "broker.error.budgetExceeded" || !strings.Contains(public.Error(), "allowance") || strings.Contains(public.Error(), "private") {
		t.Fatal("allowance refusal lost its typed status, stable key, or guidance")
	}
	if _, err = molecule.New(molecule.Config{APIKey: "go-fixture-key", ServicesURL: "http://example.com/api/v1/services"}); err == nil {
		t.Fatal("public cleartext services URL was accepted")
	}
	t.Setenv("MOLECULE_API_KEY", "")
	provider, err = molecule.New(molecule.Config{ServicesURL: server.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = provider.Decide(t.Context(), input); !errors.As(err, &public) || public.Status != http.StatusUnauthorized || calls.Load() != 3 {
		t.Fatal("missing API key reached the upstream service")
	}
}

func TestMoleculeHostedDecisionCancellation(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		_, _ = io.Copy(io.Discard, request.Body)
		select {
		case <-request.Context().Done():
		case <-time.After(time.Second):
			t.Error("upstream context was not canceled")
		}
	}))
	defer server.Close()
	provider, err := molecule.New(molecule.Config{APIKey: "go-fixture-key", ServicesURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if _, err := provider.Decide(ctx, testQuestions(t, false)); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("cancellation did not preserve the caller's deadline")
	}
}

func TestLLMDecisionLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_DECISION_LLM") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires an explicitly enabled OpenAI credential")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions",
		APIKey: os.Getenv("OPENAI_API_KEY"), DefaultModel: "gpt-4.1-mini"})
	if err != nil {
		t.Fatal(err)
	}
	provider := llm.New(llm.Config{Chat: chat})
	result, err := provider.Decide(t.Context(), aidecisions.Input{State: aidecisions.TextState("Please send me a copy of invoice 42."),
		Questions: map[string]aidecisions.Question{"billing": aidecisions.YesNo("Is the message asking for a copy of an invoice?", "", "")}})
	if err != nil {
		t.Fatal(err)
	}
	verdict, ok := result.Answers["billing"].(aidecisions.YesNoAnswer)
	if !ok || !verdict.Answer || result.Usage == nil || result.Usage.OutputTokens == 0 {
		t.Fatal("live model did not return a metered billing decision")
	}
}
