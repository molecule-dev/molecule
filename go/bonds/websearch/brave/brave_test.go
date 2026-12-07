package brave_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/websearch/brave"
	"github.com/molecule-dev/molecule/go/core/websearch"
)

func TestBraveProtocol(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		params := r.URL.Query()
		if r.URL.Path != "/res/v1/web/search" || r.Header.Get("X-Subscription-Token") != "fixture" || r.Header.Get("Accept") != "application/json" {
			t.Error("Brave search request did not match its protocol")
			w.WriteHeader(400)
			return
		}
		switch params.Get("q") {
		case "go fixture & testing":
			if params.Get("count") != "20" || params.Get("country") != "ee" || params.Get("search_lang") != "en" {
				t.Error("Brave search lost localized query options")
			}
			_, _ = w.Write([]byte(`{"query":{"original":"go vendor result"},"web":{"results":[{"title":"go first","url":"https://example.test/a","description":"go summary"},{"title":"go second","url":"https://example.test/b"}]}}`))
		case "go empty":
			_, _ = w.Write([]byte(`{}`))
		case "go limited":
			w.WriteHeader(429)
			_, _ = w.Write([]byte("fixture sensitive diagnostic"))
		default:
			t.Error("unexpected Brave query")
			w.WriteHeader(400)
		}
	}))
	defer srv.Close()
	provider, err := brave.New(brave.Config{BaseURL: srv.URL, APIKey: "fixture", Defaults: websearch.Options{Country: "ee", SearchLang: "en"}})
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.Search(t.Context(), "go fixture & testing", websearch.Options{Count: 30})
	if err != nil || result.Query != "go vendor result" || len(result.Results) != 2 || result.Results[0].Description != "go summary" || result.Results[1].Title != "go second" {
		t.Fatalf("Brave response did not preserve query, order and snippet: %v", err)
	}
	result, err = provider.Search(t.Context(), "go empty", websearch.Options{})
	if err != nil || result.Query != "go empty" || result.Results == nil || len(result.Results) != 0 {
		t.Fatalf("Brave empty response shape changed: %v", err)
	}
	if _, err := provider.Search(t.Context(), "go limited", websearch.Options{}); !errors.Is(err, websearch.ErrRateLimit) || strings.Contains(err.Error(), "fixture") {
		t.Fatal("Brave rate limit lost its classification or leaked the response body")
	}
	if _, err := provider.Search(t.Context(), strings.Repeat("🎵", 201), websearch.Options{}); !errors.Is(err, websearch.ErrQuery) {
		t.Fatal("oversized UTF-16 web search reached the vendor")
	}
}

func TestBraveSearchLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_LOOKUPS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_LOOKUPS=1 for a bounded web search")
	}
	if os.Getenv("BRAVE_SEARCH_API_KEY") == "" {
		t.Skip("credential binding is absent")
	}
	provider, err := brave.New(brave.Config{})
	if err != nil {
		t.Fatal("invalid Brave live configuration")
	}
	result, err := provider.Search(t.Context(), "Go language package net/http documentation", websearch.Options{Count: 1})
	if err != nil || len(result.Results) == 0 || result.Results[0].URL == "" {
		t.Fatalf("Brave live search did not return a result: %v", err)
	}
}
