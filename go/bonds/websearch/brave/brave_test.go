package brave_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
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
			if params.Get("count") != "5" || params.Get("country") != "ee" || params.Get("search_lang") != "en" {
				t.Error("Brave search lost the provider defaults")
			}
			_, _ = w.Write([]byte(`{}`))
		case "go explicit":
			if params.Get("count") != "1" || params.Has("country") || params.Has("search_lang") {
				t.Error("Brave search did not preserve explicit zero or clear the localization defaults")
			}
			_, _ = w.Write([]byte(`{"query":{"original":""},"web":{"results":[{}, {"title":null,"url":null,"description":""}]}}`))
		case "go non-json":
			_, _ = w.Write([]byte("<html>go sensitive fixture</html>"))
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
	result, err = provider.Search(t.Context(), "go explicit", websearch.Options{CountSet: true, CountrySet: true, SearchLangSet: true})
	encoded, encodeErr := json.Marshal(result)
	if err != nil || encodeErr != nil || string(encoded) != `{"query":"","results":[{"title":"","url":""},{"title":"","url":""}]}` {
		t.Fatalf("explicit locale values or absent result fields changed: %v", err)
	}
	if _, err := provider.Search(t.Context(), "go limited", websearch.Options{}); !errors.Is(err, websearch.ErrRateLimit) || strings.Contains(err.Error(), "fixture") {
		t.Fatal("Brave rate limit lost its classification or leaked the response body")
	}
	if _, err := provider.Search(t.Context(), strings.Repeat("🎵", 201), websearch.Options{}); !errors.Is(err, websearch.ErrQuery) {
		t.Fatal("oversized UTF-16 web search reached the vendor")
	}
	if _, err := provider.Search(t.Context(), "\ufeff", websearch.Options{}); !errors.Is(err, websearch.ErrQuery) {
		t.Fatal("Brave search accepted a query containing only JavaScript whitespace")
	}
	var failure *brave.Error
	if _, err := provider.Search(t.Context(), "go non-json", websearch.Options{}); !errors.Is(err, websearch.ErrUpstream) ||
		!errors.As(err, &failure) || failure.Status != http.StatusOK || strings.Contains(err.Error(), "sensitive fixture") {
		t.Fatal("invalid JSON lost its safe status or disclosed vendor content")
	}
}

func TestBraveSearchCredentialStaysOnItsConfiguredEndpoint(t *testing.T) {
	const ambient = "go-ambient-brave-fixture"
	const custom = "go-custom-brave-fixture"
	t.Setenv("BRAVE_SEARCH_API_KEY", ambient)
	var calls, redirects atomic.Int32
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirects.Add(1)
		w.WriteHeader(http.StatusBadRequest)
	}))
	defer destination.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("X-Subscription-Token") != custom {
			t.Error("custom Brave proxy did not use its explicitly configured token")
		}
		http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	withoutKey, err := brave.New(brave.Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	_, err = withoutKey.Search(t.Context(), "go search", websearch.Options{})
	var failure *brave.Error
	if !errors.Is(err, brave.ErrMissingKey) || !errors.As(err, &failure) || failure.Status != 0 || calls.Load() != 0 {
		t.Fatal("Brave search forwarded the default environment token to a custom URL")
	}
	config := brave.Config{BaseURL: server.URL, APIKey: custom}
	proxy, err := brave.New(config)
	if err != nil {
		t.Fatal(err)
	}
	_, err = proxy.Search(t.Context(), "go search", websearch.Options{})
	if !errors.As(err, &failure) || failure.Status != http.StatusTemporaryRedirect || redirects.Load() != 0 || calls.Load() != 1 {
		t.Fatal("Brave search followed a redirect or retried its request")
	}
	details, err := json.Marshal(config)
	if err != nil || strings.Contains(string(details), custom) || strings.Contains(fmt.Sprintf("%v %#v %#v", config, config, proxy), custom) {
		t.Fatal("Brave configuration formatting exposed the token")
	}
	if definitions := brave.SecretDefinitions(); len(definitions) != 1 || definitions[0].Key != "BRAVE_SEARCH_API_KEY" || definitions[0].HelpURL == "" {
		t.Fatal("Brave search did not declare its required secret")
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
