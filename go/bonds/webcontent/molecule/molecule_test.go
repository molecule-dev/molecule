package molecule

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/webcontent"
)

func TestHostedWebContentForwardsTypedBrowserAndExtractionOptions(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := requests.Add(1)
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-fixture" {
			t.Error("incorrect hosted web content request metadata")
		}
		var payload struct {
			webcontent.Source
			Options *webcontent.Options
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Error("could not decode wire request")
			w.WriteHeader(400)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch n {
		case 1:
			if r.URL.Path != "/api/v1/services/web-content/fetch" || payload.URL != "https://example.test/go-content" ||
				payload.HTML != "" || payload.BaseURL != "" || payload.Options == nil || payload.Options.Mode != webcontent.Browser ||
				payload.Options.Format != webcontent.Text || payload.Options.SettleMS == nil || *payload.Options.SettleMS != 250 ||
				payload.Options.IncludeLinks == nil || !*payload.Options.IncludeLinks {
				t.Error("incorrect hosted browser parameters")
			}
			_, _ = w.Write([]byte(`{"url":"https://example.test/go-content","format":"text","content":"Go content","links":[],"bytes":10,"truncated":false}`))
		case 2:
			if r.URL.Path != "/api/v1/services/web-content/extract" || payload.URL != "" || payload.HTML != "<p>Go article</p>" ||
				payload.BaseURL != "https://example.test/go-base" || payload.Options != nil {
				t.Error("incorrect hosted extraction parameters")
			}
			_, _ = w.Write([]byte(`{"format":"markdown","content":"Go article","bytes":17,"truncated":false}`))
		default:
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"errorKey":"hostedServices.error.rateLimited","error":"go-private-provider-body"}`))
		}
	}))
	defer server.Close()
	client, err := New(Config{APIKey: "go-fixture", ServicesURL: server.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal(err)
	}
	include, settle := true, 250
	out, err := client.Fetch(t.Context(), webcontent.Source{URL: " https://example.test/go-content "},
		webcontent.Options{Mode: webcontent.Browser, Format: webcontent.Text, IncludeLinks: &include, SettleMS: &settle})
	if err != nil || out.Content != "Go content" || out.Links == nil || len(*out.Links) != 0 || out.Format != webcontent.Text {
		t.Fatal("hosted browser reply lost metadata")
	}
	extracted, err := client.Extract(t.Context(), webcontent.Source{HTML: "<p>Go article</p>", BaseURL: "https://example.test/go-base"}, webcontent.Options{})
	if err != nil || extracted.Content != "Go article" || extracted.Links != nil {
		t.Fatal("hosted extraction changed basic content")
	}
	_, err = client.Fetch(t.Context(), webcontent.Source{URL: "https://example.test/go-content"}, webcontent.Options{})
	var failure *ServiceError
	if !errors.As(err, &failure) || failure.Status != 429 || failure.Key != "hostedServices.error.rateLimited" ||
		strings.Contains(err.Error(), "go-private-provider-body") {
		t.Fatal("unstable provider message escaped its safe error envelope")
	}
	_, err = client.Extract(t.Context(), webcontent.Source{HTML: strings.Repeat("x", webcontent.MaxHTMLChars+1)}, webcontent.Options{})
	if !errors.As(err, &failure) || failure.Status != 413 || requests.Load() != 3 {
		t.Fatal("oversized or invalid input reached the hosted service")
	}
}
