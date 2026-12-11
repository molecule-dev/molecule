package hostedwire_test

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

	image "github.com/molecule-dev/molecule/go/bonds/aiimage/molecule"
	summary "github.com/molecule-dev/molecule/go/bonds/aisummary/molecule"
	documents "github.com/molecule-dev/molecule/go/bonds/documenttext/molecule"
	transform "github.com/molecule-dev/molecule/go/bonds/image/molecule"
	content "github.com/molecule-dev/molecule/go/bonds/moderation/molecule"
	textscan "github.com/molecule-dev/molecule/go/bonds/ocr/molecule"
	pdf "github.com/molecule-dev/molecule/go/bonds/pdf/molecule"
	translate "github.com/molecule-dev/molecule/go/bonds/translation/molecule"
	extract "github.com/molecule-dev/molecule/go/bonds/webcontent/molecule"
	search "github.com/molecule-dev/molecule/go/bonds/websearch/molecule"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/aisummary"
	"github.com/molecule-dev/molecule/go/core/moderation"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/core/websearch"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

func TestHostedProjectConfigurationsRedactCredentials(t *testing.T) {
	const key = "go-private-config-fixture"
	for _, config := range []any{
		documents.Config{APIKey: key},
		transform.Config{APIKey: key},
		textscan.Config{APIKey: key},
		pdf.Config{APIKey: key},
		extract.Config{APIKey: key},
	} {
		encoded, err := json.Marshal(config)
		if err != nil || strings.Contains(string(encoded), key) ||
			strings.Contains(fmt.Sprintf("%v %+v %#v", config, config, config), key) {
			t.Errorf("hosted configuration %T exposed its credentials", config)
		}
	}
}

func TestHostedServiceKeepsRetryHintsAndClassifiesTransportFailures(t *testing.T) {
	const key = "go-project-test-credential"
	var requests atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+key || r.URL.Path != "/pdf/from-html" {
			t.Error("hosted request did not use its configured scope")
		}
		w.Header().Set("Retry-After", "3")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = fmt.Fprintf(w, `{"error":"%s","errorKey":"hostedServices.error.paused"}`, key)
	}))
	t.Cleanup(upstream.Close)
	provider, err := pdf.New(pdf.Config{APIKey: key, ServicesURL: upstream.URL, Timeout: time.Second})
	if err != nil {
		t.Fatal("could not configure the loopback hosted PDF fixture")
	}
	_, err = provider.Render(t.Context(), "<p>Go fixture</p>", nil)
	var failure *hostedwire.ServiceError
	if !errors.As(err, &failure) || failure.Status != http.StatusServiceUnavailable ||
		failure.Key != "hostedServices.error.paused" || failure.RetryAfter == nil || *failure.RetryAfter != 3*time.Second ||
		strings.Contains(err.Error(), key) || requests.Load() != 1 {
		t.Fatal("the hosted response lost its status or retry hint, retried, or exposed response data")
	}
	upstream.Close()
	_, err = provider.Render(t.Context(), "<p>Go fixture</p>", nil)
	if !errors.As(err, &failure) || failure.Status != http.StatusBadGateway || failure.Key != "" ||
		failure.RetryAfter != nil || strings.Contains(err.Error(), key) {
		t.Fatal("the hosted transport did not produce a sanitized gateway failure")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := provider.Render(ctx, "<p>Go fixture</p>", nil); !errors.Is(err, context.Canceled) {
		t.Fatal("the hosted client did not preserve cancellation")
	}
}

func TestHostedProvidersKeepProjectCredentialsAtTheirConfiguredEndpoint(t *testing.T) {
	const configuredKey = "go-synthetic-project-key"
	const explicitKey = "go-synthetic-override-key"
	var configuredRequests, overrideRequests, redirects atomic.Int64
	configured := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/go-redirect" {
			redirects.Add(1)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+configuredKey {
			t.Error("configured provider did not use its own credential")
		}
		configuredRequests.Add(1)
		http.Redirect(w, r, "/go-redirect", http.StatusTemporaryRedirect)
	}))
	t.Cleanup(configured.Close)
	override := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+explicitKey {
			t.Error("override provider received a credential from outside its scope")
		}
		overrideRequests.Add(1)
		w.WriteHeader(http.StatusForbidden)
	}))
	t.Cleanup(override.Close)
	t.Setenv("MOLECULE_SERVICES_URL", configured.URL+"/")
	t.Setenv("MOLECULE_API_KEY", configuredKey)

	for _, fixture := range []struct {
		name string
		call func(context.Context, string, string) error
	}{
		{"summary", func(ctx context.Context, endpoint, key string) error {
			provider, err := summary.New(summary.Config{ServicesURL: endpoint, APIKey: key})
			if err == nil {
				_, err = provider.Summarize(ctx, aisummary.Input{Text: "go-summary-fixture"})
			}
			return err
		}},
		{"moderation", func(ctx context.Context, endpoint, key string) error {
			provider, err := content.New(content.Config{ServicesURL: endpoint, APIKey: key})
			if err == nil {
				_, err = provider.Check(ctx, "go-moderation-fixture", moderation.Options{})
			}
			return err
		}},
		{"translation", func(ctx context.Context, endpoint, key string) error {
			provider, err := translate.New(translate.Config{ServicesURL: endpoint, APIKey: key})
			if err == nil {
				_, err = provider.Translate(ctx, translation.Request{Texts: []string{"go-translation-fixture"}, TargetLang: "en"})
			}
			return err
		}},
		{"image", func(ctx context.Context, endpoint, key string) error {
			provider, err := image.New(image.Config{ServicesURL: endpoint, APIKey: key})
			if err == nil {
				_, err = provider.Generate(ctx, aiimage.Generate{Prompt: "go-image-fixture"})
			}
			return err
		}},
		{"web-search", func(ctx context.Context, endpoint, key string) error {
			provider, err := search.New(search.Config{ServicesURL: endpoint, APIKey: key})
			if err == nil {
				_, err = provider.Search(ctx, "go-search-fixture", websearch.Options{})
			}
			return err
		}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			ctx := t.Context()
			before := overrideRequests.Load()
			if err := fixture.call(ctx, override.URL, ""); err == nil || overrideRequests.Load() != before {
				t.Fatal("a provider tried to use the configured project key at an overridden endpoint")
			}
			prior := configuredRequests.Load()
			if err := fixture.call(ctx, "", ""); err == nil || configuredRequests.Load() != prior+1 || redirects.Load() != 0 {
				t.Fatal("a provider lost its configured request or followed a redirect")
			}
			if err := fixture.call(ctx, override.URL, explicitKey); err == nil || overrideRequests.Load() != before+1 {
				t.Fatal("the explicitly scoped request did not reach its configured endpoint")
			}
		})
	}
}
