package opencompat_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

const deepSeekReply = `{"id":"go-deepseek-completion","choices":[{"index":0,"finish_reason":"stop","message":{"content":"Go answer"}}],"usage":{"prompt_tokens":12,"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":9,"completion_tokens":6,"server_tool_use":{"tool_search":2}}}`

func TestDeepSeekThinkingAndSearchNegotiation(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_DEEPSEEK_NODE_DIR")
	for _, active := range []bool{false, true} {
		label := "function_without_thinking"
		if active {
			label = "search_and_function_with_thinking"
		}
		t.Run(label, func(t *testing.T) {
			var requestBody []byte
			transport := moonshotResponsesFixture{do: func(request httpclient.Request) (httpclient.Response, error) {
				if request.Header.Get("X-Mol-Request-Id") != "go-deepseek-fixture" || request.URL != "https://api.deepseek.com/v1/chat/completions" {
					t.Fatal("DeepSeek did not preserve the call's endpoint and correlation")
				}
				var err error
				requestBody, err = json.Marshal(request.Body)
				return httpclient.Response{Status: http.StatusOK, Body: []byte(deepSeekReply)}, err
			}}
			provider, err := opencompat.New(opencompat.Config{Name: "deepseek", DefaultModel: "deepseek-flash",
				Endpoint: "https://api.deepseek.com/v1/chat/completions", APIKey: "go-fixture-key", Client: transport})
			if err != nil {
				t.Fatal(err)
			}
			message := "Go prior answer"
			input := ai.Chat{RequestID: "go-deepseek-fixture", NonStreaming: true, Temperature: new(0.3), Stop: []string{"", "Go stop"},
				Messages: []ai.Message{{Role: ai.Assistant, Text: &message}}, Tools: []ai.Tool{{Name: "go_tool", Description: "Go function", Schema: json.RawMessage(`{"type":"object"}`)}},
				ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-search", Options: map[string]json.RawMessage{"max_uses": json.RawMessage(`2`)}}},
				ToolChoice:  &ai.ToolChoice{Mode: ai.ToolRequired}}
			if active {
				input.Thinking = &ai.Thinking{BudgetTokens: 12000}
			}
			var metered *ai.Usage
			err = provider.Chat(t.Context(), input, func(event ai.Event) error {
				if event.Type == "done" {
					metered = event.Usage
				}
				return nil
			})
			if err != nil || metered == nil || metered.WebSearchRequests != 2 || metered.InputTokens != 9 {
				t.Fatalf("the fixture did not return the authoritative DeepSeek accounting: %v", err)
			}
			var wire struct {
				Tools     []map[string]any
				Messages  []map[string]any
				MaxTokens int    `json:"max_tokens"`
				Choice    string `json:"tool_choice"`
				Thinking  map[string]string
			}
			if json.Unmarshal(requestBody, &wire) != nil || len(wire.Messages) != 1 || wire.MaxTokens != 4096 {
				t.Fatal("DeepSeek did not use its native default token control")
			}
			if active && (len(wire.Tools) != 2 || wire.Choice != "" || wire.Thinking["type"] != "enabled" || wire.Messages[0]["reasoning_content"] != "") ||
				!active && (len(wire.Tools) != 1 || wire.Choice != "required" || wire.Thinking["type"] != "disabled" || wire.Messages[0]["reasoning_content"] != nil) {
				t.Fatal("DeepSeek received incompatible thinking and tool controls")
			}
			t.Run("published_provider", func(t *testing.T) {
				if reference == "" {
					t.Skip("requires the published TypeScript DeepSeek package")
				}
				if !filepath.IsAbs(reference) {
					t.Fatal("configure an absolute path for the DeepSeek fixture")
				}
				command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", deepSeekPublishedContract)
				command.Dir = reference
				command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_DEEPSEEK_CASE=" + label, "GO_DEEPSEEK_WIRE=" + string(requestBody), "GO_DEEPSEEK_RESPONSE=" + deepSeekReply}
				if err := command.Run(); err != nil {
					t.Fatal("the published DeepSeek provider disagreed with the native wire")
				}
			})
		})
	}
}

