package llm

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aiagents"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type scriptedChat func(context.Context, ai.Chat, ai.Emit) error

func (scriptedChat) Name() string { return "go-agent-model" }
func (f scriptedChat) Chat(ctx context.Context, request ai.Chat, emit ai.Emit) error {
	return f(ctx, request, emit)
}

func events(emit ai.Emit, program ...ai.Event) error {
	for _, event := range program {
		if err := emit(event); err != nil {
			return err
		}
	}
	return nil
}

func sampleTool(execute func(context.Context, json.RawMessage) (any, error)) aiagents.Tool {
	return aiagents.Tool{
		Name: "lookup_fixture", Description: "Read the value stored at the fixture key",
		Schema:  json.RawMessage(`{"type":"object","properties":{"key":{"type":"string"}},"required":["key"],"additionalProperties":false}`),
		Execute: execute,
	}
}

func TestLLMAgentPreservesToolHistoryAndBoundedSynthesis(t *testing.T) {
	registry := new(bond.Registry)
	turns := 0
	model := scriptedChat(func(_ context.Context, request ai.Chat, emit ai.Emit) error {
		turns++
		if request.Model != "go-model" || request.MaxTokens != 1800 || !request.CachePrompt ||
			request.Thinking == nil || request.Thinking.Effort != "high" || request.Messages[0].Role != ai.System {
			t.Fatal("model options or system message were lost")
		}
		if turns == 1 {
			if len(request.Tools) != 1 || len(request.Messages) != 2 {
				t.Fatal("first turn did not carry the declared tool and initial task")
			}
			return events(emit,
				ai.Event{Type: "thinking", Content: "Inspect the fixture."},
				ai.Event{Type: "tool_use", ID: "go-call", Name: "lookup_fixture", Signature: "go-sig", Input: json.RawMessage(`{"key":"go-expected"}`)},
				ai.Event{Type: "usage", Usage: &ai.Usage{InputTokens: 2}},
				ai.Event{Type: "done", Usage: &ai.Usage{InputTokens: 5, OutputTokens: 6, CacheCreationTokens: 1}})
		}
		if turns != 2 || len(request.Tools) != 0 || len(request.Messages) != 5 {
			t.Fatal("final synthesis did not make exactly one tool-free turn with all prior messages")
		}
		prior, outcome, directive := request.Messages[2], request.Messages[3], request.Messages[4]
		if prior.Reasoning != "Inspect the fixture." || len(prior.Blocks) != 1 || prior.Blocks[0].Signature != "go-sig" ||
			len(outcome.Blocks) != 1 || outcome.Blocks[0].ToolUseID != "go-call" || directive.Text == nil ||
			!strings.Contains(*directive.Text, "step budget is exhausted") {
			t.Fatal("model did not receive its signed tool history and synthesis instruction")
		}
		var excerpt string
		if json.Unmarshal(outcome.Blocks[0].Result, &excerpt) != nil || !strings.HasPrefix(excerpt, "go\n\n[Truncated") ||
			strings.Contains(excerpt, "🧪") || strings.Contains(excerpt, "secret-free remainder") {
			t.Fatalf("tool response split a code point or was not bounded: %q", excerpt)
		}
		return events(emit, ai.Event{Type: "text", Content: "The fixture matched."},
			ai.Event{Type: "done", Usage: &ai.Usage{InputTokens: 7, OutputTokens: 3, CachedTokens: 2}})
	})
	if err := bond.RegisterNamed(registry, ai.Category, "go-explicit", model); err != nil {
		t.Fatal(err)
	}
	var performed, forwarded int
	limit := 3
	result, err := New(registry).Run(t.Context(), aiagents.Input{
		Task: "Read the fixture.", System: "Use only test data.", Provider: "go-explicit", Model: "go-model",
		Thinking: &ai.Thinking{Effort: "high"}, MaxTokens: 1800, CachePrompt: true, MaxSteps: 1, MaxToolResultChars: &limit,
		FinalSynthesisOnBudgetExhaustion: true,
		OnEvent: func(event ai.Event) error {
			forwarded++
			return nil
		},
		Tools: []aiagents.Tool{sampleTool(func(_ context.Context, raw json.RawMessage) (any, error) {
			performed++
			if string(raw) != `{"key":"go-expected"}` {
				t.Fatal("tool execution did not receive the original arguments")
			}
			return "go🧪secret-free remainder", nil
		})},
	})
	if err != nil || result.Output != "The fixture matched." || len(result.Steps) != 1 || performed != 1 || forwarded != 6 ||
		result.Usage.InputTokens != 12 || result.Usage.OutputTokens != 9 || result.Usage.CachedTokens != 2 ||
		result.Usage.CacheCreationTokens != 1 || result.Steps[0].ToolCalls[0].Result != "go🧪secret-free remainder" {
		t.Fatalf("agent lost output, full result, events, or usage: %+v %v", result, err)
	}
}

