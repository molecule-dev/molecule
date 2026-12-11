package opencompat_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestMiniMaxBadRequestIsTerminalAndSafe(t *testing.T) {
	const diagnosticFixture = "go-private-vendor-diagnostic"
	for _, example := range []struct{ name, diagnostic, message string }{
		{"context", "context length exceeded", "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."},
		{"parameter", "temperature must be <= 2", "AI request was invalid — check the model and request parameters."},
	} {
		t.Run(example.name, func(t *testing.T) {
			var requests atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.URL.Path != "/v1/chat/completions" {
					t.Error("unexpected MiniMax request route")
				}
				requests.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, `{"error":{"message":`+strconv.Quote(diagnosticFixture+" "+example.diagnostic)+`}}`)
			}))
			t.Cleanup(upstream.Close)
			provider, err := opencompat.New(opencompat.Config{Name: "minimax", APIKey: "go-test-only", DefaultModel: "minimax-m4",
				Endpoint: upstream.URL + "/v1/chat/completions", Retry: opencompat.RetryPolicy{MaxRetries: 2}})
			if err != nil {
				t.Fatal(err)
			}
			want := []ai.Event{{Type: "error", ErrorKey: "ai.error.apiError", Message: example.message}}
			for _, nonStreaming := range []bool{false, true} {
				var actual []ai.Event
				var rejections int
				chat := ai.Chat{NonStreaming: nonStreaming, Messages: []ai.Message{{Role: ai.User, Text: new("Go fixture")}},
					OnProviderHTTPError: func(status int, detail string) {
						rejections++
						if status != http.StatusBadRequest || strings.Contains(detail, diagnosticFixture) {
							t.Error("MiniMax did not report a safe HTTP rejection")
						}
					}}
				if err := provider.Chat(t.Context(), chat, func(event ai.Event) error { actual = append(actual, event); return nil }); err != nil || !reflect.DeepEqual(actual, want) || rejections != 1 {
					t.Fatalf("MiniMax did not emit a single safe error (nonStreaming=%t, err=%v)", nonStreaming, err)
				}
			}
			if requests.Load() != 2 {
				t.Fatal("MiniMax retried a request rejected with HTTP 400")
			}
			t.Run("published", func(t *testing.T) {
				fixture := os.Getenv("MOLECULE_TEST_HOSTED_TOOL_RESPONSES_NODE_DIR")
				if fixture == "" {
					t.Skip("requires the pinned published MiniMax provider")
				}
				command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedMiniMaxBadRequest, upstream.URL)
				command.Dir = fixture
				command.Env = []string{"PATH=" + os.Getenv("PATH")}
				output, err := command.Output()
				var reference [][]ai.Event
				if err != nil || json.Unmarshal(output, &reference) != nil || len(reference) != 2 ||
					!reflect.DeepEqual(reference[0], want) || !reflect.DeepEqual(reference[1], want) || requests.Load() != 4 {
					t.Fatal("the Go error events differed from the published MiniMax provider")
				}
			})
		})
	}
}

const publishedMiniMaxBadRequest = `
import {createProvider} from '@molecule/api-ai-minimax';
const provider=createProvider({apiKey:'go-test-only',baseUrl:process.argv[1]});
const cases=[];
for (const stream of [true,false]) {
  const events=[];
  for await (const event of provider.chat({stream,messages:[{role:'user',content:'Go fixture'}]})) events.push(event);
  cases.push(events);
}
process.stdout.write(JSON.stringify(cases));
`

func TestMiniMaxUnknownModelsFailBeforeEitherTransport(t *testing.T) {
	fixture := moonshotResponsesFixture{do: func(httpclient.Request) (httpclient.Response, error) {
		t.Error("unmapped MiniMax model reached the transport")
		return httpclient.Response{}, ai.ErrProvider
	}}
	provider, err := opencompat.New(opencompat.Config{Name: "minimax", APIKey: "go-test-only", DefaultModel: "minimax-m4",
		Endpoint: "https://api.minimax.io/v1/chat/completions", Client: fixture})
	if err != nil {
		t.Fatal(err)
	}
	for _, tools := range [][]ai.ServerTool{nil, {{Type: "web_search", Name: "go-web-search"}}} {
		input := ai.Chat{Model: "minimax-m99", NonStreaming: true, ServerTools: tools, Messages: []ai.Message{{Role: ai.User, Text: new("Go fixture")}}}
		if err := provider.Chat(t.Context(), input, func(ai.Event) error { return nil }); err == nil ||
			!strings.Contains(err.Error(), "explicit capability mapping") {
			t.Fatalf("unmapped generation (server tools=%t) returned %v", len(tools) > 0, err)
		}
	}
}

