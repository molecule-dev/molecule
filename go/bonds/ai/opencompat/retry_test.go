package opencompat_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestCompatibleRateLimitRetry(t *testing.T) {
	for _, stream := range []bool{false, true} {
		name := "json"
		if stream {
			name = "sse"
		}
		t.Run(name, func(t *testing.T) {
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if attempts.Add(1) == 1 {
					w.Header().Set("Retry-After", "0")
					w.WriteHeader(503)
					return
				}
				const output = `{"id":"go-retry","choices":[{"message":{"content":"go-result"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`
				if stream {
					w.Header().Set("Content-Type", "text/event-stream")
					_, _ = io.WriteString(w, "data: "+output+"\n\ndata: [DONE]\n\n")
				} else {
					w.Header().Set("Content-Type", "application/json")
					_, _ = io.WriteString(w, output)
				}
			}))
			defer server.Close()
			var recorded, waiting []ai.RateLimitEvent
			provider, err := opencompat.New(opencompat.Config{Name: "go-retry-fixture", DefaultModel: "go-model", Endpoint: server.URL,
				AllowAnonymous: true, OnRateLimit: func(event ai.RateLimitEvent) { recorded = append(recorded, event) },
				Retry: opencompat.RetryPolicy{MaxRetries: 1, BaseDelay: time.Millisecond, MaxDelay: time.Second}})
			if err != nil {
				t.Fatal(err)
			}
			message := "go-retry"
			var result ai.Event
			call := ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &message}}, NonStreaming: !stream,
				OnProviderWait: func(event ai.RateLimitEvent) { waiting = append(waiting, event) }}
			if err = provider.Chat(t.Context(), call, func(event ai.Event) error { result = event; return nil }); err != nil ||
				result.Type != "done" || result.Provider == nil || result.Provider.ResponseID != "go-retry" || attempts.Load() != 2 {
				t.Fatalf("provider retry failed to return one successful completion: %v", err)
			}
			if len(recorded) != 1 || len(waiting) != 1 || !recorded[0].WillRetry || recorded[0].Attempt != 1 || recorded[0].Status != 503 ||
				recorded[0].RetryAfterSeconds == nil || *recorded[0].RetryAfterSeconds != 0 || waiting[0].RetryInMS != 1 {
				t.Fatal("recovered upstream rejection did not emit the retry and wait events")
			}
		})
	}
}

func TestCompatibleRetryRespectsLongWaitAndCancellation(t *testing.T) {
	for _, cancelEarly := range []bool{false, true} {
		var attempts atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			attempts.Add(1)
			if !cancelEarly {
				w.Header().Set("Retry-After", "60")
			}
			w.WriteHeader(429)
		}))
		t.Cleanup(server.Close)
		var recorded ai.RateLimitEvent
		provider, err := opencompat.New(opencompat.Config{Name: "go-retry-fixture", DefaultModel: "go-model", Endpoint: server.URL,
			AllowAnonymous: true, OnRateLimit: func(event ai.RateLimitEvent) { recorded = event },
			Retry: opencompat.RetryPolicy{MaxRetries: 3, BaseDelay: time.Millisecond, MaxDelay: time.Second}})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		message := "go-retry"
		input := ai.Chat{Messages: []ai.Message{{Role: ai.User, Text: &message}},
			OnProviderWait: func(ai.RateLimitEvent) { cancel() }}
		err = provider.Chat(ctx, input, func(ai.Event) error { return nil })
		cancel()
		if attempts.Load() != 1 || recorded.WillRetry != cancelEarly {
			t.Fatal("provider retried without reachability or ignored the server's longer requested delay")
		}
		if cancelEarly {
			if !errors.Is(err, context.Canceled) {
				t.Fatal("request cancellation during backoff was lost")
			}
		} else {
			var status *httpclient.Error
			if !errors.As(err, &status) || status.Status != 429 || recorded.RetryAfterSeconds == nil || *recorded.RetryAfterSeconds != 60 {
				t.Fatal("terminal overload lost its upstream status and requested delay")
			}
		}
	}
}
