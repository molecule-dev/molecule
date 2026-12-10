package opencompat_test

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

const zhipuChat = `{"id":"go-glm-response","request_id":"go-glm-request","model":"glm-5.4","web_search":[{"title":"IANA"}],"choices":[{"index":0,"finish_reason":"stop","message":{"content":"go answer","reasoning_content":"go reason"}}],"usage":{"prompt_tokens":17,"completion_tokens":6,"prompt_tokens_details":{"cached_tokens":3},"completion_tokens_details":{"reasoning_tokens":2}}}`

func TestZhipuServerSearch(t *testing.T) {
	for _, mode := range []string{"json", "stream", "rehost"} {
		t.Run(mode, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-Mol-Request-Id") != "go-glm-request" || r.URL.Path != "/api/paas/v4/chat/completions" {
					t.Error("Zhipu lost its endpoint or request correlation")
				}
				var body struct {
					Model       string
					MaxTokens   int    `json:"max_completion_tokens"`
					Effort      string `json:"reasoning_effort"`
					Temperature *float64
					Tools       []struct {
						Type   string
						Search struct {
							Enable bool
							Result bool   `json:"search_result"`
							Engine string `json:"search_engine"`
						} `json:"web_search"`
					}
					Stream bool
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Model != "glm-5.4" || body.MaxTokens != 4096 ||
					body.Effort != "high" || body.Temperature != nil || body.Stream != (mode == "stream") {
					t.Error("Zhipu did not apply native token and thinking controls")
				}
				if mode == "rehost" {
					if len(body.Tools) != 0 {
						t.Error("the rehost received a native server tool")
					}
				} else if len(body.Tools) != 1 || body.Tools[0].Type != "web_search" || !body.Tools[0].Search.Enable ||
					body.Tools[0].Search.Result != (mode == "stream") || body.Tools[0].Search.Engine != "go-reference" {
					t.Error("Zhipu did not nest search options or preserve an explicit false override")
				}
				if mode == "stream" {
					w.Header().Set("Content-Type", "text/event-stream")
					_, _ = io.WriteString(w, "data: {\"id\":\"go-glm-response\",\"web_search\":[{\"title\":\"IANA\"}]}\n\ndata: "+
						strings.Replace(zhipuChat, `"web_search":[{"title":"IANA"}],`, "", 1)+"\n\ndata: [DONE]\n\n")
					return
				}
				w.Header().Set("Content-Type", "application/json")
				answer := zhipuChat
				if mode == "rehost" {
					answer = strings.Replace(answer, `"web_search":[{"title":"IANA"}],`, "", 1)
				}
				_, _ = io.WriteString(w, answer)
			}))
			defer server.Close()
			config, err := opencompat.ConfigurationWithLookup("zhipu", func(key string) string {
				return map[string]string{"ZHIPU_BASE_URL": server.URL + "/api/paas", "ZHIPU_API_KEY": "go-fixture-key"}[key]
			})
			if err != nil {
				t.Fatal(err)
			}
			config.DisableServerTools = mode == "rehost"
			provider, err := opencompat.New(config)
			if err != nil {
				t.Fatal(err)
			}
			tool := ai.ServerTool{Type: "web_search", Name: "go-search", Options: map[string]json.RawMessage{"search_engine": json.RawMessage(`"go-reference"`)}}
			if mode != "stream" {
				tool.Options["search_result"] = json.RawMessage(`false`)
			}
			prompt := "Go search fixture"
			var events []ai.Event
			err = provider.Chat(t.Context(), ai.Chat{RequestID: "go-glm-request", NonStreaming: mode != "stream",
				Messages: []ai.Message{{Role: ai.User, Text: &prompt}}, ServerTools: []ai.ServerTool{tool},
				Temperature: new(0.2), Thinking: &ai.Thinking{BudgetTokens: 8000}}, func(event ai.Event) error {
				events = append(events, event)
				return nil
			})
			if err != nil || len(events) < 4 {
				t.Fatalf("Zhipu did not finish its fixture chat: %v", err)
			}
			last := events[len(events)-1]
			want := ai.Usage{InputTokens: 14, OutputTokens: 6, CachedTokens: 3, ReasoningTokens: 2}
			if mode != "rehost" {
				want.WebSearchRequests = 1
			}
			if last.Type != "done" || last.Usage == nil || *last.Usage != want || last.Provider.ResponseID != "go-glm-response" {
				t.Fatal("Zhipu did not meter its search and cache usage")
			}
		})
	}
	t.Run("published_provider", func(t *testing.T) {
		root := os.Getenv("MOLECULE_TEST_ZHIPU_NODE_DIR")
		if root == "" {
			t.Skip("requires the published TypeScript Zhipu package")
		}
		if !filepath.IsAbs(root) {
			t.Fatal("configure an absolute path for the Zhipu reference")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedZhipuChat)
		command.Dir = root
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_ZHIPU_RESPONSE=" + zhipuChat}
		if err := command.Run(); err != nil {
			t.Fatal("the published Zhipu contract disagreed with the Go search wire or reported usage")
		}
	})
}

