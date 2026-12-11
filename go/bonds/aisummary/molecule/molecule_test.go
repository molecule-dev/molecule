package molecule

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/aisummary"
)

func TestHostedSummaryResponseAndRetryContract(t *testing.T) {
	const fixtureKey = "go-scoped-summary-fixture"
	var requests, redirects atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/go-unexpected-redirect" {
			redirects.Add(1)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		requests.Add(1)
		var input aisummary.Input
		if r.Method != http.MethodPost || r.URL.Path != "/services/summarization/summarize" || r.Header.Get("Authorization") != "Bearer "+fixtureKey ||
			json.NewDecoder(r.Body).Decode(&input) != nil {
			t.Error("the scoped summarization wire request changed")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch input.Text {
		case "go-empty-summary":
			fmt.Fprint(w, `{"summary":"","withinCap":false,"attempts":1}`)
		case "go-nonobject":
			fmt.Fprint(w, `["go-response"]`)
		case "go-wrong-field":
			fmt.Fprint(w, `{"Summary":"go-case-sensitive"}`)
		case "go-extra-metadata":
			fmt.Fprintf(w, `{"summary":"go-text","padding":"%s"}`, strings.Repeat("a", 2<<20))
		case "go-large-response":
			fmt.Fprintf(w, `{"summary":"go-text","padding":"%s"}`, strings.Repeat("a", 8<<20))
		case "go-invalid-json":
			fmt.Fprint(w, `{"summary":`)
		case "go-refused":
			w.Header().Set("Retry-After", "3.2")
			w.WriteHeader(http.StatusPaymentRequired)
			fmt.Fprint(w, `{"errorKey":"broker.error.unknown","code":"hostedServices.error.allowance","error":"`+fixtureKey+`"}`)
		case "go-long-error":
			w.Header().Set("Retry-After", "7")
			w.WriteHeader(http.StatusTooManyRequests)
			fmt.Fprintf(w, `{"errorKey":"broker.error.rateLimited","error":"%s"}`, strings.Repeat("a", 8192))
		case "go-redirect":
			http.Redirect(w, r, "/go-unexpected-redirect", http.StatusTemporaryRedirect)
		default:
			t.Error("unexpected request from summary validation")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)
	provider, err := New(Config{APIKey: fixtureKey, ServicesURL: server.URL + "/services/"})
	if err != nil {
		t.Fatal(err)
	}
	for _, sample := range []struct {
		input, key string
		status     int
		retry      time.Duration
	}{
		{"go-nonobject", "hostedServices.error.upstreamFailed", 502, 0},
		{"go-wrong-field", "hostedServices.error.invalidResponse", 502, 0},
		{"go-large-response", "", 502, 0},
		{"go-invalid-json", "", 502, 0},
		{"go-refused", "hostedServices.error.allowance", 402, 4 * time.Second},
		{"go-long-error", "", 429, 7 * time.Second},
		{"go-redirect", "", 307, 0},
	} {
		t.Run(sample.input, func(t *testing.T) {
			_, err := provider.Summarize(t.Context(), aisummary.Input{Text: sample.input})
			var failure *ServiceError
			if !errors.As(err, &failure) || !errors.Is(err, ErrUpstream) || failure.Status != sample.status ||
				failure.Key != sample.key || strings.Contains(err.Error(), fixtureKey) {
				t.Fatal("the summary failure lost its status, stable error key, or redaction")
			}
			if sample.retry == 0 && failure.RetryAfter != nil || sample.retry != 0 && (failure.RetryAfter == nil || *failure.RetryAfter != sample.retry) {
				t.Fatal("the summary failure carried an incorrect retry delay")
			}
		})
	}
	if redirects.Load() != 0 {
		t.Fatal("the hosted summary client sent a redirected request")
	}
	empty, err := provider.Summarize(t.Context(), aisummary.Input{Text: "go-empty-summary"})
	if err != nil || empty.Summary != "" || empty.WithinCap == nil || *empty.WithinCap || empty.Attempts != 1 {
		t.Fatal("an empty returned summary lost its valid metering fields")
	}
	if result, err := provider.Summarize(t.Context(), aisummary.Input{Text: "go-extra-metadata"}); err != nil || result.Summary != "go-text" {
		t.Fatal("the valid hosted payload exceeded the client limit before the documented service limit")
	}
	prior := requests.Load()
	for _, invalid := range []aisummary.Input{{}, {Text: "go-no-request", Format: "other"},
		{Text: "go-no-request", Focus: strings.Repeat("🌱", MaxFocusChars/2+1)}, {Text: "go-no-request", MaxLength: MaxLength + 1}} {
		if _, err := provider.Summarize(t.Context(), invalid); !errors.Is(err, aisummary.ErrInput) {
			t.Fatal("invalid hosted summary options reached the transport")
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := provider.Summarize(ctx, aisummary.Input{Text: "go-no-request"}); !errors.Is(err, context.Canceled) {
		t.Fatal("hosted summary did not preserve the caller's context cancellation")
	}
	if requests.Load() != prior {
		t.Fatal("invalid or canceled hosted summary unexpectedly made a request")
	}
	server.Close()
	var unavailable *ServiceError
	if _, err := provider.Summarize(t.Context(), aisummary.Input{Text: "go-transport"}); !errors.As(err, &unavailable) || unavailable.Status != 502 || unavailable.Key != "" {
		t.Fatal("hosted summary transport failure lost its safe gateway classification")
	}
}

func TestHostedSummaryProtocolAndLimits(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input aisummary.Input
		if r.Method != "POST" || r.URL.Path != "/services/summarization/summarize" || r.Header.Get("Authorization") != "Bearer go-summary-token" ||
			json.NewDecoder(r.Body).Decode(&input) != nil || input.Provider != "" || input.Model != "" {
			t.Error("hosted summarizer did not use configured authorization and service-owned model selection")
			w.WriteHeader(400)
			return
		}
		if input.Text == "go-refusal" {
			w.WriteHeader(402)
			fmt.Fprint(w, `{"errorKey":"broker.error.budgetExceeded","error":"go-summary-token"}`)
			return
		}
		if input.Text != "go-long-prose" || input.MaxWords != 7 || input.Sentences != 1 || input.Format != aisummary.TLDR {
			t.Error("summary options changed on the wire")
		}
		fmt.Fprint(w, `{"summary":"Go tests use the hosted API.","withinCap":true,"attempts":1,"usage":{"inputTokens":10,"outputTokens":6}}`)
	}))
	defer srv.Close()
	provider, err := New(Config{APIKey: "go-summary-token", ServicesURL: srv.URL + "/services"})
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.Summarize(t.Context(), aisummary.Input{Text: "go-long-prose", MaxWords: 7, Sentences: 1, Format: aisummary.TLDR, Model: "go-local-only", Provider: "go-not-forwarded"})
	if err != nil || result.Summary == "" || result.Usage == nil || result.Usage.OutputTokens != 6 || result.WithinCap == nil || !*result.WithinCap {
		t.Fatal("hosted summarizer response shape was lost")
	}
	var failure *ServiceError
	if _, err := provider.Summarize(t.Context(), aisummary.Input{Text: "go-refusal"}); !errors.As(err, &failure) ||
		failure.Status != 402 || failure.Key != "broker.error.budgetExceeded" || strings.Contains(err.Error(), "go-summary-token") {
		t.Fatal("hosted service retained incorrect or sensitive refusal details")
	}
	if _, err := provider.Summarize(t.Context(), aisummary.Input{Text: strings.Repeat("🎵", MaxTextChars/2+1)}); !errors.As(err, &failure) || failure.Status != 413 {
		t.Fatal("hosted UTF-16 text limit was not enforced")
	}
	if _, err := provider.Summarize(t.Context(), aisummary.Input{Text: "go-text", Attempts: MaxAttempts + 1}); !errors.Is(err, aisummary.ErrInput) {
		t.Fatal("hosted summarizer accepted attempts above its quota")
	}
}
