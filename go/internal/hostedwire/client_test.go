package hostedwire_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	image "github.com/molecule-dev/molecule/go/bonds/aiimage/molecule"
	summary "github.com/molecule-dev/molecule/go/bonds/aisummary/molecule"
	content "github.com/molecule-dev/molecule/go/bonds/moderation/molecule"
	translate "github.com/molecule-dev/molecule/go/bonds/translation/molecule"
	search "github.com/molecule-dev/molecule/go/bonds/websearch/molecule"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/aisummary"
	"github.com/molecule-dev/molecule/go/core/moderation"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/core/websearch"
)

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
