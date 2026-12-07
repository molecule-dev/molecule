package conformance_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/translation/deepl"
	"github.com/molecule-dev/molecule/go/bonds/translation/google"
	"github.com/molecule-dev/molecule/go/core/translation"
)

func TestDeepLWire(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "DeepL-Auth-Key fixture" {
			t.Error("DeepL authentication did not reach the stub")
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/v2/languages":
			if r.URL.Query().Get("type") != "target" {
				t.Error("DeepL language type changed")
			}
			_, _ = w.Write([]byte(`[{"language":"DE","name":"German","supports_formality":true}]`))
		case "/v2/usage":
			_, _ = w.Write([]byte(`{"character_count":17,"character_limit":500000}`))
		case "/v2/translate":
			var request struct {
				Text               []string
				Target             string   `json:"target_lang"`
				Source             string   `json:"source_lang"`
				Mode               string   `json:"tag_handling"`
				Ignore             []string `json:"ignore_tags"`
				Formality          string
				Model              string `json:"model_type"`
				Context            string
				Glossary           string `json:"glossary_id"`
				PreserveFormatting *bool  `json:"preserve_formatting"`
			}
			if r.Method != "POST" || json.NewDecoder(r.Body).Decode(&request) != nil || len(request.Text) != 1 || request.Target != "DE" || request.Source != "EN" ||
				request.Mode != "xml" || len(request.Ignore) != 1 || request.Ignore[0] != "x" || request.Formality != "prefer_more" || request.Model != "prefer_quality_optimized" ||
				request.Context != "go translation fixture" || request.Glossary != "fixture-glossary" || request.PreserveFormatting == nil || *request.PreserveFormatting {
				t.Error("DeepL translate request dropped options")
				w.WriteHeader(400)
				return
			}
			if request.Text[0] != "Hello <x>0</x> &amp; <x>1</x>" {
				t.Error("DeepL did not mask overlapping tokens or escape plain text")
			}
			switch calls.Add(1) {
			case 1:
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(503)
			case 2:
				_, _ = w.Write([]byte(`{"translations":[{"text":"<x>1</x> &amp; <x>0</x> Hallo","detected_source_language":"EN"}]}`))
			default:
				_, _ = w.Write([]byte(`{"translations":[{"text":"Hallo <x>0</x>","detected_source_language":"EN"}]}`))
			}
		default:
			t.Error("unexpected DeepL route")
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	provider, err := deepl.New(deepl.Config{BaseURL: srv.URL, APIKey: "fixture"})
	if err != nil {
		t.Fatal(err)
	}
	preserve := false
	request := translation.Request{Texts: []string{"Hello {{count}} & go<Brand>"}, TargetLang: "DE", SourceLang: "EN", Formality: "prefer_more",
		ModelType: "prefer_quality_optimized", Protect: []string{"{{count", "{{count}}", "go<Brand>"}, Context: "go translation fixture", GlossaryID: "fixture-glossary", PreserveFormatting: &preserve}
	result, err := provider.Translate(t.Context(), request)
	if err != nil || len(result.Translations) != 1 || result.Translations[0].Text != "go<Brand> & {{count}} Hallo" || result.Translations[0].DetectedSourceLang != "EN" {
		t.Fatalf("DeepL did not restore reordered protected values: %v", err)
	}
	if _, err = provider.Translate(t.Context(), request); !errors.Is(err, translation.ErrPlaceholder) {
		t.Fatal("DeepL silently accepted a lost interpolation placeholder")
	}
	languages, err := provider.Languages(t.Context(), translation.Target)
	if err != nil || len(languages) != 1 || languages[0].Code != "DE" || languages[0].SupportsFormality == nil || !*languages[0].SupportsFormality {
		t.Fatalf("DeepL language metadata did not normalize: %v", err)
	}
	usage, err := provider.Usage(t.Context())
	if err != nil || usage.Count != 17 || usage.Limit == nil || *usage.Limit != 500000 {
		t.Fatalf("DeepL usage did not normalize: %v", err)
	}
}

func TestGoogleTranslationWire(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Goog-Api-Key") != "fixture" || r.URL.Query().Has("key") {
			t.Error("Google translation credential should be sent only in a header")
			w.WriteHeader(401)
			return
		}
		if r.URL.Path == "/language/translate/v2/languages" {
			if r.URL.Query().Get("target") != "en" {
				t.Error("Google language title localization changed")
			}
			_, _ = w.Write([]byte(`{"data":{"languages":[{"language":"et"}]}}`))
			return
		}
		var request struct {
			Q                      []string
			Source, Target, Format string
		}
		if r.URL.Path != "/language/translate/v2" || r.Method != "POST" || json.NewDecoder(r.Body).Decode(&request) != nil ||
			request.Source != "en" || request.Target != "et" || request.Format != "html" || len(request.Q) == 0 {
			t.Error("unexpected Google translation request")
			w.WriteHeader(400)
			return
		}
		call := calls.Add(1)
		if call == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(403)
			_, _ = w.Write([]byte(`{"error":{"message":"User Rate Limit Exceeded"}}`))
			return
		}
		if call == 2 && len(request.Q) != 128 || call == 3 && len(request.Q) != 1 {
			t.Error("Google translation batch limit changed")
		}
		var translations []map[string]string
		for _, entry := range request.Q {
			if !strings.Contains(entry, `<span translate="no">0</span>`) || !strings.Contains(entry, "&amp;") {
				t.Error("Google translation body lost placeholder markup or entity escaping")
			}
			translations = append(translations, map[string]string{"translatedText": `Tere &amp; <span translate="no"> 0 </span>`})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"translations": translations}})
	}))
	defer srv.Close()
	provider, err := google.New(google.Config{APIKey: "fixture", BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	texts := make([]string, 129)
	for index := range texts {
		texts[index] = "Go & {{name}}"
	}
	result, err := provider.Translate(t.Context(), translation.Request{Texts: texts, TargetLang: "et", SourceLang: "en", Protect: []string{"{{name}}"}})
	if err != nil || len(result.Translations) != len(texts) || result.Translations[0].Text != "Tere &  {{name}} " || result.Translations[0].DetectedSourceLang != "en" {
		t.Fatalf("Google translation did not map its ordered batches and moved placeholder whitespace: %v", err)
	}
	usage, err := provider.Usage(t.Context())
	if err != nil || usage.Count != int64(len(texts)*len(texts[0])) || usage.Limit != nil {
		t.Fatalf("Google local usage counter changed: %v", err)
	}
	languages, err := provider.Languages(t.Context(), translation.Source)
	if err != nil || len(languages) != 1 || languages[0].Code != "et" || languages[0].Name != "et" {
		t.Fatalf("Google language names were not normalized: %v", err)
	}
}

func TestTranslationVendorsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_LOOKUPS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_LOOKUPS=1 for bounded translation verification")
	}
	for _, fixture := range []struct {
		name, binding, target string
		configure             func(string) (translation.Provider, error)
	}{
		{"deepl", "DEEPL_API_KEY", "DE", func(key string) (translation.Provider, error) { return deepl.New(deepl.Config{APIKey: key}) }},
		{"google", "GOOGLE_TRANSLATE_API_KEY", "de", func(key string) (translation.Provider, error) { return google.New(google.Config{APIKey: key}) }},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			t.Parallel()
			key := os.Getenv(fixture.binding)
			if key == "" {
				t.Skip("credential binding is absent")
			}
			provider, err := fixture.configure(key)
			if err != nil {
				t.Fatal("live translation configuration is invalid")
			}
			result, err := provider.Translate(t.Context(), translation.Request{
				Texts: []string{"Good morning, go-fixture"}, TargetLang: fixture.target, Protect: []string{"go-fixture"},
			})
			if fixture.name == "deepl" && errors.Is(err, translation.ErrQuota) {
				t.Skip("DeepL translation quota is exhausted")
			}
			if err != nil || len(result.Translations) != 1 || !strings.Contains(result.Translations[0].Text, "go-fixture") || result.Translations[0].DetectedSourceLang == "" {
				t.Fatalf("live translation failed its single-text contract: %v", err)
			}
		})
	}
}

func TestDeepLUsageLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_LOOKUPS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_LOOKUPS=1 for the DeepL usage verification")
	}
	key := os.Getenv("DEEPL_API_KEY")
	if key == "" {
		t.Skip("credential binding is absent")
	}
	provider, err := deepl.New(deepl.Config{APIKey: key})
	if err != nil {
		t.Fatal("live DeepL usage configuration is invalid")
	}
	usage, err := provider.Usage(t.Context())
	if err != nil || usage.Count < 0 || usage.Limit == nil || *usage.Limit < 0 {
		t.Fatalf("live DeepL usage did not match the contract: %v", err)
	}
}