func TestMiniMaxRetryAfterDeltaOrExponentialBackoff(t *testing.T) {
	for _, item := range []struct {
		name, header string
		explicit     *float64
		minimumMS    int64
	}{
		{"delta", "2", new(2.0), 2000},
		{"capped", "300", new(300.0), 60000},
		{"date", time.Now().Add(time.Hour).UTC().Format(http.TimeFormat), nil, 1000},
	} {
		t.Run(item.name, func(t *testing.T) {
			fixture := moonshotResponsesFixture{do: func(httpclient.Request) (httpclient.Response, error) {
				return httpclient.Response{Status: http.StatusTooManyRequests, Header: http.Header{"Retry-After": {item.header}}},
					&httpclient.Error{Code: "UPSTREAM_STATUS", Status: http.StatusTooManyRequests}
			}}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var events []ai.RateLimitEvent
			provider, err := opencompat.New(opencompat.Config{Name: "minimax", APIKey: "go-test-only", DefaultModel: "minimax-m4",
				Endpoint: "https://api.minimax.io/v1/chat/completions", Client: fixture,
				Retry:       opencompat.RetryPolicy{MaxRetries: 1, BaseDelay: time.Second, MaxDelay: 30 * time.Second},
				OnRateLimit: func(event ai.RateLimitEvent) { events = append(events, event); cancel() }})
			if err != nil {
				t.Fatal(err)
			}
			input := ai.Chat{NonStreaming: true, Messages: []ai.Message{{Role: ai.User, Text: new("Go fixture")}}}
			err = provider.Chat(ctx, input, func(ai.Event) error { t.Error("429 produced a completion"); return nil })
			if !errors.Is(err, context.Canceled) || len(events) != 1 {
				t.Fatalf("retry did not preserve caller cancellation: %v", err)
			}
			event := events[0]
			if !event.WillRetry || event.Attempt != 1 || event.RetryInMS < item.minimumMS || event.RetryInMS >= item.minimumMS+500 ||
				!reflect.DeepEqual(event.RetryAfterSeconds, item.explicit) {
				t.Fatal("MiniMax announced a retry outside its published backoff window")
			}
		})
	}
}

func TestMiniMaxFinishedToolCallsUseEmptyArgumentsForInvalidJSON(t *testing.T) {
	const fixtureFrame = `{"choices":[{"index":0,"finish_reason":"tool_calls","delta":{"tool_calls":[{"index":0,"id":"go-tool","function":{"name":"go_fixture","arguments":"{"}}]}}]}`
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			StreamOptions struct {
				IncludeUsage bool `json:"include_usage"`
			} `json:"stream_options"`
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || !body.StreamOptions.IncludeUsage {
			t.Error("streaming omitted the MiniMax usage request")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: "+fixtureFrame+"\n\ndata: [DONE]\n\n")
	}))
	defer upstream.Close()
	provider, err := opencompat.New(opencompat.Config{Name: "minimax", APIKey: "go-test-only", DefaultModel: "minimax-m4",
		Endpoint: upstream.URL + "/v1/chat/completions"})
	if err != nil {
		t.Fatal(err)
	}
	want := ai.Event{Type: "tool_use", Name: "go_fixture", ID: "go-tool", Input: json.RawMessage(`{}`)}
	var complete bool
	var tool ai.Event
	err = provider.Chat(t.Context(), ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: new("Go fixture")}}}, func(event ai.Event) error {
		switch event.Type {
		case "tool_use":
			tool = event
		case "done":
			complete = true
		}
		return nil
	})
	if err != nil || !complete || !reflect.DeepEqual(tool, want) {
		t.Fatalf("MiniMax failed to finalize the confirmed tool call: %v", err)
	}
	t.Run("published", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_HOSTED_TOOL_RESPONSES_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the pinned published MiniMax provider")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedMiniMaxFinishedTool, upstream.URL)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		output, err := command.Output()
		var reference ai.Event
		if err != nil || json.Unmarshal(output, &reference) != nil || !reflect.DeepEqual(reference, want) {
			t.Fatal("the Go finalized tool differed from the pinned MiniMax provider")
		}
	})
}

const publishedMiniMaxFinishedTool = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-ai-minimax';
const provider=createProvider({apiKey:'go-test-only',baseUrl:process.argv[1]});
let completed=false, tool;
for await (const event of provider.chat({messages:[{role:'user',content:'Go fixture'}]})) {
  if (event.type==='tool_use') tool=event;
  if (event.type==='done') completed=true;
}
assert.ok(completed&&tool);
process.stdout.write(JSON.stringify(tool));
`