func TestLLMAgentRejectsInvalidToolInputsAndKeepsFailureUsage(t *testing.T) {
	registry := new(bond.Registry)
	step := 0
	model := scriptedChat(func(_ context.Context, request ai.Chat, emit ai.Emit) error {
		step++
		if step == 1 {
			return events(emit,
				ai.Event{Type: "tool_use", ID: "go-invalid", Name: "lookup_fixture", Input: json.RawMessage(`{"key":99}`)},
				ai.Event{Type: "tool_use", ID: "go-unknown", Name: "unknown_tool", Input: json.RawMessage(`{}`)},
				ai.Event{Type: "done", Usage: &ai.Usage{InputTokens: 6, OutputTokens: 9}})
		}
		blocks := request.Messages[len(request.Messages)-1].Blocks
		if len(blocks) != 2 || !strings.Contains(string(blocks[0].Result), "schema validation") ||
			!strings.Contains(string(blocks[1].Result), "unknown tool") {
			t.Fatal("tool failures were not sent to the model")
		}
		return events(emit,
			ai.Event{Type: "usage", Usage: &ai.Usage{InputTokens: 3, OutputTokens: 1}},
			ai.Event{Type: "usage", Usage: &ai.Usage{InputTokens: 7, OutputTokens: 2, ReasoningTokens: 1}},
			ai.Event{Type: "error", Content: "fixture problem"})
	})
	if err := bond.Register(registry, ai.Category, model); err != nil {
		t.Fatal(err)
	}
	_, err := New(registry).Run(t.Context(), aiagents.Input{Task: "Read test values.",
		Tools: []aiagents.Tool{sampleTool(func(context.Context, json.RawMessage) (any, error) {
			t.Error("malformed model arguments reached the tool")
			return nil, nil
		})}})
	var partial *RunError
	if !errors.Is(err, ai.ErrProvider) || !errors.As(err, &partial) || len(partial.Steps) != 1 ||
		len(partial.Steps[0].ToolCalls) != 2 || !partial.Steps[0].ToolCalls[0].IsError || !partial.Steps[0].ToolCalls[1].IsError ||
		partial.Usage.InputTokens != 13 || partial.Usage.OutputTokens != 11 || partial.Usage.ReasoningTokens != 1 {
		t.Fatalf("failure lost recoverable tool results or billable usage: %v", err)
	}
}

func TestLLMAgentProviderFailureAndSynthesisToolGuard(t *testing.T) {
	registry := new(bond.Registry)
	if _, err := New(registry).Run(t.Context(), aiagents.Input{Task: "Run a fixture."}); !errors.Is(err, ai.ErrProviderConfig) {
		t.Fatalf("missing provider fallback was not rejected: %v", err)
	}
	working := atomic.Int64{}
	model := scriptedChat(func(_ context.Context, _ ai.Chat, emit ai.Emit) error {
		return events(emit,
			ai.Event{Type: "text", Content: "May I run a tool?"},
			ai.Event{Type: "tool_use", ID: "go-repeated", Name: "lookup_fixture", Input: json.RawMessage(`{"key":"go-fixture"}`)},
			ai.Event{Type: "done", Usage: &ai.Usage{InputTokens: 2, OutputTokens: 1}})
	})
	if err := bond.Register(registry, ai.Category, model); err != nil {
		t.Fatal(err)
	}
	input := aiagents.Input{Task: "Find the sample.", MaxSteps: 1, FinalSynthesisOnBudgetExhaustion: true,
		Tools: []aiagents.Tool{sampleTool(func(context.Context, json.RawMessage) (any, error) {
			working.Add(1)
			return "go-fixture", nil
		})}}
	_, err := New(registry).Run(t.Context(), input)
	var partial *RunError
	if !errors.Is(err, ErrSynthesisTool) || !errors.As(err, &partial) || len(partial.Steps) != 1 ||
		partial.Usage.InputTokens != 4 || working.Load() != 1 {
		t.Fatalf("exhausted synthesis executed another tool or lost metering: %v", err)
	}
	unsafe := input
	unsafe.Tools = []aiagents.Tool{{Name: "remote_schema", Execute: func(context.Context, json.RawMessage) (any, error) {
		return nil, nil
	}, Schema: json.RawMessage(`{"$ref":"file:///go-fixture-should-not-load"}`)}}
	if _, err := New(registry).Run(t.Context(), unsafe); !errors.Is(err, aiagents.ErrInput) || working.Load() != 1 {
		t.Fatal("remote schema references were allowed in tool contracts")
	}
}

func TestLiveLLMWithKnownTool(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LLM_AGENT") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires the enabled OpenAI model credential")
	}
	client, err := opencompat.New(opencompat.Config{
		Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions", APIKey: os.Getenv("OPENAI_API_KEY"),
		DefaultModel: "gpt-4.1-mini", IncludeUsage: true, Timeout: time.Minute,
	})
	if err != nil {
		t.Fatal("could not configure the live model adapter")
	}
	registry := new(bond.Registry)
	if err := bond.Register(registry, ai.Category, client); err != nil {
		t.Fatal(err)
	}
	var executed atomic.Int64
	result, err := New(registry).Run(t.Context(), aiagents.Input{
		Task:     "Use lookup_fixture with key go-sample exactly once. Reply with the value returned by the tool.",
		MaxSteps: 3, MaxTokens: 150,
		Tools: []aiagents.Tool{sampleTool(func(_ context.Context, args json.RawMessage) (any, error) {
			var input struct{ Key string }
			if json.Unmarshal(args, &input) != nil || input.Key != "go-sample" {
				return nil, aiagents.ErrInput
			}
			executed.Add(1)
			return "go-cedar-verified", nil
		})},
	})
	if err != nil || !strings.Contains(result.Output, "go-cedar-verified") || executed.Load() != 1 ||
		result.Usage.InputTokens <= 0 || result.Usage.OutputTokens <= 0 || len(result.Steps) != 1 {
		t.Fatal("live model did not execute the scoped lookup and return a metered answer")
	}
}
