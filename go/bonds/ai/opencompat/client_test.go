package opencompat_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestCompatibleChatProtocols(t *testing.T) {
	const prompt = "go chat protocol fixture"
	for _, profile := range opencompat.Profiles() {
		t.Run(profile.Name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != profile.Path || r.Header.Get("Authorization") != "Bearer go-fixture-key" ||
					r.Header.Get("X-Client-Request-Id") != "go-fixture-request" {
					t.Error("chat transport used the wrong endpoint, credentials, or request correlation")
				}
				var body struct {
					Model    string
					Stream   bool
					Messages []struct{ Role, Content string }
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !body.Stream || body.Model != profile.DefaultModel ||
					len(body.Messages) != 1 || body.Messages[0].Role != "user" || body.Messages[0].Content != prompt {
					t.Error("chat input did not match the provider wire shape")
				}
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				w.Header().Set("X-Request-Id", "go-trace")
				_, _ = io.WriteString(w, ": go-heartbeat\n\n"+
					"data: {\"id\":\"go-completion\",\"model\":\"go-model\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"brief\",\"content\":\"OK\"}}]}\n\n"+
					"data: {\"id\":\"go-completion\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"go-tool\",\"function\":{\"name\":\"read\",\"arguments\":\"{\"}}]}}]}\n\n"+
					"data: {\"id\":\"go-completion\",\"choices\":[{\"index\":0,\"finish_reason\":\"tool_calls\",\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"x\\\":1}\"}}]}}]}\n\n"+
					"data: {\"id\":\"go-completion\",\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":3,\"completion_tokens_details\":{\"reasoning_tokens\":1}}}\n\n"+
					"data: [DONE]\n\n")
			}))
			defer server.Close()
			p, err := opencompat.New(opencompat.Config{
				Name: profile.Name, Endpoint: server.URL + profile.Path, APIKey: "go-fixture-key", DefaultModel: profile.DefaultModel,
				IncludeUsage: profile.IncludeUsage, UseCompletionTokenLimit: profile.CompletionTokenLimit,
			})
			if err != nil {
				t.Fatal(err)
			}
			events := make([]ai.Event, 0)
			text := prompt
			err = p.Chat(t.Context(), ai.Chat{RequestID: "go-fixture-request", Messages: []ai.Message{{Role: ai.User, Text: &text}}}, func(event ai.Event) error {
				events = append(events, event)
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			types := make([]string, len(events))
			for i, event := range events {
				types[i] = event.Type
			}
			if !slices.Equal(types, []string{"keep_alive", "text", "thinking", "tool_use_start", "tool_input_delta", "tool_input_delta", "usage", "tool_use", "done"}) {
				t.Fatalf("unexpected normalized event sequence: %v", types)
			}
			last := events[len(events)-1]
			if last.Provider == nil || last.Provider.RequestID != "go-fixture-request" || last.Provider.TraceID != "go-trace" ||
				last.Provider.ResponseID != "go-completion" || last.Provider.Model != "go-model" ||
				last.Usage == nil || last.Usage.InputTokens != 5 || last.Usage.OutputTokens != 3 || last.Usage.ReasoningTokens != 1 ||
				string(events[len(events)-2].Input) != `{"x":1}` {
				t.Fatal("terminal completion or tool input metadata was lost")
			}
		})
	}
}

func TestInterruptedChatRetainsUsage(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"id\":\"go-completion\",\"choices\":[{\"delta\":{\"content\":\"partial\"}}],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":1}}\n\n")
	}))
	defer server.Close()
	client, err := opencompat.New(opencompat.Config{Name: "local", Endpoint: server.URL + "/v1/chat/completions", DefaultModel: "local", AllowAnonymous: true})
	if err != nil {
		t.Fatal(err)
	}
	var usage, done bool
	text := "go interruption fixture"
	err = client.Chat(t.Context(), ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &text}}}, func(event ai.Event) error {
		usage = usage || event.Type == "usage" && event.Usage != nil && event.Usage.InputTokens == 5
		done = done || event.Type == "done"
		return nil
	})
	if !errors.Is(err, ai.ErrIncomplete) || !usage || done {
		t.Fatal("interrupted stream lost usage or emitted success")
	}
}

func TestCompatibleVendorsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_AI=1 for one bounded chat per configured compatible provider")
	}
	for _, profile := range opencompat.Profiles() {
		if profile.Anonymous {
			continue
		}
		t.Run(profile.Name, func(t *testing.T) {
			t.Parallel()
			cfg, err := opencompat.Configuration(profile.Name)
			if err != nil {
				t.Fatal("configured endpoint is invalid")
			}
			if cfg.APIKey == "" {
				t.Skip("credential binding is absent")
			}
			cfg.Timeout = 20 * time.Second
			client, err := opencompat.New(cfg)
			if err != nil {
				t.Fatal("could not initialize configured AI provider")
			}
			ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
			defer cancel()
			text := "Reply with the single word OK."
			var done bool
			err = client.Chat(ctx, ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &text}},
				RequestID: "go-live-parity", MaxTokens: 32, NonStreaming: true}, func(event ai.Event) error {
				done = done || event.Type == "done" && event.Provider != nil && event.Provider.ResponseID != ""
				return nil
			})
			if err != nil {
				var response *httpclient.Error
				if errors.As(err, &response) {
					t.Fatalf("configured provider request failed: %s (%d)", response.Code, response.Status)
				}
				t.Fatalf("configured provider did not produce a verified completion (%T)", err)
			}
			if !done {
				t.Fatal("configured provider omitted its completion identity")
			}
		})
	}
}
