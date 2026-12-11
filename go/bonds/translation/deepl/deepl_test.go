package deepl_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/translation/deepl"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type captureClient struct {
	lastURL  string
	lastAuth string
	calls    int
	body     string
}

func (c *captureClient) Do(_ context.Context, req httpclient.Request) (httpclient.Response, error) {
	c.calls++
	c.lastURL = req.URL
	c.lastAuth = req.Header.Get("Authorization")
	return httpclient.Response{Status: http.StatusOK, Body: []byte(c.body)}, nil
}

func TestDeepLBaseURLRoutingAndScopedCredentials(t *testing.T) {
	const ambientKey = "go-deepl-ambient:fx"
	t.Setenv("DEEPL_API_KEY", ambientKey)
	t.Setenv("DEEPL_BASE_URL", "")

	// Free keys ending with ":fx" auto-route to api-free.deepl.com.
	freeClient := &captureClient{body: `{"translations":[{"text":"Hallo","detected_source_language":"EN"}]}`}
	freeProvider, err := deepl.New(deepl.Config{APIKey: "go-deepl-free:fx", Client: freeClient})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := freeProvider.Translate(t.Context(), translation.Request{Texts: []string{"Hello"}, TargetLang: "DE"}); err != nil {
		t.Fatalf("free key translate failed: %v", err)
	}
	if freeClient.lastURL != "https://api-free.deepl.com/v2/translate" || freeClient.lastAuth != "DeepL-Auth-Key go-deepl-free:fx" {
		t.Fatalf("unexpected free-key target or auth: %q %q", freeClient.lastURL, freeClient.lastAuth)
	}

	// Pro keys without ":fx" auto-route to api.deepl.com.
	proClient := &captureClient{body: `{"translations":[{"text":"Hallo","detected_source_language":"EN"}]}`}
	proProvider, err := deepl.New(deepl.Config{APIKey: "go-deepl-pro", Client: proClient})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := proProvider.Translate(t.Context(), translation.Request{Texts: []string{"Hello"}, TargetLang: "DE"}); err != nil {
		t.Fatalf("pro key translate failed: %v", err)
	}
	if proClient.lastURL != "https://api.deepl.com/v2/translate" {
		t.Fatalf("expected pro endpoint, got %q", proClient.lastURL)
	}

	// DEEPL_BASE_URL overrides the ":fx" heuristic; explicit Config.BaseURL wins over DEEPL_BASE_URL.
	t.Setenv("DEEPL_BASE_URL", "https://env-broker.example.test")
	envOverrideClient := &captureClient{body: `{"character_count":10,"character_limit":1000}`}
	envOverrideProvider, err := deepl.New(deepl.Config{APIKey: "go-deepl-free:fx", Client: envOverrideClient})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := envOverrideProvider.Usage(t.Context()); err != nil {
		t.Fatalf("env base URL usage failed: %v", err)
	}
	if envOverrideClient.lastURL != "https://env-broker.example.test/v2/usage" {
		t.Fatalf("DEEPL_BASE_URL did not override free-key routing: %q", envOverrideClient.lastURL)
	}

	explicitOverrideClient := &captureClient{body: `{"character_count":10,"character_limit":1000}`}
	explicitOverrideProvider, err := deepl.New(deepl.Config{APIKey: "go-deepl-free:fx", BaseURL: "https://config-broker.example.test/", Client: explicitOverrideClient})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := explicitOverrideProvider.Usage(t.Context()); err != nil {
		t.Fatalf("config base URL usage failed: %v", err)
	}
	if explicitOverrideClient.lastURL != "https://config-broker.example.test/v2/usage" {
		t.Fatalf("Config.BaseURL did not beat DEEPL_BASE_URL: %q", explicitOverrideClient.lastURL)
	}

	// Ambient DEEPL_API_KEY must not leak to a caller-supplied non-deployment endpoint or custom Client.
	var outsiderCalls atomic.Int32
	outsider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		outsiderCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer outsider.Close()

	unscopedEndpoint, err := deepl.New(deepl.Config{BaseURL: outsider.URL})
	if err != nil {
		t.Fatal(err)
	}
	_, err = unscopedEndpoint.Translate(t.Context(), translation.Request{Texts: []string{"Hello"}, TargetLang: "DE"})
	var setup *secrets.ConfigError
	if !errors.As(err, &setup) || setup.StatusCode() != http.StatusServiceUnavailable ||
		setup.ErrorKey() != "config.notConfigured" || !strings.Contains(setup.Error(), "DEEPL_API_KEY") ||
		!strings.Contains(setup.Error(), "https://www.deepl.com/en/your-account/keys") || outsiderCalls.Load() != 0 {
		t.Fatalf("caller-supplied BaseURL inherited ambient key or lost ConfigError: %v (calls=%d)", err, outsiderCalls.Load())
	}

	injected := &captureClient{body: `{}`}
	unscopedClient, err := deepl.New(deepl.Config{Client: injected})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := unscopedClient.Usage(t.Context()); !errors.As(err, &setup) || injected.calls != 0 {
		t.Fatalf("custom httpclient inherited ambient key: %v (calls=%d)", err, injected.calls)
	}

	// Multiline API key is rejected at construction time.
	if _, err := deepl.New(deepl.Config{APIKey: "go-key\r\nInjected: yes", BaseURL: outsider.URL}); err == nil {
		t.Fatal("multiline DeepL API key was accepted")
	}

	// SecretDefinitions contract matches @molecule/api-ai-translation-deepl.
	defs := deepl.SecretDefinitions()
	if len(defs) != 1 || defs[0].Key != "DEEPL_API_KEY" || defs[0].Required == nil || !*defs[0].Required ||
		defs[0].HelpURL != "https://www.deepl.com/en/your-account/keys" || defs[0].Example == "" {
		t.Fatalf("unexpected DeepL secret definitions: %+v", defs)
	}
}

