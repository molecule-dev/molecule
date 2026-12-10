package opencompat_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
)

func TestMoonshotProfileDefaults(t *testing.T) {
	t.Setenv("MOONSHOT_BASE_URL", "https://example.test/v1")
	t.Setenv("MOONSHOT_COMPLETIONS_PATH", "/chat/completions")
	cfg, err := opencompat.Configuration("moonshot")
	if err != nil || cfg.Endpoint != "https://example.test/v1/chat/completions" || cfg.DefaultModel != "kimi-k3.1-pro-highspeed" ||
		cfg.MaxTokens != 4096 || cfg.Timeout != 15*time.Minute || cfg.Retry.MaxRetries != 3 {
		t.Fatal("the Moonshot profile did not preserve the public model, deadline, and retry defaults")
	}
}

func TestMoonshotQuotaAndCallerCancellation(t *testing.T) {
	for _, test := range []struct {
		name             string
		nonStreaming     bool
		untilAborted     bool
		expectedRequests int
	}{
		{"streaming-bounded", false, false, 1},
		{"single-bounded", true, false, 1},
		{"streaming-until-aborted", false, true, 2},
		{"single-until-aborted", true, true, 2},
	} {
		t.Run(test.name, func(t *testing.T) {
			var requestBody string
			var mu sync.Mutex
			var requests int
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, err := io.ReadAll(io.LimitReader(r.Body, 4096))
				mu.Lock()
				defer mu.Unlock()
				requests++
				if err != nil || r.Header.Get("X-Mol-Request-Id") != "go-moonshot-retry" || r.Header.Get("Authorization") != "Bearer go-moonshot-fixture" {
					t.Error("Moonshot lost its request correlation or authorization")
				}
				if requestBody == "" {
					requestBody = string(body)
				} else if requestBody != string(body) {
					t.Error("a replay changed the original Moonshot request")
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = io.WriteString(w, `{"error":{"type":"exceeded_current_quota_error","message":"go-private-rejection-detail"}}`)
			}))
			defer server.Close()
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			var events []ai.RateLimitEvent
			provider, err := opencompat.New(opencompat.Config{Name: "moonshot", Endpoint: server.URL, DefaultModel: "go-moonshot-model",
				APIKey: "go-moonshot-fixture", Retry: opencompat.RetryPolicy{MaxRetries: 3, UntilAborted: test.untilAborted, BaseDelay: time.Millisecond},
				OnRateLimit: func(value ai.RateLimitEvent) {
					events = append(events, value)
					if test.untilAborted && len(events) == 2 {
						cancel()
					}
				}})
			if err != nil {
				t.Fatal("could not initialize the Moonshot quota fixture")
			}
			message := "go-moonshot-request"
			input := ai.Chat{RequestID: "go-moonshot-retry", NonStreaming: test.nonStreaming, Messages: []ai.Message{{Role: ai.User, Text: &message}}}
			emit := func(ai.Event) error { t.Error("Moonshot emitted a completion after a rejected request"); return nil }
			if test.untilAborted {
				if err := provider.Chat(context.Background(), input, emit); err == nil || !strings.Contains(err.Error(), "cancelable context") {
					t.Fatal("unlimited Moonshot retries accepted a context without cancellation")
				}
			}
			err = provider.Chat(ctx, input, emit)
			want := opencompat.ErrQuotaExhausted
			if test.untilAborted {
				want = context.Canceled
			}
			mu.Lock()
			defer mu.Unlock()
			if !errors.Is(err, want) || strings.Contains(err.Error(), "go-private-rejection-detail") || requests != test.expectedRequests || len(events) != requests {
				t.Fatal("Moonshot misclassified quota exhaustion, retried outside its policy, or exposed a provider diagnostic")
			}
			for i, event := range events {
				if event.Provider != "moonshot" || event.Attempt != i+1 || event.Status != http.StatusTooManyRequests || event.WillRetry != test.untilAborted {
					t.Fatal("Moonshot rate-limit telemetry did not describe the exact retry")
				}
			}
		})
	}
}
