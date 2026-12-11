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

func TestMoonshotRetryAfterHeader(t *testing.T) {
	fixtures := []struct {
		name         string
		header       string
		delay        int64
		value        *float64
		untilAborted bool
	}{
		{name: "date_uses_backoff", header: time.Now().Add(10 * time.Minute).UTC().Format(http.TimeFormat), delay: 1000},
		{name: "zero_seconds_uses_jitter", header: "0", value: new(float64)},
		{name: "large_delay_is_bounded", header: "120", delay: 60_000, value: new(120.0)},
		{name: "large_delay_with_until_aborted", header: "120", delay: 60_000, value: new(120.0), untilAborted: true},
	}
	for _, fixture := range fixtures {
		t.Run(fixture.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Retry-After", fixture.header)
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = io.WriteString(w, `{"error":{"type":"rate_limit_error"}}`)
			}))
			defer server.Close()

			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var reported []ai.RateLimitEvent
			config, err := opencompat.Configuration("moonshot")
			if err != nil {
				t.Fatal("could not initialize the Moonshot profile")
			}
			config.Endpoint, config.APIKey = server.URL, "go-moonshot-fixture"
			config.Retry.UntilAborted = fixture.untilAborted
			config.OnRateLimit = func(event ai.RateLimitEvent) {
				reported = append(reported, event)
				cancel()
			}
			provider, err := opencompat.New(config)
			if err != nil {
				t.Fatal("could not initialize the Moonshot retry fixture")
			}
			request := ai.Chat{NonStreaming: true, Messages: []ai.Message{{Role: ai.User, Text: new("go-retry-fixture")}}}
			if err := provider.Chat(ctx, request, func(ai.Event) error { return nil }); !errors.Is(err, context.Canceled) || len(reported) != 1 {
				t.Fatal("Moonshot did not report a single rate limit before cancellation")
			}
			event := reported[0]
			if !event.WillRetry || event.RetryInMS < fixture.delay || event.RetryInMS >= fixture.delay+500 {
				t.Fatalf("Moonshot backoff was %dms after status %d", event.RetryInMS, event.Status)
			}
			if fixture.value == nil && event.RetryAfterSeconds != nil || fixture.value != nil &&
				(event.RetryAfterSeconds == nil || *event.RetryAfterSeconds != *fixture.value) {
				t.Fatal("Moonshot did not report the expected retry header metadata")
			}
		})
	}
	t.Run("published_provider", func(t *testing.T) {
		reference := os.Getenv("MOLECULE_TEST_MOONSHOT_NODE_DIR")
		if reference == "" {
			t.Skip("requires the pinned Moonshot provider")
		}
		var arguments []string
		for _, fixture := range fixtures {
			policy := "bounded"
			if fixture.untilAborted {
				policy = "until-aborted"
			}
			arguments = append(arguments, fixture.header, policy)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, "node", append([]string{"--input-type=module", "--eval", publishedMoonshotBackoff, "--"}, arguments...)...)
		command.Dir = reference
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		output, err := command.Output()
		var events []ai.RateLimitEvent
		if err != nil || json.Unmarshal(output, &events) != nil || len(events) != len(fixtures) {
			t.Fatal("the published Moonshot retry fixture did not complete")
		}
		for index, fixture := range fixtures {
			event := events[index]
			if !event.WillRetry || event.RetryInMS != fixture.delay ||
				fixture.value == nil && event.RetryAfterSeconds != nil || fixture.value != nil &&
				(event.RetryAfterSeconds == nil || *event.RetryAfterSeconds != *fixture.value) {
				t.Fatalf("the published Moonshot retry behavior diverged for %s", fixture.name)
			}
		}
	})
}

const publishedMoonshotBackoff = `
import {createProvider} from '@molecule/api-ai-moonshot';
Math.random = () => 0;
const events = [];
const args = process.argv.slice(1);
for (let i = 0; i < args.length; i += 2) {
  const [value, policy] = args.slice(i, i+2);
  const controller = new AbortController();
  globalThis.fetch = async () => new Response('{"error":{"type":"rate_limit_error"}}', {
    status:429,headers:{'content-type':'application/json','retry-after':value},
  });
  const provider = createProvider({apiKey:'go-moonshot-fixture', rateLimitRetries:policy === 'until-aborted' ? policy : 3, onRateLimit(event) {
    events.push(event);
    controller.abort();
  }});
  try {
    for await (const _ of provider.chat({stream:false, signal:controller.signal,
      messages:[{role:'user',content:'go-retry-fixture'}]})) {}
  } catch (error) {
    if (error !== controller.signal.reason) throw error;
  }
}
process.stdout.write(JSON.stringify(events));
`