func TestDeepLMarkupProtectionAndRetries(t *testing.T) {
	var attempt atomic.Int32
	var seenRetryStatuses []int
	retryStatuses := []int{429, 500, 502, 503, 504, 529}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "DeepL-Auth-Key go-fixture-key" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v2/languages":
			switch r.URL.Query().Get("type") {
			case "":
				_, _ = w.Write([]byte(`[{"language":"EN","name":"English"},{"language":"DE","name":"German","supports_formality":true}]`))
			case "source":
				_, _ = w.Write([]byte(`[{"language":"EN","name":"English"}]`))
			case "target":
				_, _ = w.Write([]byte(`[{"language":"DE","name":"German","supports_formality":true}]`))
			default:
				w.WriteHeader(http.StatusBadRequest)
			}
		case "/v2/usage":
			if r.URL.Query().Get("fail") != "" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"character_count":42000,"character_limit":500000}`))
		case "/v2/translate":
			var body struct {
				Text        []string `json:"text"`
				TargetLang  string   `json:"target_lang"`
				TagHandling string   `json:"tag_handling"`
				IgnoreTags  []string `json:"ignore_tags"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			switch body.TargetLang {
			case "HTML":
				if body.TagHandling != "html" || len(body.IgnoreTags) != 1 || body.IgnoreTags[0] != "x" || body.Text[0] != "<p>Hi <x>0</x></p>" {
					t.Errorf("HTML + protect payload mismatch: %+v", body)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				_, _ = w.Write([]byte(`{"translations":[{"text":"<p>Hallo <x> 0 </x></p>","detected_source_language":"EN"}]}`))
			case "ENTITIES":
				if body.TagHandling != "xml" || body.Text[0] != "Use <x>0</x> &amp; more" {
					t.Errorf("plain-text entity escaping mismatch: %+v", body)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				_, _ = w.Write([]byte(`{"translations":[{"text":"S&#39;est&#xE0; &quot;<x>0</x>&quot; &#x27;ok&#x27;&nbsp;&amp;&lt;1&gt;","detected_source_language":"EN"}]}`))
			case "RETRY_OK":
				n := int(attempt.Add(1))
				if n <= 3 {
					status := retryStatuses[(n-1)%len(retryStatuses)]
					seenRetryStatuses = append(seenRetryStatuses, status)
					w.Header().Set("Retry-After", "0")
					w.WriteHeader(status)
					return
				}
				_, _ = w.Write([]byte(`{"translations":[{"text":"OK","detected_source_language":"EN"}]}`))
			case "RETRY_529":
				n := int(attempt.Add(1))
				if n == 1 {
					w.Header().Set("Retry-After", "0")
					w.WriteHeader(529)
					return
				}
				_, _ = w.Write([]byte(`{"translations":[{"text":"Recovered529","detected_source_language":"EN"}]}`))
			case "RETRY_EXHAUST":
				attempt.Add(1)
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(http.StatusTooManyRequests)
			case "BAD_COUNT":
				_, _ = w.Write([]byte(`{"translations":[]}`))
			default:
				w.WriteHeader(http.StatusBadRequest)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	provider, err := deepl.New(deepl.Config{APIKey: "go-fixture-key", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}

	// Caller markup (tagHandling="html") + protect preserves caller HTML tags and restores moved whitespace.
	htmlRes, err := provider.Translate(t.Context(), translation.Request{
		Texts:       []string{"<p>Hi {{name}}</p>"},
		TargetLang:  "HTML",
		TagHandling: "html",
		Protect:     []string{"{{name}}"},
	})
	if err != nil || len(htmlRes.Translations) != 1 || htmlRes.Translations[0].Text != "<p>Hallo  {{name}} </p>" {
		t.Fatalf("HTML protect mismatch: %+v %v", htmlRes, err)
	}

	// Plain text with protect decodes named/numeric entities without double-decoding protected tokens containing "&lt;".
	entRes, err := provider.Translate(t.Context(), translation.Request{
		Texts:      []string{"Use <Tab>&lt; & more"},
		TargetLang: "ENTITIES",
		Protect:    []string{"<Tab>&lt;"},
	})
	wantEntities := "S'està \"<Tab>&lt;\" 'ok'\u00a0&<1>"
	if err != nil || len(entRes.Translations) != 1 || entRes.Translations[0].Text != wantEntities {
		t.Fatalf("entity restore mismatch: got %q want %q (err=%v)", entRes.Translations[0].Text, wantEntities, err)
	}

	// Succeeds on 4th attempt (1 initial + 3 retries).
	attempt.Store(0)
	retryRes, err := provider.Translate(t.Context(), translation.Request{Texts: []string{"hi"}, TargetLang: "RETRY_OK"})
	if err != nil || len(retryRes.Translations) != 1 || retryRes.Translations[0].Text != "OK" || attempt.Load() != 4 || len(seenRetryStatuses) != 3 {
		t.Fatalf("retry success failed: %+v err=%v attempts=%d", retryRes, err, attempt.Load())
	}

	// Retries DeepL's 529 status code.
	attempt.Store(0)
	res529, err := provider.Translate(t.Context(), translation.Request{Texts: []string{"hi"}, TargetLang: "RETRY_529"})
	if err != nil || len(res529.Translations) != 1 || res529.Translations[0].Text != "Recovered529" || attempt.Load() != 2 {
		t.Fatalf("529 retry failed: %+v err=%v attempts=%d", res529, err, attempt.Load())
	}

	// Stops after 4 total attempts (1 initial + 3 retries) on persistent 429.
	attempt.Store(0)
	_, err = provider.Translate(t.Context(), translation.Request{Texts: []string{"hi"}, TargetLang: "RETRY_EXHAUST"})
	var failure *vendorwire.Failure
	if !errors.As(err, &failure) || failure.Status != http.StatusTooManyRequests || attempt.Load() != 4 {
		t.Fatalf("expected 429 after 4 attempts, got err=%v attempts=%d", err, attempt.Load())
	}

	// Rejects missing target language, oversized context, and mismatched translation count.
	if _, err := provider.Translate(t.Context(), translation.Request{Texts: []string{"hi"}, TargetLang: "   "}); err == nil {
		t.Fatal("blank target language was accepted")
	}
	if _, err := provider.Translate(t.Context(), translation.Request{Texts: []string{"hi"}, TargetLang: "DE", Context: strings.Repeat("a", 4001)}); err == nil {
		t.Fatal("oversized context was accepted")
	}
	if _, err := provider.Translate(t.Context(), translation.Request{Texts: []string{"hi"}, TargetLang: "BAD_COUNT"}); err == nil {
		t.Fatal("mismatched translation count was accepted")
	}

	// Languages with empty kind omits type query parameter; source/target pass type; invalid kind fails.
	allLangs, err := provider.Languages(t.Context(), "")
	if err != nil || len(allLangs) != 2 || allLangs[0].SupportsFormality != nil || allLangs[1].SupportsFormality == nil || !*allLangs[1].SupportsFormality {
		t.Fatalf("default languages mismatch: %+v %v", allLangs, err)
	}
	srcLangs, err := provider.Languages(t.Context(), translation.Source)
	if err != nil || len(srcLangs) != 1 || srcLangs[0].Code != "EN" {
		t.Fatalf("source languages mismatch: %+v %v", srcLangs, err)
	}
	if _, err := provider.Languages(t.Context(), translation.LanguageType("invalid")); err == nil {
		t.Fatal("invalid language type was accepted")
	}

	// Usage normalizes character count and limit.
	usage, err := provider.Usage(t.Context())
	if err != nil || usage.Count != 42000 || usage.Limit == nil || *usage.Limit != 500000 {
		t.Fatalf("usage mismatch: %+v %v", usage, err)
	}
}
