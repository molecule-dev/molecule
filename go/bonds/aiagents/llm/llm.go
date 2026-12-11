// Package llm implements bounded tool-calling conversations over an AI bond.
package llm

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aiagents"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const defaultSteps = 10
const synthesisRequest = "The step budget is exhausted and no further tool calls are allowed. Do not request more tools. " +
	"Answer now, using only the evidence already gathered in this conversation, and briefly state anything you had to leave unchecked."
const exhaustedOutput = "Agent stopped: step budget exhausted before a final answer."

var (
	ErrSynthesisTool        = errors.New("AI agents: final synthesis requested a tool after the step budget")
	ErrSynthesisEmpty       = errors.New("AI agents: final synthesis produced no answer")
	ErrSynthesisThoughtOnly = errors.New("AI agents: final synthesis produced reasoning without an answer")
	toolName                = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

type Provider struct {
	registry *bond.Registry
}

var _ aiagents.Provider = (*Provider)(nil)

func New(registry *bond.Registry) *Provider { return &Provider{registry: registry} }
func (*Provider) Name() string              { return "llm" }

// RunError carries the partial transcript and usage when execution fails.
type RunError struct {
	Cause error
	Usage ai.Usage
	Steps []aiagents.Step
}

func (e *RunError) Error() string { return e.Cause.Error() }
func (e *RunError) Unwrap() error { return e.Cause }

type tool struct {
	run      func(context.Context, json.RawMessage) (any, error)
	validate *jsonschema.Schema
}

type localSchemasOnly struct{}

func (localSchemasOnly) Load(string) (any, error) { return nil, aiagents.ErrInput }

func prepareTools(inputs []aiagents.Tool) (map[string]tool, []ai.Tool, error) {
	ready := make(map[string]tool, len(inputs))
	declared := make([]ai.Tool, 0, len(inputs))
	for _, input := range inputs {
		if !toolName.MatchString(input.Name) || input.Execute == nil {
			return nil, nil, aiagents.ErrInput
		}
		if _, exists := ready[input.Name]; exists {
			return nil, nil, aiagents.ErrInput
		}
		var specification map[string]any
		if json.Unmarshal(input.Schema, &specification) != nil || specification == nil {
			return nil, nil, aiagents.ErrInput
		}
		const root = "https://schema.invalid/tool.json"
		compiler := jsonschema.NewCompiler()
		compiler.UseLoader(localSchemasOnly{})
		if err := compiler.AddResource(root, specification); err != nil {
			return nil, nil, aiagents.ErrInput
		}
		schema, err := compiler.Compile(root)
		if err != nil {
			return nil, nil, aiagents.ErrInput
		}
		ready[input.Name] = tool{run: input.Execute, validate: schema}
		declared = append(declared, ai.Tool{Name: input.Name, Description: input.Description, Schema: bytes.Clone(input.Schema)})
	}
	return ready, declared, nil
}

func (p *Provider) chat(name string) (ai.Provider, error) {
	if p.registry == nil {
		return nil, ai.ErrProviderConfig
	}
	if name != "" {
		provider, found := bond.GetNamed[ai.Provider](p.registry, ai.Category, name)
		if !found {
			return nil, ai.ErrProviderConfig
		}
		return provider, nil
	}
	provider, found := bond.Get[ai.Provider](p.registry, ai.Category)
	if !found {
		return nil, ai.ErrProviderConfig
	}
	return provider, nil
}

func (p *Provider) Run(ctx context.Context, input aiagents.Input) (aiagents.Result, error) {
	if err := input.Validate(); err != nil {
		return aiagents.Result{}, err
	}
	if input.MaxToolResultChars != nil && *input.MaxToolResultChars < 1 ||
		input.Temperature != nil && (math.IsNaN(*input.Temperature) || math.IsInf(*input.Temperature, 0)) ||
		input.Thinking != nil && input.Thinking.Effort == "" && input.Thinking.BudgetTokens < 1 {
		return aiagents.Result{}, aiagents.ErrInput
	}
	ready, declared, err := prepareTools(input.Tools)
	if err != nil {
		return aiagents.Result{}, err
	}
	provider, err := p.chat(input.Provider)
	if err != nil {
		return aiagents.Result{}, err
	}
	conversation := slices.Clone(input.Messages)
	if len(conversation) == 0 {
		conversation = []ai.Message{{Role: ai.User, Text: &input.Task}}
	}
	if input.System != "" {
		conversation = append([]ai.Message{{Role: ai.System, Text: &input.System}}, conversation...)
	}
	request := ai.Chat{
		Model: input.Model, Messages: conversation, Tools: declared, Temperature: input.Temperature, MaxTokens: input.MaxTokens,
		NonStreaming: input.NonStreaming, Thinking: input.Thinking, CachePrompt: input.CachePrompt,
	}
	steps := input.MaxSteps
	if steps == 0 {
		steps = defaultSteps
	}
	return run(ctx, provider, request, input, ready, steps)
}

type turn struct {
	text, thinking string
	tools          []ai.Block
	usage          ai.Usage
}

func readTurn(ctx context.Context, provider ai.Provider, request ai.Chat, events ai.Emit) (turn, error) {
	var text, thinking strings.Builder
	var current turn
	done := false
	seenError := false
	err := provider.Chat(ctx, request, func(event ai.Event) error {
		if done {
			return ai.ErrIncomplete
		}
		switch event.Type {
		case "text":
			text.WriteString(event.Content)
		case "thinking":
			thinking.WriteString(event.Content)
		case "usage", "done":
			if event.Usage != nil {
				current.usage = *event.Usage
			}
			done = event.Type == "done"
		case "error":
			seenError = true
		case "tool_use":
			current.tools = append(current.tools, ai.Block{
				Type: "tool_use", ID: event.ID, Name: event.Name, Input: bytes.Clone(event.Input), Signature: event.Signature,
			})
		}
		if events != nil {
			if err := events(event); err != nil {
				return err
			}
		}
		return ctx.Err()
	})
	current.text, current.thinking = text.String(), thinking.String()
	if err != nil {
		return current, err
	}
	if seenError {
		return current, ai.ErrProvider
	}
	if !done {
		return current, ai.ErrIncomplete
	}
	return current, ctx.Err()
}

func addUsage(total *ai.Usage, current ai.Usage) {
	total.InputTokens += current.InputTokens
	total.OutputTokens += current.OutputTokens
	total.CachedTokens += current.CachedTokens
	total.CacheCreationTokens += current.CacheCreationTokens
	total.ReasoningTokens += current.ReasoningTokens
	total.WebSearchRequests += current.WebSearchRequests
	if current.MeteredOutputTokens != nil {
		if total.MeteredOutputTokens == nil {
			sum := *current.MeteredOutputTokens
			total.MeteredOutputTokens = &sum
		} else {
			*total.MeteredOutputTokens += *current.MeteredOutputTokens
		}
	}
}

func run(ctx context.Context, provider ai.Provider, request ai.Chat, input aiagents.Input, ready map[string]tool, limit int) (aiagents.Result, error) {
	result := aiagents.Result{Steps: []aiagents.Step{}}
	failed := func(cause error) (aiagents.Result, error) {
		return aiagents.Result{}, &RunError{Cause: cause, Usage: result.Usage, Steps: result.Steps}
	}
	lastText := exhaustedOutput
	seen := make(map[string]bool)
	for range limit {
		if err := ctx.Err(); err != nil {
			return failed(err)
		}
		current, err := readTurn(ctx, provider, request, input.OnEvent)
		addUsage(&result.Usage, current.usage)
		if err != nil {
			return failed(err)
		}
		if len(current.tools) == 0 {
			result.Output = current.text
			return result, nil
		}
		if current.text != "" {
			lastText = current.text
		}
		for _, call := range current.tools {
			if call.ID == "" || seen[call.ID] || call.Name == "" || !json.Valid(call.Input) {
				return failed(ai.ErrIncomplete)
			}
			seen[call.ID] = true
		}
		assistant := make([]ai.Block, 0, 1+len(current.tools))
		if current.text != "" {
			assistant = append(assistant, ai.Block{Type: "text", Text: current.text})
		}
		assistant = append(assistant, current.tools...)
		request.Messages = append(request.Messages, ai.Message{Role: ai.Assistant, Blocks: assistant, Reasoning: current.thinking})
		step, blocks, err := invokeTools(ctx, ready, current, input.MaxToolResultChars)
		if err != nil {
			return failed(err)
		}
		result.Steps = append(result.Steps, step)
		request.Messages = append(request.Messages, ai.Message{Role: ai.User, Blocks: blocks})
	}
	if !input.FinalSynthesisOnBudgetExhaustion {
		result.Output = lastText
		return result, nil
	}
	if err := ctx.Err(); err != nil {
		return failed(err)
	}
	request.Tools = nil
	instruction := synthesisRequest
	request.Messages = append(request.Messages, ai.Message{Role: ai.User, Text: &instruction})
	last, err := readTurn(ctx, provider, request, input.OnEvent)
	addUsage(&result.Usage, last.usage)
	if err != nil {
		return failed(err)
	}
	if len(last.tools) > 0 {
		return failed(ErrSynthesisTool)
	}
	if strings.TrimSpace(last.text) == "" {
		if strings.TrimSpace(last.thinking) != "" {
			return failed(ErrSynthesisThoughtOnly)
		}
		return failed(ErrSynthesisEmpty)
	}
	result.Output = last.text
	return result, nil
}

func invokeTools(ctx context.Context, ready map[string]tool, current turn, limit *int) (aiagents.Step, []ai.Block, error) {
	step := aiagents.Step{Text: current.text, ToolCalls: make([]aiagents.ToolCall, 0, len(current.tools))}
	blocks := make([]ai.Block, 0, len(current.tools))
	for _, call := range current.tools {
		if err := ctx.Err(); err != nil {
			return step, blocks, err
		}
		value, failed := execute(ctx, ready[call.Name], call.Input)
		step.ToolCalls = append(step.ToolCalls, aiagents.ToolCall{
			ID: call.ID, Name: call.Name, Input: bytes.Clone(call.Input), Result: value, IsError: failed,
		})
		text, ok := value.(string)
		if !ok {
			var raw bytes.Buffer
			encoder := json.NewEncoder(&raw)
			encoder.SetEscapeHTML(false)
			if err := encoder.Encode(value); err != nil {
				text = `"The tool result could not be serialized."`
			} else {
				text = strings.TrimSuffix(raw.String(), "\n")
			}
		}
		if limit != nil {
			text = boundResult(text, *limit)
		}
		output, _ := json.Marshal(text)
		blocks = append(blocks, ai.Block{Type: "tool_result", ToolUseID: call.ID, Result: output})
	}
	return step, blocks, ctx.Err()
}

func execute(ctx context.Context, target tool, raw json.RawMessage) (any, bool) {
	if target.run == nil {
		return "Error: unknown tool.", true
	}
	var value any
	reader := json.NewDecoder(bytes.NewReader(raw))
	reader.UseNumber()
	if reader.Decode(&value) != nil || target.validate.Validate(value) != nil {
		return "Error: tool input failed schema validation.", true
	}
	out, err := target.run(ctx, bytes.Clone(raw))
	if err != nil {
		return "Error: tool execution failed.", true
	}
	return out, false
}

func boundResult(text string, limit int) string {
	cut, shown, total := len(text), 0, 0
	for index, r := range text {
		span := 1
		if r > 0xffff {
			span = 2
		}
		if cut == len(text) && total+span > limit {
			cut, shown = index, total
		}
		total += span
	}
	if cut == len(text) {
		return text
	}
	return text[:cut] + fmt.Sprintf("\n\n[Truncated: %d of %d characters shown. The complete result is retained outside this conversation; "+
		"call the tool again with a narrower range or smaller scope to read the rest.]", shown, total)
}
