package fetch_test

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/http/fetch"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestFetchWireModesAndRequestScope(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/quote":
			if r.Method != http.MethodGet || !slices.Equal(r.URL.Query()["kind"], []string{"existing", "added"}) ||
				r.Header.Get("Content-Type") != "application/json" {
				t.Error("Fetch defaults or appended query did not reach the prefixed path")
			}
			_, _ = io.WriteString(w, `{"ok":true}`)
		case "/api/unchanged":
			body, err := io.ReadAll(r.Body)
			if err != nil || r.Header.Get("Content-Type") != "text/plain" || string(body) != "go-text-body" {
				t.Error("an explicit content type or raw string body changed in transit")
			}
			_, _ = w.Write([]byte{0, 255, 7})
		case "/api/empty":
			w.WriteHeader(http.StatusNoContent)
		case "/api/invalid-json":
			_, _ = io.WriteString(w, `{"existing":true,"other":[]}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	client, err := fetch.New(fetch.Config{BaseURL: server.URL + "/api"})
	if err != nil {
		t.Fatal(err)
	}
	query := url.Values{"kind": {"added"}}
	value, response, err := fetch.JSON[map[string]bool](t.Context(), client, httpclient.Request{URL: "/quote?kind=existing", Query: query})
	if err != nil || !value["ok"] || response.Status != http.StatusOK || !slices.Equal(query["kind"], []string{"added"}) {
		t.Fatal("Fetch JSON request did not preserve the caller's input and response")
	}
	response, err = client.Do(t.Context(), httpclient.Request{URL: "/unchanged", Method: http.MethodPost, Body: "go-text-body",
		Header: http.Header{"content-type": {"text/plain"}}})
	if err != nil || !slices.Equal(response.Body, []byte{0, 255, 7}) {
		t.Fatal("Fetch binary response lost bytes")
	}
	value, response, err = fetch.JSON[map[string]bool](t.Context(), client, httpclient.Request{URL: "/empty"})
	if err != nil || value != nil || response.Status != http.StatusNoContent {
		t.Fatal("empty Fetch JSON response did not produce a nil value")
	}
	var failure *httpclient.Error
	if value, _, err := fetch.JSON[map[string]bool](t.Context(), client, httpclient.Request{URL: "/invalid-json"}); !errors.As(err, &failure) || failure.Code != "INVALID_JSON" || value != nil {
		t.Fatal("Fetch returned partially decoded data")
	}
	if _, err := client.Do(t.Context(), httpclient.Request{URL: "//go-untrusted.example.com/go-path?token=go-fixture-secret"}); !errors.As(err, &failure) || failure.Code != "OUTSIDE_ORIGIN" || strings.Contains(err.Error(), "go-fixture-secret") {
		t.Fatal("Fetch did not preserve transport origin and error redaction")
	}
	if _, err := client.Open(t.Context(), httpclient.Request{URL: "/quote", Method: http.MethodHead, Body: "go-body"}); !errors.As(err, &failure) || failure.Code != "INVALID_BODY" {
		t.Fatal("Fetch accepted a body for a HEAD request")
	}
}
