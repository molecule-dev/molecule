package opencompat_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
)

func TestMoonshotMatchesPublishedChatCompletions(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_MOONSHOT_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript Moonshot provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published Moonshot provider")
	}
	const key = "go-moonshot-reference-key"
	t.Setenv("KIMI_REASONING_EFFORT", "disabled")
	seen := make(chan map[string]any, 12)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if r.Method != http.MethodPost || r.URL.Path != "/go-reference/chat" || r.Header.Get("Authorization") != "Bearer "+key ||
			!strings.HasPrefix(r.Header.Get("X-Mol-Request-Id"), "go-moonshot-") || json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("the fixture received a request outside the published Moonshot wire contract")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		seen <- body
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, `data: {"id":"go-response","model":"go-reference-model","choices":[{"index":0,"delta":{"reasoning_content":"go-reasoning","content":"go-text"},"finish_reason":"stop"}]}`+"\n\n"+
			`data: {"id":"go-response","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":4},"completion_tokens_details":{"reasoning_tokens":2}}}`+"\n\ndata: [DONE]\n\n")
	}))
	defer server.Close()
	input := "go-reference-query"
	modelMap := map[string]string{"kimi-k3.1-pro-highspeed": "go-reference-model"}
	provider, err := opencompat.New(opencompat.Config{Name: "moonshot", Endpoint: server.URL + "/go-reference/chat", APIKey: key,
		DefaultModel: "kimi-k3.1-pro-highspeed", ModelAliases: modelMap, IncludeUsage: true})
	if err != nil {
		t.Fatal("could not initialize the Go Moonshot fixture")
	}
	type snapshot struct {
		Sequence []string
		Usage    *ai.Usage
	}
	var actual []snapshot
	for _, query := range []ai.Chat{
		{Model: "kimi-k3.1-pro-highspeed", Thinking: &ai.Thinking{Effort: "max"}},
		{Model: "kimi-k2.7-code", Thinking: &ai.Thinking{Effort: "high"}},
		{Model: "kimi-k2.6", Thinking: &ai.Thinking{BudgetTokens: 9000}},
		{Model: "kimi-k2.6", Messages: []ai.Message{{Role: ai.User, Blocks: []ai.Block{
			{Type: "text", Text: input}, {Type: "document", MediaType: "application/pdf"},
		}}}},
		{Model: "kimi-k3.1-pro-highspeed", ExtraBody: map[string]json.RawMessage{"reasoning_effort": json.RawMessage(`"low"`)}},
		{Model: "kimi-k3.1-pro-highspeed", Thinking: &ai.Thinking{Effort: "high"},
			ExtraBody: map[string]json.RawMessage{"reasoning_effort": json.RawMessage(`"low"`)}},
	} {
		query.RequestID = "go-moonshot-native"
		query.System = "go-reference-system"
		if len(query.Messages) == 0 {
			query.Messages = []ai.Message{{Role: ai.User, Text: &input}}
		}
		var result snapshot
		err := provider.Chat(t.Context(), query, func(event ai.Event) error {
			switch event.Type {
			case "text", "thinking":
				result.Sequence = append(result.Sequence, event.Type+":"+event.Content)
			case "done":
				result.Usage = event.Usage
			}
			return nil
		})
		if err != nil || result.Usage == nil {
			t.Fatal("Go did not complete the Moonshot stream")
		}
		actual = append(actual, result)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedMoonshotProgram, server.URL)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "MOONSHOT_API_KEY=" + key}
	output, err := command.Output()
	var reference []snapshot
	if err != nil || json.Unmarshal(output, &reference) != nil || !reflect.DeepEqual(actual, reference) || len(seen) != 2*len(actual) {
		t.Fatal("Go and TypeScript did not report the same Moonshot stream content and usage")
	}
	goRequests := make([]map[string]any, len(actual))
	for i := range goRequests {
		goRequests[i] = <-seen
	}
	for i, request := range goRequests {
		if !reflect.DeepEqual(request, <-seen) {
			t.Fatalf("Moonshot request %d did not match the published model-family controls", i+1)
		}
	}
}

const publishedMoonshotProgram = `
import {createProvider} from '@molecule/api-ai-moonshot';
const provider=createProvider({apiKey:process.env.MOONSHOT_API_KEY,baseUrl:process.argv[1],completionsPath:'/go-reference/chat',
  modelMap:{'kimi-k3.1-pro-highspeed':'go-reference-model'}});
const results=[];
const cases = [
  {model:'kimi-k3.1-pro-highspeed',thinking:{effort:'max'}},
  {model:'kimi-k2.7-code',thinking:{effort:'high'}},
  {model:'kimi-k2.6',thinking:{budgetTokens:9000}},
  {model:'kimi-k2.6',attachDocument:true},
  {model:'kimi-k3.1-pro-highspeed',extraBody:{reasoning_effort:'low'}},
  {model:'kimi-k3.1-pro-highspeed',thinking:{effort:'high'},extraBody:{reasoning_effort:'low'}},
];
for (const {model,thinking,attachDocument,extraBody} of cases) {
  const result={sequence:[]};
  const content=attachDocument ? [{type:'text',text:'go-reference-query'},{type:'document',mediaType:'application/pdf',data:''}] : 'go-reference-query';
  for await (const event of provider.chat({model,thinking,extraBody,requestId:'go-moonshot-reference',system:'go-reference-system',
    messages:[{role:'user',content}]})) {
    if (event.type==='text'||event.type==='thinking') result.sequence.push(event.type+':'+event.content);
    if (event.type==='done') result.usage=event.usage;
  }
  results.push(result);
}
process.stdout.write(JSON.stringify(results));
`
