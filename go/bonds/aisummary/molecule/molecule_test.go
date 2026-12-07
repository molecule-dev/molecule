package molecule

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/aisummary"
)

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
