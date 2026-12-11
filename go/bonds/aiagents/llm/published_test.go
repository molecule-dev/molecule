package llm

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aiagents"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestPublishedAgentSynthesisAndToolResult(t *testing.T) {
	dir := os.Getenv("MOLECULE_TEST_AI_AGENT_NODE_DIR")
	if dir == "" {
		t.Skip("requires the pinned TypeScript LLM agent provider")
	}
	type trace struct {
		Instruction, Excerpt, Output string
		ToolCall                     map[string]any
		Usage                        ai.Usage
	}
	const node = `
import assert from 'node:assert/strict';
import {setProvider} from '@molecule/api-ai';
import {provider} from '@molecule/api-ai-agents-llm';
const retained = {go:'<Z>'};
const trace = {};
let turns = 0;
setProvider({name:'go-fixture', async *chat(request) {
  turns++;
  if (turns === 1) {
    assert.equal(request.tools.length,1);
    yield {type:'thinking', content:'Go fixture reasoning'};
    yield {type:'tool_use', id:'go-tool', name:'lookup_fixture', input:{key:'go-key'}};
    yield {type:'done', usage:{inputTokens:5,outputTokens:4,cacheCreationInputTokens:2}};
  } else {
    assert.equal(request.tools,undefined);
    assert.equal(request.messages.at(-3).reasoning,'Go fixture reasoning');
    trace.excerpt = request.messages.at(-2).content[0].content;
    trace.instruction = request.messages.at(-1).content;
    yield {type:'text', content:'Go fixture answer'};
    yield {type:'done', usage:{inputTokens:7,outputTokens:3,cacheReadInputTokens:1}};
  }
}});
const result = await provider.run({task:'Look up the Go fixture.',maxSteps:1,maxToolResultChars:9,finalSynthesisOnBudgetExhaustion:true,tools:[{
  name:'lookup_fixture', description:'Read a fixture', input_schema:{type:'object'}, execute:({key})=>{assert.equal(key,'go-key'); return retained;}
}]});
assert.equal(turns,2);
process.stdout.write(JSON.stringify({...trace,output:result.output,toolCall:result.steps[0].toolCalls[0],usage:result.usage}));
`
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", node)
	command.Dir = dir
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.Output()
	var published trace
	if err != nil || json.Unmarshal(output, &published) != nil || published.Instruction == "" || published.Excerpt == "" {
		t.Fatal("the published agent did not finish its isolated two-turn fixture")
	}
	registry := new(bond.Registry)
	var actual trace
	turns := 0
	model := scriptedChat(func(_ context.Context, request ai.Chat, emit ai.Emit) error {
		turns++
		if turns == 1 {
			return events(emit, ai.Event{Type: "thinking", Content: "Go fixture reasoning"},
				ai.Event{Type: "tool_use", ID: "go-tool", Name: "lookup_fixture", Input: json.RawMessage(`{"key":"go-key"}`)},
				ai.Event{Type: "done", Usage: &ai.Usage{InputTokens: 5, OutputTokens: 4, CacheCreationTokens: 2}})
		}
		if len(request.Tools) != 0 || len(request.Messages) != 4 || request.Messages[1].Reasoning != "Go fixture reasoning" {
			t.Fatal("the Go synthesis did not retain history and withdraw its tool list")
		}
		if request.Messages[3].Text == nil || len(request.Messages[2].Blocks) != 1 ||
			json.Unmarshal(request.Messages[2].Blocks[0].Result, &actual.Excerpt) != nil {
			t.Fatal("the Go synthesis did not receive the bounded tool result and final instruction")
		}
		actual.Instruction = *request.Messages[3].Text
		return events(emit, ai.Event{Type: "text", Content: "Go fixture answer"},
			ai.Event{Type: "done", Usage: &ai.Usage{InputTokens: 7, OutputTokens: 3, CachedTokens: 1}})
	})
	if err := bond.Register[ai.Provider](registry, ai.Category, model); err != nil {
		t.Fatal(err)
	}
	limit := 9
	result, err := New(registry).Run(ctx, aiagents.Input{Task: "Look up the Go fixture.", MaxSteps: 1, MaxToolResultChars: &limit,
		FinalSynthesisOnBudgetExhaustion: true, Tools: []aiagents.Tool{sampleTool(func(context.Context, json.RawMessage) (any, error) {
			return map[string]string{"go": "<Z>"}, nil
		})},
	})
	if err != nil || turns != 2 || len(result.Steps) != 1 || len(result.Steps[0].ToolCalls) != 1 {
		t.Fatal("the Go agent did not finish its isolated two-turn fixture")
	}
	toolCall, err := json.Marshal(result.Steps[0].ToolCalls[0])
	if err != nil || json.Unmarshal(toolCall, &actual.ToolCall) != nil {
		t.Fatal("the Go tool call could not be serialized")
	}
	actual.Output, actual.Usage = result.Output, result.Usage
	if !reflect.DeepEqual(actual, published) {
		t.Fatal("the Go and published agent differed on final synthesis, result truncation, retention, or metering")
	}
}