const deepSeekPublishedContract = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-ai-deepseek';
console.warn=()=>{};
globalThis.fetch=async(url,options)=>{
  assert.equal(String(url),'https://api.deepseek.com/v1/chat/completions');
  assert.equal(new Headers(options.headers).get('X-Mol-Request-Id'),'go-deepseek-fixture');
  assert.deepEqual(JSON.parse(options.body),JSON.parse(process.env.GO_DEEPSEEK_WIRE));
  return Response.json(JSON.parse(process.env.GO_DEEPSEEK_RESPONSE));
};
const thinking=process.env.GO_DEEPSEEK_CASE==='search_and_function_with_thinking'?{budgetTokens:12000}:undefined;
const provider=createProvider({apiKey:'go-fixture-key'});
let done;
for await(const event of provider.chat({requestId:'go-deepseek-fixture',stream:false,temperature:.3,stop:['','Go stop'],thinking,
  messages:[{role:'assistant',content:'Go prior answer'}],tools:[{name:'go_tool',description:'Go function',parameters:{type:'object'}}],
  toolChoice:'required',serverTools:[{type:'web_search',name:'go-search',max_uses:2}]})) {
  assert.notEqual(event.type,'error');
  if(event.type==='done') done=event.usage;
}
assert.deepEqual(done,{inputTokens:9,outputTokens:6,cacheReadInputTokens:0,webSearchRequests:2});
`

func TestDeepSeekCreditWait(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		attempts.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusPaymentRequired)
		_, _ = io.WriteString(w, `{"error":{"type":"balance","message":"go fixture"}}`)
	}))
	defer server.Close()
	provider, err := opencompat.New(opencompat.Config{Name: "deepseek", DefaultModel: "deepseek-flash",
		Endpoint: server.URL, APIKey: "go-fixture-key", WaitForCredit: true})
	if err != nil {
		t.Fatal(err)
	}
	prompt := "Go balance fixture"
	input := ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &prompt}}, NonStreaming: true}
	// A caller without cancellation receives the immediate credit rejection.
	err = provider.Chat(context.Background(), input, func(ai.Event) error { return nil })
	var rejected *httpclient.Error
	if !errors.As(err, &rejected) || rejected.Status != http.StatusPaymentRequired || attempts.Load() != 1 {
		t.Fatal("the unbounded caller did not receive the immediate credit error")
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var wait ai.RateLimitEvent
	input.OnProviderWait = func(event ai.RateLimitEvent) {
		wait = event
		cancel()
	}
	err = provider.Chat(ctx, input, func(ai.Event) error { return nil })
	if !errors.Is(err, context.Canceled) || wait.Status != 402 || !wait.WillRetry || wait.Attempt != 1 || attempts.Load() != 2 {
		t.Fatal("the credit wait failed to notify the caller or honor immediate cancellation")
	}
}

func TestDeepSeekFirstContentRetry(t *testing.T) {
	for _, phase := range []string{"before_headers", "before_content", "after_content"} {
		t.Run(phase, func(t *testing.T) {
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				if r.Header.Get("X-Mol-Request-Id") != "go-deepseek-stall" {
					t.Error("replay changed the call identity")
				}
				attempt := attempts.Add(1)
				if attempt == 1 && phase == "before_headers" {
					<-r.Context().Done()
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				if attempt > 1 {
					_, _ = io.WriteString(w, "data: "+deepSeekReply+"\n\ndata: [DONE]\n\n")
					return
				}
				initial := ": go keep-alive\n\n"
				if phase == "after_content" {
					initial = "data: {\"id\":\"go-partial\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Go partial\"}}]}\n\n"
				}
				_, _ = io.WriteString(w, initial)
				w.(http.Flusher).Flush()
				<-r.Context().Done()
			}))
			defer server.Close()
			var stalls []ai.StreamStallEvent
			provider, err := opencompat.New(opencompat.Config{Name: "deepseek", DefaultModel: "deepseek-flash",
				Endpoint: server.URL, APIKey: "go-fixture-key", StreamTimeouts: opencompat.StreamTimeouts{
					FirstContent: 200 * time.Millisecond, BetweenChunks: 200 * time.Millisecond,
				}, OnStreamStall: func(event ai.StreamStallEvent) { stalls = append(stalls, event) }})
			if err != nil {
				t.Fatal(err)
			}
			prompt := "Go streamed fixture"
			var done bool
			err = provider.Chat(t.Context(), ai.Chat{RequestID: "go-deepseek-stall", Messages: []ai.Message{{Role: ai.User, Text: &prompt}}},
				func(event ai.Event) error {
					done = done || event.Type == "done"
					return nil
				})
			if len(stalls) != 1 || stalls[0].Attempt != 1 {
				t.Fatal("the provider did not report exactly one bounded first attempt")
			}
			if phase == "after_content" {
				if !errors.Is(err, ai.ErrStreamStalled) || done || attempts.Load() != 1 || stalls[0].WillRetry ||
					stalls[0].Phase != ai.AfterContent || stalls[0].StreamedChars == 0 {
					t.Fatal("the provider retried a stream that had already reached the caller")
				}
			} else if err != nil || !done || attempts.Load() != 2 || !stalls[0].WillRetry || stalls[0].Phase != ai.BeforeContent {
				t.Fatalf("the provider did not recover its first-content stall: %v", err)
			}
		})
	}
}

func TestDeepSeekSearchLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" {
		t.Skip("live DeepSeek verification is opt-in")
	}
	config, err := opencompat.Configuration("deepseek")
	if err != nil {
		t.Fatal("could not resolve the DeepSeek configuration")
	}
	if config.APIKey == "" {
		t.Skip("the DeepSeek credential is absent")
	}
	address, err := url.Parse(config.Endpoint)
	if err != nil || address.Scheme != "https" || address.Hostname() != "api.deepseek.com" {
		t.Skip("the live search check requires native DeepSeek HTTPS")
	}
	config.Timeout = 55 * time.Second
	provider, err := opencompat.New(config)
	if err != nil {
		t.Fatal("could not configure the native DeepSeek provider")
	}
	prompt := "Use the web search tool once to find the IANA page describing example.com. Give one short sentence and cite IANA."
	var metered *ai.Usage
	input := ai.Chat{RequestID: "go-deepseek-live-search-" + time.Now().UTC().Format("150405"), MaxTokens: 1200,
		Messages: []ai.Message{{Role: ai.User, Text: &prompt}}, ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-public-search"}},
		Thinking: &ai.Thinking{Effort: "low"}}
	err = provider.Chat(t.Context(), input, func(event ai.Event) error {
		if event.Type == "done" {
			metered = event.Usage
		}
		return nil
	})
	if err != nil {
		var failure *httpclient.Error
		if errors.As(err, &failure) {
			t.Fatalf("DeepSeek returned HTTP %d (%s)", failure.Status, failure.Code)
		}
		t.Fatalf("DeepSeek did not complete a streamed search (%T)", err)
	}
	if metered == nil || metered.WebSearchRequests < 1 || metered.OutputTokens < 1 {
		t.Fatal("the DeepSeek completion had no vendor-metered search")
	}
}
