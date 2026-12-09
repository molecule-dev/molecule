package molecule

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/websearch"
)

func TestMoleculeWebSearchContract(t *testing.T) {
	var seen atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/services/web-search/search" || r.Method != http.MethodPost ||
			r.Header.Get("Authorization") != "Bearer go-fixture-molecule" || r.Header.Get("Content-Type") != "application/json" {
			t.Error("hosted search sent incorrect path, method or headers")
		}
		var request map[string]any
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error("hosted search did not send JSON")
		}
		seen.Add(1)
		switch request["query"] {
		case "go-fjord":
			if request["count"] != float64(2) || request["country"] != "no" || request["searchLang"] != "nb" {
				t.Error("localized search options were missing")
			}
			_, _ = w.Write([]byte(`{"query":"go-fjord","results":[{"url":"https://example.test/go","title":"go-fjord","description":"go-description"}]}`))
		case "go-explicit":
			if request["count"] != float64(0) || request["country"] != "" || request["searchLang"] != "" {
				t.Error("explicit zero search options were omitted")
			}
			_, _ = w.Write([]byte(`{"query":"go-explicit","results":[]}`))
		case "go-budget":
			if len(request) != 1 {
				t.Error("unset optional search fields were sent")
			}
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = w.Write([]byte(`{"errorKey":"broker.error.budgetExceeded","error":"go-private-fixture"}`))
		case "go-gateway":
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("<html>go-private-fixture</html>"))
		default:
			t.Error("unexpected search fixture")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	t.Setenv("MOLECULE_API_KEY", "go-fixture-molecule")
	t.Setenv("MOLECULE_SERVICES_URL", server.URL+"/api/v1/services/")
	p, err := New(Config{Timeout: time.Second})
	if err != nil || p.Name() != "molecule" {
		t.Fatalf("new hosted search: %v", err)
	}
	result, err := p.Search(t.Context(), "go-fjord", websearch.Options{Count: 2, Country: "no", SearchLang: "nb"})
	if err != nil || result.Query != "go-fjord" || len(result.Results) != 1 || result.Results[0].Description != "go-description" {
		t.Fatalf("deserialized search response: %+v %v", result, err)
	}
	if _, err := p.Search(t.Context(), "go-explicit", websearch.Options{CountSet: true, CountrySet: true, SearchLangSet: true}); err != nil {
		t.Fatal(err)
	}
	for _, failure := range []struct {
		query  string
		status int
		key    string
	}{{"go-budget", http.StatusPaymentRequired, "broker.error.budgetExceeded"}, {"go-gateway", http.StatusServiceUnavailable, ""}} {
		_, err := p.Search(t.Context(), failure.query, websearch.Options{})
		var serviceError *ServiceError
		if !errors.As(err, &serviceError) || serviceError.Status != failure.status || serviceError.ErrorKey != failure.key ||
			strings.Contains(err.Error(), "go-private-fixture") {
			t.Fatalf("unsafe or incomplete error: %v", err)
		}
	}
	_, err = p.Search(t.Context(), strings.Repeat("🌍", 201), websearch.Options{})
	var oversized *ServiceError
	if !errors.As(err, &oversized) || !errors.Is(err, websearch.ErrQuery) || oversized.Status != http.StatusRequestEntityTooLarge ||
		oversized.ErrorKey != "hostedServices.error.inputTooLarge" || seen.Load() != 4 {
		t.Fatalf("invalid oversized query handling: %v", err)
	}
}

func TestMoleculeWebSearchEndpointPolicy(t *testing.T) {
	for _, raw := range []string{
		DefaultServicesURL, "http://localhost:8080", "http://[::1]", "http://127.0.0.2", "http://10.1.2.3",
		"http://192.168.2.3", "http://172.16.2.3", "http://go.host.docker.internal",
	} {
		if _, err := New(Config{ServicesURL: raw}); err != nil {
			t.Fatalf("rejected an authorized local or TLS endpoint: %v", err)
		}
	}
	for _, raw := range []string{
		"host.example.test", "http://127.example.test", "http://172.32.2.3", "http://10.256.0.1", "http://100.64.0.1",
		"http://public.example.test", "https://fixture@example.test", "https://example.test?token=go-private-fixture",
	} {
		if _, err := New(Config{ServicesURL: raw}); err == nil || strings.Contains(err.Error(), "go-private-fixture") {
			t.Fatal("accepted an unsafe endpoint or disclosed a fixture")
		}
	}
	t.Setenv("MOLECULE_API_KEY", "")
	p, err := New(Config{ServicesURL: DefaultServicesURL})
	if err != nil {
		t.Fatal(err)
	}
	_, err = p.Search(t.Context(), "go-no-credential", websearch.Options{})
	var missing *ServiceError
	if !errors.As(err, &missing) || missing.Status != http.StatusUnauthorized || missing.ErrorKey != "hostedServices.error.tokenInvalid" {
		t.Fatalf("missing credential did not fail closed: %v", err)
	}
}