func TestZhipuQuotaAndCorrelation(t *testing.T) {
	for _, check := range []struct {
		name string
		code int
		body string
		want error
	}{
		{"exhausted", http.StatusTooManyRequests, `{"error":{"code":"1113","message":"go fixture"}}`, opencompat.ErrQuotaExhausted},
		{"foreign_stream", http.StatusOK, "data: {\"request_id\":\"go-different\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"go private fixture\"}}]}\n\n", ai.ErrProvider},
	} {
		t.Run(check.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(check.code)
				_, _ = io.WriteString(w, check.body)
			}))
			defer server.Close()
			var backoffs []ai.RateLimitEvent
			provider, err := opencompat.New(opencompat.Config{Name: "zhipu", Endpoint: server.URL, APIKey: "go-fixture-key",
				DefaultModel: "glm-5.4", Retry: opencompat.RetryPolicy{MaxRetries: 2}, OnRateLimit: func(event ai.RateLimitEvent) {
					backoffs = append(backoffs, event)
				}})
			if err != nil {
				t.Fatal(err)
			}
			prompt := "Go search fixture"
			err = provider.Chat(t.Context(), ai.Chat{RequestID: "go-glm-request", Messages: []ai.Message{{Role: ai.User, Text: &prompt}}},
				func(ai.Event) error {
					t.Fatal("the rejected response emitted data")
					return nil
				})
			if !errors.Is(err, check.want) {
				t.Fatalf("the Zhipu response did not fail with its safe classification: %v", err)
			}
			if check.code == http.StatusTooManyRequests && (len(backoffs) != 1 || backoffs[0].WillRetry) {
				t.Fatal("Zhipu retried an exhausted account")
			}
		})
	}
}

const publishedZhipuChat = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-ai-zhipu';
globalThis.fetch=async(url,options)=>{
  assert.equal(String(url),'https://api.z.ai/api/paas/v4/chat/completions');
  assert.equal(new Headers(options.headers).get('X-Mol-Request-Id'),'go-glm-request');
  const body=JSON.parse(options.body);
  assert.equal(body.model,'glm-5.4');
  assert.equal(body.max_completion_tokens,4096);
  assert.equal(body.reasoning_effort,'high');
  assert.equal(body.temperature,undefined);
  assert.deepEqual(body.tools,[{type:'web_search',web_search:{enable:true,search_result:false,search_engine:'go-reference'}}]);
  return Response.json(JSON.parse(process.env.GO_ZHIPU_RESPONSE));
};
const provider=createProvider({apiKey:'go-fixture-key'});
const events=[];
for await(const event of provider.chat({requestId:'go-glm-request',stream:false,temperature:.2,thinking:{budgetTokens:8000},
  messages:[{role:'user',content:'Go search fixture'}],serverTools:[{type:'web_search',name:'go-search',search_engine:'go-reference',search_result:false}]})) events.push(event);
assert.deepEqual(events.map(event=>event.type),['thinking','text','done']);
assert.deepEqual(events.at(-1).usage,{inputTokens:14,outputTokens:6,cacheReadInputTokens:3,reasoningOutputTokens:2,webSearchRequests:1});
`

func TestZhipuSearchLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" {
		t.Skip("live Zhipu verification is opt-in")
	}
	config, err := opencompat.Configuration("zhipu")
	if err != nil {
		t.Fatal("could not resolve the configured Zhipu provider")
	}
	if config.APIKey == "" {
		t.Skip("the Zhipu credential is absent")
	}
	address, err := url.Parse(config.Endpoint)
	if err != nil || address.Scheme != "https" || address.Hostname() != "api.z.ai" && address.Hostname() != "open.bigmodel.cn" {
		t.Skip("the live check requires an HTTPS Zhipu endpoint")
	}
	config.Timeout = 50 * time.Second
	provider, err := opencompat.New(config)
	if err != nil {
		t.Fatal("could not initialize the live Zhipu provider")
	}
	for _, mode := range []string{"json", "stream"} {
		t.Run(mode, func(t *testing.T) {
			prompt := "Use web search once to find the IANA page describing example.com. Give one short sentence and cite IANA."
			var completion *ai.Usage
			requestID := "go-zhipu-" + mode + "-" + time.Now().UTC().Format("20060102T150405.000000000")
			input := ai.Chat{RequestID: requestID, Model: "glm-5.3-flash", MaxTokens: 1000, NonStreaming: mode == "json",
				Messages: []ai.Message{{Role: ai.User, Text: &prompt}}, ServerTools: []ai.ServerTool{{Type: "web_search", Name: "go-public-search"}}}
			err := provider.Chat(t.Context(), input, func(event ai.Event) error {
				if event.Type == "done" {
					completion = event.Usage
				}
				return nil
			})
			if err != nil {
				var failure *httpclient.Error
				if errors.As(err, &failure) {
					t.Fatalf("Zhipu returned HTTP %d (%s)", failure.Status, failure.Code)
				}
				if errors.Is(err, ai.ErrProvider) || errors.Is(err, ai.ErrIncomplete) {
					t.Fatalf("Zhipu rejected the response: %v", err)
				}
				t.Fatalf("Zhipu did not finish its live search (%T)", err)
			}
			if completion == nil || completion.OutputTokens == 0 || completion.WebSearchRequests != 1 {
				t.Fatal("Zhipu did not report a completed, metered web search")
			}
		})
	}
}
